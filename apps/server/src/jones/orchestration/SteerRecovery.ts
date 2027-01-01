import { CommandId, type MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderSettlement,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ServerCommand,
  OrchestrationV2StoredEvent,
  OrchestrationV2TurnItem,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import type {
  CommandReceiptV2,
  CommandReceiptStoreV2,
} from "../../orchestration-v2/CommandReceiptStore.ts";
import type { OrchestrationEffectV2 } from "../../orchestration-v2/EffectOutbox.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schedule from "effect/Schedule";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";

export const processLossCancellation =
  "Cancelled because the server process ended before the effect completed.";

/** No worker had claimed the steer when its turn ended, so it was never offered. */
export const endedTurnCancellation = "Cancelled unclaimed because its turn ended.";

export const failedSteerCancellation = (runId: string) =>
  `Run ${runId} failed during steer delivery.`;

export type SteerEvidence =
  | "unclaimed"
  | "not-offered"
  | "declined"
  | "unknown"
  | "unread"
  | "read";
export type SteerEnd =
  | "completed"
  | "failed"
  | "continued"
  | "deferred"
  | "stopped"
  | "exited"
  | "restart";

/** A claim is persisted before a provider can be called. From then on the offer
 * is uncertain until a read, a rejection or a reliable unread report proves more.
 * Stop ends outstanding user steers, including ones blocked behind another offer. */
export function decideSteerDelivery(evidence: SteerEvidence, end: SteerEnd) {
  if (evidence === "read") return "read";
  if (evidence === "unknown" || end === "stopped") return "warn";
  return end === "completed" || end === "continued" ? "queue" : "hold";
}

export const unreadSteerSignal = (runId: OrchestrationV2Run["id"], messageId: MessageId) => ({
  runId,
  signal: `unread-steer:${messageId}`,
});

export const restoreSteerBatchRetry = "Restore accepted steer batch: ";
export const restoreSteerBatchAfterProcessLoss =
  restoreSteerBatchRetry + "Recovered after process loss: ";

export function recordedSteerBatchRestoration(sql: SqlClient.SqlClient) {
  return sql`effect_type = 'provider-turn.steer-batch'
    AND status IN ('pending', 'running', 'failed')
    AND attempt_count > 0
    AND instr(COALESCE(last_error, ''), ${restoreSteerBatchRetry}) = 1`;
}

export function pendingSteerBatchRestoration(sql: SqlClient.SqlClient) {
  return sql`${recordedSteerBatchRestoration(sql)}
    AND status IN ('pending', 'running') AND completed_at IS NULL`;
}

// Claude can cancel the first item without saving an uncertainty marker. The
// other items start completed and stay that way until recovery cancels them
// together with their warnings. A return to the queue changes their turn.
function unresolvedBatch(sql: SqlClient.SqlClient, scope: "startup" | { cutoff: string }) {
  const cancelled = sql`head.status = 'cancelled' AND EXISTS (
    SELECT 1 FROM json_each(settled.payload_json, '$.messageIds') AS member
    CROSS JOIN orchestration_v2_projection_turn_items AS tail
      INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
    WHERE member.key > 0 AND tail.thread_id = head.thread_id
      AND tail.type IN ('user_message', 'assistant_message') AND json_valid(tail.payload_json)
      AND tail.type = 'user_message' AND json_extract(tail.payload_json, '$.messageId') = member.value
      AND tail.run_id = head.run_id AND tail.provider_turn_id = head.provider_turn_id
      AND tail.status IN ('pending', 'completed')
  )`;
  return sql`settled.effect_type = 'provider-turn.steer-batch'
    AND CASE WHEN json_valid(settled.payload_json) THEN EXISTS (
    SELECT 1 FROM orchestration_v2_projection_turn_items AS head
      INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
    JOIN orchestration_v2_projection_runs AS run ON run.run_id = head.run_id
    WHERE head.thread_id = settled.thread_id
      AND head.type IN ('user_message', 'assistant_message') AND json_valid(head.payload_json)
      AND head.type = 'user_message'
      AND json_extract(head.payload_json, '$.messageId') = json_extract(settled.payload_json, '$.messageId')
      AND head.provider_turn_id = json_extract(settled.payload_json, '$.providerTurnId')
      AND ${
        scope === "startup"
          ? sql`run.status IN ('completed', 'interrupted', 'failed', 'cancelled') AND ${cancelled}`
          : sql`(run.status IN ('preparing', 'starting', 'running', 'waiting')
          OR run.completed_at >= ${scope.cutoff}) AND (head.status = 'pending' OR (${cancelled}))`
      }
  ) ELSE 0 END`;
}

// Use the normal retention window from the terminal for abandoned recovery.
export function unresolvedSteerBatch(sql: SqlClient.SqlClient, cutoff: string) {
  return unresolvedBatch(sql, { cutoff });
}

export function hasSteerBatchRestoration(effect: OrchestrationEffectV2) {
  return (
    effect.request.type === "provider-turn.steer-batch" &&
    (effect.status === "pending" || effect.status === "running" || effect.status === "failed") &&
    effect.attemptCount > 0 &&
    effect.lastError?.startsWith(restoreSteerBatchRetry) === true
  );
}

/** The delivery claim tells us whether a send was possible even for a completed item. */
export function unclaimedSteer(effect: OrchestrationEffectV2) {
  return (
    (effect.status === "pending" || effect.status === "cancelled") &&
    effect.attemptCount === 0 &&
    effect.leaseOwner === null &&
    effect.nativeCreationExecutionReference === undefined
  );
}

/** A worker can still deliver or restore a claimed batch. Singles with no claim can also
 * wait behind an earlier failure forever, even when they already look complete. */
export function steerOutcomeOpen(
  effect: OrchestrationEffectV2 | undefined,
  discarded: ReadonlyMap<string, string>,
): effect is OrchestrationEffectV2 {
  return (
    effect !== undefined &&
    (effect.request.type === "provider-turn.steer-batch" ||
      (effect.request.type === "provider-turn.steer" && unclaimedSteer(effect))) &&
    (effect.status === "pending" || effect.status === "running") &&
    !hasSteerBatchRestoration(effect) &&
    !discarded.has(effect.id)
  );
}

/** Saved instead of a native offer id when a steer was declined before any offer. */
export const unofferedSteer = "not-offered";

/** Saved instead when nobody can tell whether the provider took the steer. */
export const unconfirmedSteer = "unconfirmed";

/** The same for a provider that never reports reads, so its message already shows as read. */
export const unreportedSteer = "unreported";

/** A live native refusal remains evidence while its receipt write retries. It
 * belongs only to this outbox and this exact attempt. If the server dies the
 * persisted claim still prevents replay without a durable refusal. */
export function pendingSteerRefusals() {
  const pending = new Map<string, { attempt: number; offer: string }>();
  return {
    remember(effect: OrchestrationEffectV2, offer: string) {
      const record = { attempt: effect.attemptCount, offer };
      pending.set(effect.id, record);
      return () => {
        if (pending.get(effect.id) === record) pending.delete(effect.id);
      };
    },
    get(effect: OrchestrationEffectV2) {
      const record = pending.get(effect.id);
      return record?.attempt === effect.attemptCount ? record.offer : undefined;
    },
  };
}

/**
 * Steers the provider refused or left unclear, saved before anything reacts to that. Neither is
 * offered again. The first message stays `pending` unless the agent read it, and at the end of the
 * run a refused steer returns to the queue and an unclear one is reported to the user.
 */
export function makeDiscardedSteerBatchStore(
  sql: SqlClient.SqlClient,
  tables = makeJonesTablePresence(sql),
) {
  const available = tables("jones_discarded_steer_batches");

  const record = Effect.fnUntraced(function* (
    effect: OrchestrationEffectV2,
    nativeOfferId: string,
  ) {
    if (!(yield* available)) return;
    // A late RPC refusal must not replace a timeout on this claim. An actual
    // read still wins through the provider's matching message update.
    yield* sql`INSERT INTO jones_discarded_steer_batches (effect_id, claim_attempt, native_offer_id)
    SELECT effect_id, attempt_count, ${nativeOfferId}
    FROM orchestration_v2_effect_outbox
    WHERE effect_id = ${effect.id} AND thread_id = ${effect.threadId}
      AND command_id = ${effect.commandId}
      AND effect_type IN ('provider-turn.steer-batch', 'provider-turn.steer')
      AND attempt_count = ${effect.attemptCount} AND attempt_count > 0
      AND (status IN ('succeeded', 'failed')
        OR (status = 'cancelled' AND last_error GLOB ${failedSteerCancellation("*")})
        OR (status = 'running' AND lease_owner = ${effect.leaseOwner}))
    ON CONFLICT(effect_id) DO UPDATE SET
      claim_attempt = excluded.claim_attempt, native_offer_id = excluded.native_offer_id
    WHERE claim_attempt <> excluded.claim_attempt
      OR native_offer_id NOT IN (${unconfirmedSteer}, ${unreportedSteer})`;
  });

  // The adapter must keep the offer pending until its marker commits. Retry only
  // the database write, never the native request. Adapter error finalizers mask
  // interruption, so restore it for shutdown and let process-loss recovery take over.
  const recordUncertainty = (effect: OrchestrationEffectV2, offer: string) =>
    record(effect, offer).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Retrying unconfirmed steer persistence", {
          effectId: effect.id,
          cause,
        }).pipe(
          Effect.andThen(
            record(effect, offer).pipe(
              // oxlint-disable-next-line t3code/no-unbounded-retry -- the worker owns the pending offer until the write commits or its scope closes
              Effect.retry({ schedule: Schedule.spaced("1 second") }),
              Effect.orDie,
            ),
          ),
        ),
      ),
      Effect.interruptible,
      Effect.as(true),
    );

  /** Reads the offer an earlier claim of this effect made and the provider refused or left unclear. */
  const refusedBefore = Effect.fnUntraced(function* (effect: OrchestrationEffectV2) {
    if (effect.attemptCount <= 1 || !(yield* available)) return undefined;
    const rows = yield* sql<{ readonly native_offer_id: string }>`
      SELECT native_offer_id FROM jones_discarded_steer_batches
      WHERE effect_id = ${effect.id} AND native_offer_id <> ${unofferedSteer}`.pipe(
      NodeSqliteClient.readOnly,
    );
    return rows[0]?.native_offer_id;
  });

  // Without read receipts the item starts completed. A failed turn or a lost
  // process can interrupt a claim before the worker saves its answer.
  const lostUnreported = sql`effect.effect_type IN ('provider-turn.steer', 'provider-turn.steer-batch')
    AND effect.status = 'cancelled'
    AND (effect.last_error = ${processLossCancellation} OR effect.last_error GLOB ${failedSteerCancellation("*")})
    AND effect.attempt_count > 0
    AND CASE WHEN json_valid(effect.payload_json)
      THEN json_extract(effect.payload_json, '$.noReadReceipt') = 1 ELSE 0 END`;

  const list = Effect.fnUntraced(function* (
    threadId: SteeringEffect["threadId"],
    pending: ReadonlySet<MessageId | undefined>,
  ) {
    if (!(yield* available)) return new Map<string, string>();
    const rows = yield* sql<{
      readonly effect_id: string;
      readonly native_offer_id: string;
      readonly implicit: MessageId | null;
    }>`
    SELECT effect.effect_id, discard.native_offer_id, NULL AS implicit
    FROM jones_discarded_steer_batches AS discard
    CROSS JOIN orchestration_v2_effect_outbox AS effect ON effect.effect_id = discard.effect_id
      AND effect.attempt_count = discard.claim_attempt
    WHERE effect.thread_id = ${threadId}
      AND effect.effect_type IN ('provider-turn.steer-batch', 'provider-turn.steer')
    UNION ALL
    SELECT effect.effect_id, ${unreportedSteer}, json_extract(effect.payload_json, '$.messageId')
    FROM orchestration_v2_effect_outbox AS effect
    WHERE effect.thread_id = ${threadId} AND ${lostUnreported}
      AND NOT EXISTS (SELECT 1 FROM jones_discarded_steer_batches AS discard
        WHERE discard.effect_id = effect.effect_id AND discard.claim_attempt = effect.attempt_count)`.pipe(
      NodeSqliteClient.readOnly,
    );
    // An adapter whose items start completed can still explicitly report a queued
    // prompt. Never replace that evidence with the no-receipt fallback.
    return new Map(
      rows
        .filter((row) => row.implicit === null || !pending.has(row.implicit))
        .map((row) => [row.effect_id, row.native_offer_id]),
    );
  });

  const recoveryUnion = available.pipe(
    Effect.map((present) =>
      present
        ? sql`UNION
            SELECT effect.thread_id FROM jones_discarded_steer_batches AS discard
            JOIN orchestration_v2_effect_outbox AS effect ON effect.effect_id = discard.effect_id
              AND (effect.effect_type = 'provider-turn.steer-batch'
                OR (effect.effect_type = 'provider-turn.steer' AND discard.native_offer_id = ${unreportedSteer}))
              AND effect.attempt_count = discard.claim_attempt
            UNION
            SELECT effect.thread_id FROM orchestration_v2_effect_outbox AS effect
            WHERE ${lostUnreported}`
        : sql``,
    ),
    // The ordinary startup query already covers pending heads. A cancelled
    // head can have no pending item and no corresponding Jones discard row.
    Effect.map(
      (discards) => sql`${discards}
      UNION
      SELECT settled.thread_id FROM orchestration_v2_effect_outbox AS settled
        INDEXED BY orchestration_v2_effect_outbox_thread_status_idx
      WHERE settled.status IN ('succeeded', 'cancelled') AND ${unresolvedBatch(sql, "startup")}`,
    ),
  );

  const prune = Effect.gen(function* () {
    if (!(yield* available)) return;
    yield* sql`DELETE FROM jones_discarded_steer_batches AS discard
      WHERE NOT EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox AS effect
        WHERE effect.effect_id = discard.effect_id
      )`;
  });

  // A no-receipt provider starts optimistically completed. Only a later pending →
  // completed transition for this exact promotion proves it subsequently reported a read.
  const reportedRead = Effect.fnUntraced(function* (effect: SteeringEffect) {
    const { threadId, request } = effect;
    const rows = yield* sql<{ status: string }>`
      SELECT json_extract(payload_json, '$.status') AS status
      FROM orchestration_events
      WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
        AND application_event_version = 2 AND event_type = 'turn-item.updated'
        AND sequence > (SELECT MAX(sequence) FROM orchestration_events WHERE command_id = ${effect.commandId})
        AND json_extract(payload_json, '$.type') = 'user_message'
        AND json_extract(payload_json, '$.providerTurnId') = ${request.providerTurnId}
        AND json_extract(payload_json, '$.messageId') = ${request.messageId}
      ORDER BY sequence DESC LIMIT 2`.pipe(NodeSqliteClient.readOnly);
    return rows[0]?.status === "completed" && rows[1]?.status === "pending";
  });
  return { record, recordUncertainty, refusedBefore, list, recoveryUnion, prune, reportedRead };
}

