// oxlint-disable effecttsgo/node-builtin-import -- a synchronous, non-secret digest keeps the bounded item ID a pure function of the request ID.
import * as NodeCrypto from "node:crypto";

import { type RuntimeRequestId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  ATTENTION_INBOX_ITEM_ID_MAX_LENGTH,
  type AttentionInboxEvent,
  AttentionInboxItem,
  type AttentionInboxItemKey,
  type AttentionInboxSnapshot,
  AttentionInboxError,
  attentionInboxItemKey,
} from "@t3tools/contracts/jones/attentionInbox";
import { isVoiceIngressChannel } from "@t3tools/contracts/jones/ingressProvenance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { GuardHoldService } from "../destructiveGuardHold/GuardHoldService.ts";
import { IngressProvenanceService } from "../ingressProvenance/IngressProvenanceService.ts";
import { backgroundRead } from "../serverParallelism/readClassification.ts";
import { readStartFailures } from "./startFailures.ts";

export class AttentionInbox extends Context.Service<
  AttentionInbox,
  {
    readonly snapshot: Effect.Effect<AttentionInboxSnapshot, AttentionInboxError>;
    /** A snapshot, then only what changed. A client that falls behind resubscribes for a snapshot. */
    readonly events: Stream.Stream<AttentionInboxEvent, AttentionInboxError>;
  }
>()("t3/jones/attentionInbox/AttentionInboxService/AttentionInbox") {}

const isProviderRequestKind = Schema.is(ProviderRequestKind);
const REFRESH_INTERVAL = Duration.seconds(2);
/** Thread shells are the costly part of a refresh; many subscribers share one read this often. */
const SHELL_READ_MIN_AGE_MILLIS = 1_500;

const sameItem = Schema.toEquivalence(AttentionInboxItem);
const sameItems = Schema.toEquivalence(Schema.Array(AttentionInboxItem));
const encodeItem = Schema.encodeUnknownExit(AttentionInboxItem);
/** An item the RPC cannot encode is warned about once per key; this caps the keys remembered. */
const MAX_WARNED_ITEM_KEYS = 1_024;

const ITEM_ID_DIGEST_PREFIX = "~sha256:";
const ITEM_ID_DIGEST_LENGTH = ITEM_ID_DIGEST_PREFIX.length + 64;

/**
 * An `itemId` within the published bound for any source identifier. One that fits is used as
 * it is; a longer one keeps a readable prefix and ends in the SHA-256 digest of the whole
 * identifier, so the same request always gets the same `itemId` and two requests do not share one.
 * The full identifier still travels in `requestId` or `turnItemId`, which a client answers with.
 */
export const boundedAttentionInboxItemId = (id: string): string => {
  if (id.length <= ATTENTION_INBOX_ITEM_ID_MAX_LENGTH) return id;
  const digest = NodeCrypto.createHash("sha256").update(id, "utf8").digest("hex");
  const prefix = id.slice(0, ATTENTION_INBOX_ITEM_ID_MAX_LENGTH - ITEM_ID_DIGEST_LENGTH);
  return `${prefix}${ITEM_ID_DIGEST_PREFIX}${digest}`;
};

/**
 * Splits items into those the RPC can encode and those it cannot. One item that breaks the
 * published contract must cost only that item, never the whole list or subscription.
 */