export const HoldRecoveredSteer = Context.Reference<boolean>(
  "t3/jones/orchestration/SteerRecovery/HoldRecoveredSteer",
  { defaultValue: () => false },
);

export const SteerBatchQueuePredecessors = Context.Reference<
  ReadonlyArray<ReadonlyArray<MessageId>> | undefined
>("t3/jones/orchestration/SteerRecovery/SteerBatchQueuePredecessors", {
  defaultValue: () => undefined,
});

type QueuePlacement = {
  readonly steerFollowUpQueuePosition?: number | undefined;
  readonly steerFollowUpQueuePredecessors?: ReadonlyArray<MessageId> | undefined;
};

export const SteerFollowUpQueuePlacement = Context.Reference<QueuePlacement | undefined>(
  "t3/jones/orchestration/SteerRecovery/SteerFollowUpQueuePlacement",
  { defaultValue: () => undefined },
);

export function steerFollowUpPosition(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  placement: QueuePlacement | undefined,
) {
  if (placement?.steerFollowUpQueuePredecessors === undefined)
    return placement?.steerFollowUpQueuePosition;
  const predecessors = new Set(placement.steerFollowUpQueuePredecessors);
  // Delegated completions keep a separate position order and interleave by request time.
  for (const message of projection.messages) {
    if (message.delegatedCompletion !== undefined) predecessors.delete(message.id);
  }
  // Numeric positions belong to the live queue and can be reused after cancellation.
  return (
    1 +
    Math.max(
      0,
      ...projection.runs.flatMap((run) =>
        run.status === "queued" && predecessors.has(run.userMessageId)
          ? [run.queuePosition ?? run.ordinal]
          : [],
      ),
    )
  );
}

type SteerFollowUp = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;

export const DeferSteerBatchQueueAdvance = Context.Reference<boolean>(
  "t3/jones/orchestration/SteerRecovery/DeferSteerBatchQueueAdvance",
  { defaultValue: () => false },
);

export const SteerBatchFollowUps = Context.Reference<ReadonlyArray<SteerFollowUp> | undefined>(
  "t3/jones/orchestration/SteerRecovery/SteerBatchFollowUps",
  { defaultValue: () => undefined },
);

type SteeringRequest = Extract<
  OrchestrationEffectV2["request"],
  { readonly type: "provider-turn.steer" | "provider-turn.steer-batch" }
>;
type SteeringEffect = OrchestrationEffectV2 & { readonly request: SteeringRequest };

// A later sweep can revisit cancelled messages after the outbox was pruned.
// Recover the original order from accepted promotions only in that case, once
// per sweep. Restoring a steer clears its provider turn. Only a promotion can
// put it back, and a later single promotion makes the message its own head.
function prunedSteerBatchHeads(sql: SqlClient.SqlClient, threadId: SteeringEffect["threadId"]) {
  return sql<{ messageId: MessageId; head: MessageId; turnId: string }>`
    SELECT json_extract(e.payload_json, '$.messageId') AS messageId,
      json_extract(e.payload_json, '$.providerTurnId') AS turnId,
      first_value(json_extract(e.payload_json, '$.messageId'))
        OVER (PARTITION BY e.command_id ORDER BY e.sequence) AS head
    FROM orchestration_command_receipts AS receipt
    CROSS JOIN orchestration_events AS e INDEXED BY idx_orch_events_command_id
      ON e.command_id = receipt.command_id
    WHERE receipt.aggregate_kind = 'thread' AND receipt.aggregate_id = ${threadId}
      AND receipt.status = 'accepted'
      AND receipt.command_type IN ('queued-message.promote-batch-to-steer', 'queued-message.promote-to-steer')
      AND e.aggregate_kind = 'thread' AND e.stream_id = ${threadId}
      AND e.application_event_version = 2 AND e.event_type = 'turn-item.updated'
      AND json_extract(e.payload_json, '$.type') = 'user_message'
    ORDER BY e.sequence`.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => new Map(rows.map((row) => [row.messageId, row]))),
    Effect.cached,
  );
}