export const partitionEncodableAttentionInboxItems = (
  items: ReadonlyArray<AttentionInboxItem>,
): {
  readonly encodable: ReadonlyArray<AttentionInboxItem>;
  readonly rejected: ReadonlyArray<{ readonly item: AttentionInboxItem; readonly reason: string }>;
} => {
  const encodable: Array<AttentionInboxItem> = [];
  const rejected: Array<{ readonly item: AttentionInboxItem; readonly reason: string }> = [];
  for (const item of items) {
    const exit = encodeItem(item);
    if (Exit.isSuccess(exit)) encodable.push(item);
    else {
      const error = Cause.squash(exit.cause);
      rejected.push({ item, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { encodable, rejected };
};

const excerpt = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** Guard holds first, then the oldest waiting request first. Pure so the order is testable. */
export const compareAttentionInboxItems = (left: AttentionInboxItem, right: AttentionInboxItem) => {
  const byKind = Number(right.kind === "guard_hold") - Number(left.kind === "guard_hold");
  if (byKind !== 0) return byKind;
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
  return left.itemId < right.itemId ? -1 : left.itemId > right.itemId ? 1 : 0;
};

/** What changed between two ordered lists, as the events a subscriber applies in order. */
export const diffAttentionInbox = (
  previous: ReadonlyArray<AttentionInboxItem>,
  next: ReadonlyArray<AttentionInboxItem>,
  revision: number,
): ReadonlyArray<AttentionInboxEvent> => {
  const before = new Map(previous.map((item) => [attentionInboxItemKey(item), item] as const));
  const after = new Map(next.map((item) => [attentionInboxItemKey(item), item] as const));
  const events: Array<AttentionInboxEvent> = [];
  for (const [key, item] of before) {
    if (after.has(key)) continue;
    const itemKey: AttentionInboxItemKey = {
      environmentId: item.environmentId,
      kind: item.kind,
      itemId: item.itemId,
    };
    events.push({ type: "remove", revision, key: itemKey });
  }
  for (const [key, item] of after) {
    const earlier = before.get(key);
    if (earlier === undefined || !sameItem(earlier, item))
      events.push({ type: "upsert", revision, item });
  }
  return events;
};

const active = (thread: Pick<OrchestrationV2ThreadShell, "archivedAt" | "deletedAt">) =>
  thread.archivedAt === null && thread.deletedAt === null;

/**
 * Targeted indexed query for active threads that may currently surface a pending request
 * or secret card in the inbox. Reads existing upstream indexes instead of scanning every
 * active thread shell.
 */
export const PENDING_ATTENTION_THREAD_IDS_SQL = `
  WITH candidate_threads AS (
    SELECT request.thread_id
    FROM orchestration_v2_projection_runtime_requests request
    WHERE request.status = 'pending'
    UNION
    SELECT r.thread_id
    FROM orchestration_v2_projection_runs r
    CROSS JOIN orchestration_v2_projection_turn_items secret
      ON secret.thread_id = r.thread_id
      AND secret.run_id = r.run_id
      AND secret.type = 'secret_request'
      AND secret.status = 'waiting'
    WHERE r.status IN ('preparing', 'starting', 'running', 'waiting')
  )
  SELECT t.thread_id
  FROM candidate_threads c
  JOIN orchestration_v2_projection_threads t
    ON t.thread_id = c.thread_id
  WHERE t.deleted_at IS NULL
    AND t.archived_at IS NULL
`;

type PendingRuntimeRequest = NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>;

type InFlightShellRead =
  | { readonly _tag: "ok"; readonly items: ReadonlyArray<AttentionInboxItem> }
  | { readonly _tag: "retry" };

type ShellReadAction =
  | { readonly _tag: "hit"; readonly items: ReadonlyArray<AttentionInboxItem> }
  | {
      readonly _tag: "join";
      readonly deferred: Deferred.Deferred<InFlightShellRead, AttentionInboxError>;
    }
  | {
      readonly _tag: "lead";
      readonly deferred: Deferred.Deferred<InFlightShellRead, AttentionInboxError>;
    };

interface ShellItemsCache {
  readonly readAt: number;
  readonly items: ReadonlyArray<AttentionInboxItem>;
  readonly inFlight: Deferred.Deferred<InFlightShellRead, AttentionInboxError> | undefined;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const projections = yield* ProjectionStoreV2;
  const holds = yield* GuardHoldService;
  const provenance = yield* Effect.serviceOption(IngressProvenanceService);
  const environmentId = yield* environment.getEnvironmentId;
  const storageError = () => new AttentionInboxError({ code: "storage_unavailable" });

  // The revision rises only when the list does; it starts at the clock so a restart never goes back.
  const state = yield* Ref.make<{
    readonly revision: number;
    readonly items: ReadonlyArray<AttentionInboxItem>;
  }>({ revision: yield* Clock.currentTimeMillis, items: [] });
  const shellItems = yield* Ref.make<ShellItemsCache>({
    readAt: Number.NEGATIVE_INFINITY,
    items: [],
    inFlight: undefined,
  });

  const warnedItemKeys = new Set<string>();
  const warnUnencodable = (item: AttentionInboxItem, reason: string) =>
    Effect.suspend(() => {
      const key = attentionInboxItemKey(item);
      if (warnedItemKeys.has(key)) return Effect.void;
      if (warnedItemKeys.size >= MAX_WARNED_ITEM_KEYS) warnedItemKeys.clear();
      warnedItemKeys.add(key);
      return Effect.logWarning(
        "Attention inbox left out an item that does not fit the published contract",
      ).pipe(
        Effect.annotateLogs({
          kind: item.kind,
          threadIdLength: item.threadId.length,
          itemIdLength: item.itemId.length,
          reason,
        }),
      );
    });

  const voiceTainted = Effect.fn("AttentionInbox.voiceTainted")(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    if (Option.isNone(provenance)) return undefined;
    return yield* provenance.value.lineageForRequest(threadId, requestId).pipe(
      Effect.map((lineage) => lineage !== undefined && isVoiceIngressChannel(lineage.channel)),
      Effect.orElseSucceed(() => undefined),
    );
  });

  const pendingRequestItem = Effect.fn("AttentionInbox.pendingRequestItem")(function* (
    thread: OrchestrationV2ThreadShell,
    request: PendingRuntimeRequest,
  ) {
    const base = {
      environmentId,
      threadId: thread.id,
      threadTitle: thread.title,
      projectId: thread.projectId,
      createdAt: DateTime.formatIso(request.createdAt),
      itemId: boundedAttentionInboxItemId(request.id),
    };
    const context = yield* projections.getRuntimeResponseContext(thread.id, request.id);
    if (context.request !== undefined) {
      const kind = context.request.kind;
      if (kind === "user_input") {
        const item = context.item;
        const questions = item?.type === "user_input_request" ? item.questions : [];
        const first = questions[0];
        return {
          ...base,
          kind: "user_input",
          requestId: request.id,
          questionCount: questions.length,
          ...(first === undefined ? {} : { contextExcerpt: excerpt(first.question, 400) }),
        } satisfies AttentionInboxItem;
      }
      // Dynamic tool calls and auth refreshes are not approvals the owner gives here.
      if (!isProviderRequestKind(kind)) return undefined;
      const prompt = context.item?.type === "approval_request" ? context.item.prompt : undefined;
      const tainted = yield* voiceTainted(thread.id, request.id);
      return {
        ...base,
        kind: "tool_approval",
        requestId: request.id,
        requestKind: kind,
        summary: excerpt(prompt ?? `Approve ${kind}`, 400),
        ...(tainted === undefined ? {} : { voiceTainted: tainted }),
      } satisfies AttentionInboxItem;
    }
    // A card, not a runtime request: only a secret card is offered, and never as a question.
    const turnItem = yield* projections.getTurnItem({
      threadId: thread.id,
      itemId: TurnItemId.make(request.id),
    });
    if (turnItem?.type !== "secret_request" || turnItem.secretStatus !== "pending")
      return undefined;
    return {
      ...base,
      kind: "secret_request",
      turnItemId: turnItem.id,
      label: excerpt(turnItem.label, 240),
    } satisfies AttentionInboxItem;
  });

  const readShellItems = Effect.gen(function* () {
    const candidateRows = yield* sql
      .unsafe<{ readonly thread_id: string }>(PENDING_ATTENTION_THREAD_IDS_SQL)
      .pipe(NodeSqliteClient.readOnly);
    const items: Array<AttentionInboxItem> = [
      ...(yield* readStartFailures(sql, environmentId, boundedAttentionInboxItemId)),
    ];
    for (const row of candidateRows) {
      const thread = yield* projections.getThreadShell(ThreadId.make(row.thread_id));
      if (thread === null || !active(thread) || thread.pendingRuntimeRequest === null) continue;
      const item = yield* pendingRequestItem(thread, thread.pendingRuntimeRequest);
      if (item !== undefined) items.push(item);
    }
    return items;
  }).pipe(Effect.mapError(storageError));

  const cachedShellItems: Effect.Effect<
    ReadonlyArray<AttentionInboxItem>,
    AttentionInboxError
  > = Effect.suspend(() =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const nextDeferred = yield* Deferred.make<InFlightShellRead, AttentionInboxError>();
        const action = yield* Ref.modify(
          shellItems,
          (current): [ShellReadAction, ShellItemsCache] => {
            if (now - current.readAt < SHELL_READ_MIN_AGE_MILLIS) {
              return [{ _tag: "hit", items: current.items }, current];
            }
            if (current.inFlight !== undefined) {
              return [{ _tag: "join", deferred: current.inFlight }, current];
            }
            return [
              { _tag: "lead", deferred: nextDeferred },
              { ...current, inFlight: nextDeferred },
            ];
          },
        );

        if (action._tag === "hit") return action.items;
        if (action._tag === "join") {
          const joined = yield* restore(Deferred.await(action.deferred));
          if (joined._tag === "ok") return joined.items;
          return yield* restore(cachedShellItems);
        }

        const exit = yield* Effect.exit(restore(readShellItems));
        if (Exit.isSuccess(exit)) {
          const completedAt = yield* Clock.currentTimeMillis;
          yield* Ref.set(shellItems, {
            readAt: completedAt,
            items: exit.value,
            inFlight: undefined,
          });
          yield* Deferred.succeed(action.deferred, { _tag: "ok", items: exit.value });
          return exit.value;
        }

        yield* Ref.update(shellItems, (current) =>
          current.inFlight === action.deferred ? { ...current, inFlight: undefined } : current,
        );
        if (Cause.hasInterruptsOnly(exit.cause)) {
          yield* Deferred.succeed(action.deferred, { _tag: "retry" });
        } else {
          yield* Deferred.done(action.deferred, Exit.failCause(exit.cause));
        }
        return yield* Effect.failCause(exit.cause);
      }),
    ),
  );

  const collect = Effect.gen(function* () {
    const items: Array<AttentionInboxItem> = [...(yield* cachedShellItems)];
    const pendingHolds = yield* holds.list({ statuses: ["pending"] });
    for (const hold of pendingHolds) {
      const thread = yield* projections.getThreadShell(hold.threadId);
      if (thread === null || !active(thread)) continue;
      items.push({
        environmentId,
        kind: "guard_hold",
        itemId: boundedAttentionInboxItemId(hold.holdId),
        threadId: thread.id,
        threadTitle: thread.title,
        projectId: thread.projectId,
        createdAt: hold.createdAt,
        hold,
      });
    }
    const { encodable, rejected } = partitionEncodableAttentionInboxItems(items);
    for (const { item, reason } of rejected) yield* warnUnencodable(item, reason);
    return encodable.toSorted(compareAttentionInboxItems);
  }).pipe(Effect.mapError(storageError));

  const snapshot: AttentionInbox["Service"]["snapshot"] = Effect.gen(function* () {
    const items = yield* collect;
    const generatedAt = DateTime.formatIso(yield* DateTime.now);
    const next = yield* Ref.modify(state, (current) => {
      const revision = sameItems(current.items, items) ? current.revision : current.revision + 1;
      const updated = { revision, items };
      return [updated, updated] as const;
    });
    return { environmentId, revision: next.revision, generatedAt, items };
  });

  const events: AttentionInbox["Service"]["events"] = Stream.unwrap(
    Effect.gen(function* () {
      const first = yield* snapshot;
      const last = yield* Ref.make(first);
      const opening: AttentionInboxEvent = { type: "snapshot", snapshot: first };
      const triggers: Stream.Stream<void> = Stream.merge(
        holds.changes,
        // Drop the immediate t=0 tick because `first` already took the opening snapshot.
        Stream.tick(REFRESH_INTERVAL).pipe(Stream.drop(1)),
      );
      const deltas: Stream.Stream<AttentionInboxEvent, AttentionInboxError> = triggers.pipe(
        Stream.mapEffect(() =>
          Effect.gen(function* () {
            const next = yield* snapshot.pipe(backgroundRead);
            const previous = yield* Ref.getAndSet(last, next);
            return next.revision === previous.revision
              ? []
              : diffAttentionInbox(previous.items, next.items, next.revision);
          }),
        ),
        Stream.flattenIterable,
      );
      return Stream.concat(Stream.make(opening), deltas);
    }),
  );

  return AttentionInbox.of({ snapshot, events });
});

export const layer = Layer.effect(AttentionInbox, make);