// Claude's fallback notice names the whole offer under its first message's
// signal. A notice written by recovery itself covers only one message.
export const makeClaudeBatchNoticeReader = Effect.fnUntraced(function* <E>(
  sql: SqlClient.SqlClient,
  threadId: SteeringEffect["threadId"],
  getNotice: (
    signal: ReturnType<typeof unreadSteerSignal>,
  ) => Effect.Effect<OrchestrationV2TurnItem | null, E>,
) {
  const prunedHeads = yield* prunedSteerBatchHeads(sql, threadId);
  const notices = new Map<MessageId, OrchestrationV2TurnItem | null>();
  return Effect.fnUntraced(function* (
    item: SteerRecoveryCandidate["item"],
    latest: SteeringEffect | undefined,
  ) {
    if (
      item.type !== "user_message" ||
      item.inputIntent !== "promoted_queued_to_steer" ||
      item.runId === null
    )
      return false;
    const request = latest?.request;
    let head: MessageId;
    if (request === undefined && item.status === "cancelled") {
      const prior = (yield* prunedHeads).get(item.messageId);
      if (!prior || prior.turnId !== item.providerTurnId) return false;
      head = prior.head;
    } else {
      if (
        request?.type !== "provider-turn.steer-batch" ||
        request.providerTurnId !== item.providerTurnId ||
        request.messageIds[0] !== request.messageId ||
        !request.messageIds.includes(item.messageId)
      )
        return false;
      head = request.messageId;
    }
    if (head === item.messageId) return false;
    let notice = notices.get(head);
    if (notice === undefined) {
      notice = yield* getNotice(unreadSteerSignal(item.runId, head));
      notices.set(head, notice);
    }
    return (
      notice?.type === "system_notice" &&
      notice.status === "completed" &&
      notice.runId === item.runId &&
      notice.providerTurnId === item.providerTurnId &&
      notice.nativeItemRef?.driver === "claudeAgent" &&
      notice.nativeItemRef.nativeId?.startsWith("unread-steer:") === true
    );
  });
});

export type SteerRecoveryCandidate = {
  /** A user steer, or an unread launch result's notification item. */
  readonly item: Extract<
    OrchestrationV2TurnItem,
    { readonly type: "user_message" | "notification" }
  >;
  readonly message: OrchestrationV2ConversationMessage;
  readonly run: OrchestrationV2Run;
  readonly steer: SteeringRequest | undefined;
  readonly promotedRun: OrchestrationV2Run | undefined;
  readonly afterRunOrdinal: number;
  readonly placement: QueuePlacement | undefined;
  readonly queuePosition: number | undefined;
  readonly livePromotion?: {
    readonly effect: SteeringEffect;
    readonly resultSequence: number;
  };
  readonly hold: boolean;
  readonly proof:
    | {
        readonly effect: SteeringEffect;
        readonly resultSequence: number;
      }
    | undefined;
};

export function recoveredSteerPromotions(deliveries: ReadonlyArray<SteerRecoveryCandidate>) {
  const byMessage = new Map(deliveries.map((delivery) => [delivery.message.id, delivery]));
  const promotions = deliveries.flatMap((head) => {
    const promotion = head.proof ?? head.livePromotion;
    if (promotion === undefined) return [];
    const { effect, resultSequence } = promotion;
    const { request } = effect;
    const tail: SteerRecoveryCandidate[] = [];
    if (request.type === "provider-turn.steer-batch") {
      if (request.messageId !== head.message.id) return [];
      for (const id of request.messageIds.slice(1)) {
        const member = byMessage.get(id);
        if (member?.proof?.effect.id !== effect.id || member.run.id !== head.run.id) return [];
        tail.push(member);
      }
    } else if (head.placement?.steerFollowUpQueuePredecessors === undefined) {
      return [];
    }
    return [{ head, tail, effect, resultSequence }];
  });
  // Undo removals in reverse acceptance order. Later promotions could only
  // record predecessors that earlier promotions had left in the queue.
  return promotions.sort((left, right) => right.resultSequence - left.resultSequence);
}

export function indexSteerEffects(effects: ReadonlyArray<OrchestrationEffectV2>) {
  const byMessageId = new Map<MessageId, SteeringEffect[]>();
  for (const effect of effects) {
    const { request } = effect;
    if (request.type !== "provider-turn.steer" && request.type !== "provider-turn.steer-batch")
      continue;
    const memberIds =
      request.type === "provider-turn.steer" ? [request.messageId] : request.messageIds;
    for (const id of new Set(memberIds)) {
      const rows = byMessageId.get(id);
      const steer = { ...effect, request };
      if (rows === undefined) byMessageId.set(id, [steer]);
      else rows.push(steer);
    }
  }
  return byMessageId;
}

/** Read each command receipt once per sweep. A later promotion cannot erase a prior unresolved offer. */
export function makeSteerDeliveryReader(
  commandReceipts: Pick<CommandReceiptStoreV2["Service"], "getByCommandId">,
  eventSink: Pick<EventSinkV2["Service"], "readByCommandId">,
) {
  const steerReceipts = new Map<
    CommandId,
    { receipt: CommandReceiptV2 | undefined; events: ReadonlyArray<OrchestrationV2StoredEvent> }
  >();
  const readSteerReceipt = Effect.fnUntraced(function* (commandId: CommandId) {
    const cached = steerReceipts.get(commandId);
    if (cached !== undefined) return cached;
    const receipt = Option.getOrUndefined(yield* commandReceipts.getByCommandId(commandId));
    const events =
      receipt === undefined
        ? []
        : yield* eventSink.readByCommandId({ commandId }).pipe(Stream.runCollect);
    const recorded = { receipt, events };
    steerReceipts.set(commandId, recorded);
    return recorded;
  });

  const resolveDelivery = Effect.fnUntraced(function* ({
    run,
    item,
    latest,
    attempts,
    providerTurn,
    evidence,
    end,
    previousAttemptId,
    systemDelivery = false,
    legacyUnread = false,
    lostProcess = false,
  }: {
    run: OrchestrationV2Run;
    item: SteerRecoveryCandidate["item"];
    latest: SteeringEffect | undefined;
    attempts: ReadonlyArray<SteeringEffect>;
    providerTurn: OrchestrationV2ProviderTurn | undefined;
    evidence: SteerEvidence;
    end: SteerEnd;
    previousAttemptId?: OrchestrationV2RunAttempt["id"];
    systemDelivery?: boolean;
    /** The provider's own history proves this unread, and no outbox record could. */
    legacyUnread?: boolean;
    lostProcess?: boolean;
  }) {
    const provenOffer =
      evidence === "declined" ||
      evidence === "not-offered" ||
      (previousAttemptId !== undefined && evidence === "unread");
    let proof: SteerRecoveryCandidate["proof"];
    if (
      !systemDelivery &&
      item.type === "user_message" &&
      latest !== undefined &&
      (unclaimedRetiredSteer(latest, run) || provenOffer)
    ) {
      const { receipt, events } = yield* readSteerReceipt(latest.commandId);
      if (
        receipt !== undefined &&
        provesRecoverableSteer(
          latest,
          receipt,
          item,
          run,
          providerTurn,
          provenOffer,
          previousAttemptId,
        ) &&
        recordedSteerMembership(latest, receipt, run, events)
      ) {
        proof = { effect: latest, resultSequence: receipt.resultSequence };
        for (const prior of attempts.slice(0, -1)) {
          if (unclaimedRetiredSteer(prior)) continue;
          const promotion = yield* readSteerReceipt(prior.commandId);
          const source = recordedSteerSource(prior, promotion.receipt, promotion.events);
          let restored = false;
          if (source !== undefined && promotion.receipt !== undefined) {
            const receipts =
              prior.request.type === "provider-turn.steer-batch"
                ? [steerBatchRestoreReceiptId(prior)]
                : [
                    steerFollowUpReceiptId(prior),
                    unreadSteerReceiptId(source, prior.request.messageId),
                  ];
            for (const id of receipts) {
              const record = yield* readSteerReceipt(id);
              if (
                provesPriorSteerRestoration(
                  prior,
                  promotion.receipt.resultSequence,
                  id,
                  record.receipt,
                  record.events,
                  receipt.resultSequence,
                )
              ) {
                restored = true;
                break;
              }
            }
          }
          if (!restored) {
            proof = undefined;
            break;
          }
        }
      }
    }
    // A replacement can deliver only the preceding attempt's own proven input.
    const lacksProof =
      evidence !== "read" &&
      !systemDelivery &&
      !legacyUnread &&
      proof === undefined &&
      (previousAttemptId !== undefined ||
        lostProcess ||
        latest?.request.type === "provider-turn.steer-batch" ||
        evidence === "unclaimed");
    return { proof, disposition: decideSteerDelivery(lacksProof ? "unknown" : evidence, end) };
  });
  return { readSteerReceipt, resolveDelivery };
}

/** A replacement must carry an entire proven offer or none of it. */
export const restartSteerMembers = Effect.fnUntraced(function* (input: {
  items: ReadonlyArray<Extract<OrchestrationV2TurnItem, { type: "user_message" }>>;
  effects: ReadonlyArray<OrchestrationEffectV2>;
  run: OrchestrationV2Run;
  previous: OrchestrationV2RunAttempt;
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  offerId: (effect: SteeringEffect) => string | undefined;
  resolveDelivery: ReturnType<typeof makeSteerDeliveryReader>["resolveDelivery"];
}) {
  const { items, effects, run, previous } = input;
  const byMessage = new Map(items.map((item) => [item.messageId, item]));
  const index = indexSteerEffects(effects);
  const carried = [];
  for (const head of items) {
    if (head.status !== "pending") continue;
    const latest = index.get(head.messageId)?.at(-1);
    if (!latest || latest.request.messageId !== head.messageId) continue;
    const { request } = latest;
    const turn = input.turns.find(
      (row) => row.id === request.providerTurnId && row.runAttemptId === previous.id,
    );
    if (turn === undefined || turn.status !== "interrupted" || previous.status !== "superseded")
      continue;
    const ids = request.type === "provider-turn.steer" ? [head.messageId] : request.messageIds;
    const evidence = steerEvidence(latest, {
      nativeOfferId: input.offerId(latest),
      pending: true,
      turn,
      settlement: previous.providerSettlement,
      interruptedAttemptId: previous.id,
    });
    const members = [];
    for (const id of ids) {
      const item = byMessage.get(id);
      const attempts = index.get(id);
      if (
        !item ||
        !attempts ||
        attempts.at(-1)?.id !== latest.id ||
        (request.type === "provider-turn.steer-batch" &&
          item.inputIntent !== "promoted_queued_to_steer")
      )
        break;
      const { disposition } = yield* input.resolveDelivery({
        run,
        item,
        latest,
        attempts,
        providerTurn: turn,
        previousAttemptId: previous.id,
        evidence,
        end: "continued",
      });
      if (disposition !== "queue") break;
      members.push(item);
    }
    if (members.length === ids.length) carried.push(...members);
  }
  return carried;
});

export function retiredSteer(effect: OrchestrationEffectV2) {
  return effect.status === "cancelled" && effect.lastError === processLossCancellation;
}

export function unclaimedRetiredSteer(effect: OrchestrationEffectV2, run?: OrchestrationV2Run) {
  return (
    unclaimedSteer(effect) &&
    effect.status === "cancelled" &&
    effect.completedAt !== null &&
    (retiredSteer(effect) ||
      effect.lastError === endedTurnCancellation ||
      (run?.status === "failed" && effect.lastError === failedSteerCancellation(run.id)))
  );
}

// Restart supersedes the old attempt before its interrupt settles. The replacement
// carries the unread input. Only its own native dropped-prompt receipt can clear it.
function replacementDroppedSteer(
  turn: OrchestrationV2ProviderTurn,
  run: OrchestrationV2Run,
  records: Pick<OrchestrationV2ThreadProjection, "attempts" | "providerTurns">,
) {
  const previous = records.attempts.find((attempt) => attempt.id === turn.runAttemptId);
  const next = records.attempts.find((attempt) => attempt.id === run.activeAttemptId);
  const receipt = next?.providerSettlement;
  return (
    previous?.runId === run.id &&
    previous.status === "superseded" &&
    turn.status === "interrupted" &&
    next?.runId === run.id &&
    next.reason === "steering_restart" &&
    next.attemptOrdinal === previous.attemptOrdinal + 1 &&
    next.providerThreadId === turn.providerThreadId &&
    next.providerInstanceId === previous.providerInstanceId &&
    receipt?.runAttemptId === next.id &&
    receipt.status === "interrupted" &&
    records.providerTurns.some(
      (replacement) =>
        replacement.runAttemptId === next.id &&
        replacement.id === receipt.providerTurnId &&
        replacement.providerThreadId === turn.providerThreadId &&
        replacement.status === receipt.status &&
        replacement.promptDropped === true,
    )
  );
}

export function steerEvidence(
  effect: SteeringEffect,
  {
    nativeOfferId,
    pending,
    turn,
    settlement,
    replacement,
    interruptedAttemptId,
    explicitRead,
  }: {
    readonly nativeOfferId: string | undefined;
    readonly pending: boolean;
    readonly turn: OrchestrationV2ProviderTurn | undefined;
    readonly settlement: OrchestrationV2ProviderSettlement | null | undefined;
    readonly replacement?: {
      readonly run: OrchestrationV2Run;
      readonly records: Pick<OrchestrationV2ThreadProjection, "attempts" | "providerTurns">;
    };
    readonly interruptedAttemptId?: OrchestrationV2RunAttempt["id"];
    readonly explicitRead?: boolean;
  },
): SteerEvidence {
  if (explicitRead) return "read";
  if (nativeOfferId === unreportedSteer) return "unknown";
  if (nativeOfferId === unconfirmedSteer) return pending ? "unknown" : "read";
  if (unclaimedRetiredSteer(effect, replacement?.run)) return "unclaimed";
  if (hasSteerBatchRestoration(effect) || nativeOfferId === unofferedSteer) return "not-offered";
  if (!pending) return "read";
  if (turn?.nativeTurnRef == null) return "unknown";
  if (leavesReadUnknown(effect, nativeOfferId, turn, settlement, replacement, interruptedAttemptId))
    return "unknown";
  return nativeOfferId === undefined ? "unread" : "declined";
}

/**
 * Check settlement separately from the delivery evidence. An interruption
 * doesn't close the read window, even when its native terminal was recorded.
 */
export function leavesReadUnknown(
  effect: SteeringEffect,
  nativeOfferId: string | undefined,
  turn: OrchestrationV2ProviderTurn | undefined,
  settlement: OrchestrationV2ProviderSettlement | null | undefined,
  replacement?: {
    readonly run: OrchestrationV2Run;
    readonly records: Pick<OrchestrationV2ThreadProjection, "attempts" | "providerTurns">;
  },
  interruptedAttemptId?: OrchestrationV2RunAttempt["id"],
) {
  if (nativeOfferId === unconfirmedSteer || nativeOfferId === unreportedSteer) return true;
  if (effect.attemptCount === 0 || nativeOfferId === unofferedSteer) return false;
  if (turn?.nativeTurnRef == null) return true;
  // A queued report must be a provider update to an initially completed
  // item. Pi sends one for disposition=queued. Receipt-tracking Codex starts
  // pending before dispatch. ACP and OpenCode can emit pending while sending.
  const reportedQueued =
    effect.request.noReadReceipt === true &&
    (turn.nativeTurnRef.driver === "pi" || turn.nativeTurnRef.driver === "codex");
  if (nativeOfferId === undefined && !reportedQueued) return true;
  if (interruptedAttemptId !== undefined)
    return (
      !reportedQueued || turn.runAttemptId !== interruptedAttemptId || turn.status !== "interrupted"
    );
  if (turn.nativeTurnRef.driver !== "codex") return false;
  if (
    reportedQueued &&
    replacement &&
    replacementDroppedSteer(turn, replacement.run, replacement.records)
  )
    return false;
  return (
    settlement == null ||
    settlement.runAttemptId !== turn.runAttemptId ||
    settlement.providerTurnId !== turn.id ||
    settlement.status !== turn.status ||
    (turn.status !== "completed" && turn.status !== "failed")
  );
}

function provesRecoverableSteer(
  effect: SteeringEffect,
  receipt: CommandReceiptV2 | undefined,
  item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
  run: OrchestrationV2Run,
  turn: OrchestrationV2ProviderTurn | undefined,
  provenOffer: boolean,
  attemptId = run.activeAttemptId,
) {
  const { request } = effect;
  return (
    (unclaimedRetiredSteer(effect, run) || (provenOffer && effect.attemptCount > 0)) &&
    effect.threadId === run.threadId &&
    effect.id === `effect:${effect.commandId}:${request.type}:${request.providerTurnId}` &&
    receipt?.threadId === effect.threadId &&
    receipt.status === "accepted" &&
    receipt.error === null &&
    receipt.resultSequence > 0 &&
    (request.type === "provider-turn.steer-batch"
      ? receipt.commandType === "queued-message.promote-batch-to-steer" &&
        request.messageId === request.messageIds[0] &&
        new Set(request.messageIds).size === request.messageIds.length
      : receipt.commandType === "message.dispatch" ||
        receipt.commandType === "queued-message.promote-to-steer") &&
    turn?.id === request.providerTurnId &&
    turn.id === item.providerTurnId &&
    turn.runAttemptId === attemptId &&
    turn.providerThreadId === request.providerThreadId &&
    turn.providerThreadId === item.providerThreadId
  );
}

export function recordedSteerMembership(
  effect: SteeringEffect,
  receipt: CommandReceiptV2,
  run: OrchestrationV2Run,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  return recordedSteerSource(effect, receipt, events) === run.id;
}

export const steerBatchRestoreReceiptId = (effect: Pick<OrchestrationEffectV2, "id">) =>
  CommandId.make(`command:steer-batch-restore:${effect.id}`);

export const steerFollowUpReceiptId = (effect: Pick<OrchestrationEffectV2, "id">) =>
  CommandId.make(`command:steer-follow-up:${effect.id}`);

export const unreadSteerReceiptId = (runId: OrchestrationV2Run["id"], messageId: MessageId) =>
  CommandId.make(`command:unread-steer:${runId}:${messageId}`);

function recordedSteerSource(
  effect: SteeringEffect,
  receipt: CommandReceiptV2 | undefined,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  const { request } = effect;
  if (
    receipt?.commandId !== effect.commandId ||
    receipt.threadId !== effect.threadId ||
    receipt.status !== "accepted" ||
    receipt.error !== null ||
    receipt.resultSequence <= 0 ||
    events.at(-1)?.sequence !== receipt.resultSequence ||
    (request.type === "provider-turn.steer-batch"
      ? receipt.commandType !== "queued-message.promote-batch-to-steer"
      : receipt.commandType !== "queued-message.promote-to-steer" &&
        receipt.commandType !== "message.dispatch")
  )
    return undefined;
  const items = events.flatMap(({ event }) =>
    event.type === "turn-item.updated" &&
    event.threadId === effect.threadId &&
    event.payload.type === "user_message" &&
    event.payload.providerThreadId === request.providerThreadId &&
    event.payload.providerTurnId === request.providerTurnId
      ? [event.payload]
      : [],
  );
  const source = items[0]?.runId ?? undefined;
  const ids = request.type === "provider-turn.steer" ? [request.messageId] : request.messageIds;
  return items.length === ids.length &&
    items.every((item, index) => item.runId === source && item.messageId === ids[index])
    ? source
    : undefined;
}

function provesPriorSteerRestoration(
  effect: SteeringEffect,
  promotionSequence: number,
  expectedReceipt: CommandId,
  restoration: CommandReceiptV2 | undefined,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
  nextPromotionSequence: number,
) {
  const { request, threadId } = effect;
  const ids = request.type === "provider-turn.steer" ? [request.messageId] : request.messageIds;
  // The worker can lose its lease after the restoration transaction commits.
  const restoreOnly =
    hasSteerBatchRestoration(effect) &&
    (effect.status === "failed"
      ? effect.leaseOwner === null && effect.completedAt !== null
      : effect.completedAt === null);
  const settled =
    effect.leaseOwner === null &&
    effect.completedAt !== null &&
    (effect.status === "succeeded" || retiredSteer(effect));
  if (
    request.messageId !== ids[0] ||
    new Set(ids).size !== ids.length ||
    effect.attemptCount === 0 ||
    (!restoreOnly && !settled) ||
    effect.nativeCreationExecutionReference !== undefined ||
    effect.id !== `effect:${effect.commandId}:${request.type}:${request.providerTurnId}` ||
    restoration?.threadId !== threadId ||
    restoration.commandId !== expectedReceipt ||
    restoration.status !== "accepted" ||
    restoration.error !== null ||
    restoration.commandType !== "message.dispatch" ||
    restoration.resultSequence <= promotionSequence ||
    restoration.resultSequence >= nextPromotionSequence ||
    events.at(-1)?.sequence !== restoration.resultSequence
  )
    return false;
  const queued = events.flatMap(({ event }) =>
    event.type === "run.created" && event.threadId === threadId && event.payload.status === "queued"
      ? [event.payload]
      : [],
  );
  const messages = new Map(
    events.flatMap(({ event }) =>
      event.type === "message.updated" && event.threadId === threadId
        ? [[event.payload.id, event.payload.runId] as const]
        : [],
    ),
  );
  return (
    queued.length === ids.length &&
    queued.every(
      (run, index) =>
        run.userMessageId === ids[index] && messages.get(run.userMessageId) === run.id,
    )
  );
}

export function findPromotedSteerRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  messageId: MessageId,
  sourceRunId: OrchestrationV2Run["id"],
) {
  return runs.findLast(
    (run) =>
      run.id !== sourceRunId &&
      run.userMessageId === messageId &&
      run.status === "cancelled" &&
      run.startedAt === null,
  );
}

export function originalSteerRequestTime(
  runs: ReadonlyArray<OrchestrationV2Run>,
  message: OrchestrationV2ConversationMessage,
  source: OrchestrationV2Run,
) {
  const original = runs.find(
    (run) =>
      run.id !== source.id &&
      run.userMessageId === message.id &&
      run.status === "cancelled" &&
      run.startedAt === null,
  );
  return original?.requestedAt ?? message.createdAt;
}

export function recordedSteerBatchFollowUps(
  head: SteerFollowUp,
  tail: ReadonlyArray<SteerFollowUp>,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  const queued = events.flatMap(({ event }) =>
    event.type === "run.created" &&
    event.threadId === head.threadId &&
    event.payload.status === "queued"
      ? [event.payload.userMessageId]
      : [],
  );
  const commands = [head, ...tail];
  return (
    queued.length === commands.length &&
    commands.every((member, i) => member.messageId === queued[i])
  );
}

export function planSteerBatchFollowUps(
  effect: OrchestrationEffectV2,
  request: Extract<SteeringRequest, { readonly type: "provider-turn.steer-batch" }>,
  records: Pick<
    OrchestrationV2ThreadProjection,
    "providerTurns" | "attempts" | "runs" | "messages"
  >,
  replay: boolean,
): ReadonlyArray<SteerFollowUp> {
  const turn = records.providerTurns.find(
    (candidate) =>
      candidate.id === request.providerTurnId &&
      candidate.providerThreadId === request.providerThreadId,
  );
  const source = records.attempts.find((attempt) => attempt.id === turn?.runAttemptId);
  if (source === undefined) return [];
  const followUps: SteerFollowUp[] = [];
  for (const [index, messageId] of request.messageIds.entries()) {
    const message = records.messages.find((row) => row.id === messageId);
    if (message === undefined || (!replay && message.runId !== source.runId)) return [];
    const original = records.runs.findLast(
      (run) => run.userMessageId === message.id && run.id !== source.runId,
    );
    const selection = request.modelSelection ?? original?.modelSelection;
    followUps.push({
      type: "message.dispatch",
      commandId:
        index === 0
          ? steerBatchRestoreReceiptId(effect)
          : CommandId.make(`${steerBatchRestoreReceiptId(effect)}:${index}`),
      threadId: effect.threadId,
      messageId,
      steerFollowUpOfRunId: source.runId,
      steerFollowUpAfterRunOrdinal: 0,
      text: message.text,
      attachments: message.attachments,
      ...(message.context ? { context: message.context } : {}),
      ...(selection !== undefined && message.followsThreadSelection !== true
        ? { modelSelection: selection }
        : {}),
      dispatchMode: { type: "queue_after_active" },
      queuedToolBoundaryEligible: index > 0,
      createdBy: message.createdBy,
      creationSource: message.creationSource,
      ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
      ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
      ...(message.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: message.scheduledTaskId }),
    });
  }
  return followUps;
}
