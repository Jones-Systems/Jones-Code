import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Review from "@t3tools/contracts/jones/remoteAdmissionReview";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { isPeerTransportFailure } from "../peerTransport/PeerMcpTransport.ts";
import { evidenceDigest } from "../remoteAdmissionIntegration/LaunchRecovery.ts";
import { DependencyWakeCommit } from "../threadResultDependencies/DependencyCommit.ts";
import * as Bindings from "./OriginPeerBindings.ts";
import * as Delivery from "./OriginDelivery.ts";
import {
  decodeReturnBinding,
  decodeLaunchResult,
  encodeIntent,
  encodeLaunchResult,
  intent,
  makeOriginStore,
  returnBinding,
  type ObservationRow,
} from "./OriginStore.ts";

const encodeGrant = Schema.encodeSync(Schema.fromJsonString(Review.RemoteAdmissionGrant));
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

export const FALLBACK_MS = 600_000;
export const STALE_MS = 900_000;
export const cacheIsStale = (observedAt: string, now: number) =>
  now - Date.parse(observedAt) >= STALE_MS;
export class OriginCoordinator extends Context.Service<
  OriginCoordinator,
  {
    /** Changed generations only, or all active links on startup, intent and fallback. Null retires a follower. */
    readonly reconcile: (
      changes: ReadonlyMap<EnvironmentId, string | null>,
    ) => Effect.Effect<void, OrchestratorMcpFailure, import("effect/Scope").Scope>;
  }
>()("t3/jones/remoteAdmissionOrigin/OriginCoordinator") {}
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const bindings = yield* Bindings.OriginPeerBindings;
  const delivery = yield* Delivery.OriginDelivery;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;
  const completionScope = yield* Effect.scope;
  const completionWaits = new Set<string>();
  const store = makeOriginStore(sql);
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  // A paused generation stays in this map until replacement, including reconnects.
  const running = new Map<
    string,
    { generation: string; wakeup: Queue.Queue<void>; fiber?: Fiber.Fiber<void> }
  >();
  const current = Effect.fn("OriginCoordinator.current")(function* (
    binding: Bindings.OriginPeerBinding,
  ) {
    const latest = yield* bindings.current(binding.environmentId);
    return (
      latest?.generation === binding.generation &&
      latest.receiverSessionId === binding.receiverSessionId
    );
  });
  const call = <S extends Schema.Decoder<unknown>>(
    binding: Bindings.OriginPeerBinding,
    tool: string,
    args: Record<string, unknown>,
    success: S,
  ) =>
    peers.call({
      environmentId: binding.environmentId,
      expectedGeneration: binding.generation,
      limits: binding.limits,
      tool,
      arguments: args,
      success,
    });
  const notifyWhenLaunchEnds = Effect.fn("OriginCoordinator.notifyWhenLaunchEnds")(function* (
    row: ObservationRow,
    threadId: ThreadId,
  ) {
    const peer = yield* bindings.current(EnvironmentId.make(row.peer_environment_id));
    if (peer?.generation !== row.link_generation || peer.receiverSessionId !== row.session_id)
      return;
    const target = { ...peer, limits: intent(row).limits ?? peer.limits };
    // A linked keyed launch uses its thread ID as the first message ID. Match
    // that message, even if a later run is now the most recent in the thread.
    const created = yield* call(
      target,
      "t3_thread_read",
      { threadId, afterPosition: -1, view: "messages", limit: 10, maxCharsPerItem: 1 },
      OrchestratorMcpThreadReadResult,
    );
    if (created.thread.threadId !== threadId) return;
    const runId = created.items.find(
      (item) =>
        item.visibility === "local" &&
        item.sourceThreadId === threadId &&
        item.type === "user_message" &&
        item.messageId === MessageId.make(threadId),
    )?.runId;
    if (runId == null) return;
    const ended = yield* Delivery.waitForRemoteLaunchCompletion(
      call(
        target,
        "t3_thread_wait",
        { threadId, runId, timeoutMs: 20_000, untilDelegatedWorkSettled: true },
        OrchestratorMcpThreadWaitResult,
      ),
    );
    if (
      ended?.threadId !== threadId ||
      (ended.resultRun?.originalRunId ?? ended.runId) !== runId ||
      !(yield* current(peer))
    )
      return;
    return ended.resultRun?.status ?? ended.status;
  });
  const dispatchWake = Effect.fn("OriginCoordinator.dispatchWake")(function* (
    row: ObservationRow,
    result: Review.RemoteAdmissionLaunchResult,
    completion?: string,
  ) {
    if (yield* sql.withTransaction(store.suppressIfStoppedInTransaction(row, yield* now))) return;
    const binding = returnBinding(row);
    const messageId = MessageId.make(yield* random.uuidV4());
    const summary =
      completion === undefined
        ? `Linked launch result: ${result.outcome}`
        : `Launched thread ${completion}`;
    const detail = `Data from linked environment ${row.peer_environment_id}. ${Delivery.launchResultDetail(result)} Admission: ${row.admission_id ?? "unavailable"}. Confirmed created thread: ${result.stages.creation === "confirmed" ? (result.threadId ?? "unavailable") : "unconfirmed"}.`;
    yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(yield* random.uuidV4()),
        messageId,
        threadId: ThreadId.make(binding.originThreadId),
        text: `${summary}\n\n${detail}`,
        notification: {
          source: { kind: "background_task" },
          outcome:
            completion === undefined
              ? result.outcome === "created"
                ? "completed"
                : result.outcome === "unknown"
                  ? "unknown"
                  : "failed"
              : completion === "completed" || completion === "failed"
                ? completion
                : completion === "interrupted" || completion === "cancelled"
                  ? "cancelled"
                  : "unknown",
          summary,
          detail,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.provideService(DependencyWakeCommit, {
          kind: "remote_admission_origin",
          dependencyId: row.observation_key,
          observationKey: row.observation_key,
          generation: binding.waiterGeneration,
          waiterThreadId: ThreadId.make(binding.originThreadId),
          messageId,
          linkGeneration: row.link_generation,
          sessionId: row.session_id,
          committedAt: yield* now,
        }),
      );
  });
  const wake = Effect.fn("OriginCoordinator.wake")(function* (row: ObservationRow) {
    if (row.state !== "resolved" || !intent(row).registered || row.result_json === null) return;
    if (yield* sql.withTransaction(store.suppressIfStoppedInTransaction(row, yield* now))) return;
    const result = yield* decodeLaunchResult(row.result_json);
    const request = intent(row);
    if (
      row.kind !== "launch" ||
      request.phase !== "held" ||
      request.notifyOnCompletion !== true ||
      result.outcome !== "created" ||
      result.stages.creation !== "confirmed" ||
      result.stages.initialMessage !== "accepted" ||
      result.threadId === null
    )
      return yield* dispatchWake(row, result);

    // Keep the original durable wake pending until this run ends. Repeated
    // observations share one waiter and the origin commit still owns delivery.
    const threadId = ThreadId.make(result.threadId);
    if (completionWaits.has(row.observation_key)) return;
    completionWaits.add(row.observation_key);
    yield* notifyWhenLaunchEnds(row, threadId).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((completion) => dispatchWake(row, result, completion)),
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(
        Effect.sync(() => {
          completionWaits.delete(row.observation_key);
        }),
      ),
      Effect.forkIn(completionScope, { startImmediately: true }),
    );
  });
  const registerRetry = Effect.fn("OriginCoordinator.registerRetry")(function* (
    peer: Bindings.OriginPeerBinding,
    row: ObservationRow,
  ) {
    if (intent(row).registered) return true;
    if (
      row.kind !== "retry" ||
      row.attempt_id === null ||
      row.peer_environment_id !== peer.environmentId ||
      row.link_generation !== peer.generation ||
      row.session_id !== peer.receiverSessionId ||
      !(yield* current(peer))
    )
      return false;
    // A retained observation is sufficient to reconcile this idempotent call.
    // Claimed/completed attempts no longer appear in the discovery projection.
    yield* call(
      { ...peer, limits: intent(row).limits ?? Bindings.protocolLimits },
      "t3_remote_admission_attempt_register",
      { attemptId: row.attempt_id, observationKey: row.observation_key },
      Review.RemoteAdmissionAttemptRegisterResult,
    );
    if (!(yield* current(peer))) return false;
    yield* sql.withTransaction(
      store.updateIntent(row.observation_key, { registered: true }, yield* now),
    );
    return true;
  });
  const follow = Effect.fn("OriginCoordinator.follow")(function* (
    peer: Bindings.OriginPeerBinding,
    row: ObservationRow,
  ) {
    if (delivery.isSending(row.observation_key) || intent(row).legacyWire) return;
    if (row.kind === "retry" && !(yield* registerRetry(peer, row))) return;
    if (row.state === "intent" || row.state === "pending") {
      const observed =
        row.kind === "retry"
          ? yield* bindings.observeRetry(peer, row.attempt_id!, row.observation_key)
          : yield* call(
              peer,
              "t3_remote_admission_observe",
              { clientRequestId: row.client_request_id },
              Review.RemoteAdmissionObservation,
            );
      if (!(yield* current(peer))) return;
      // Unknown evidence while the receiver can still make progress is provisional.
      const resolved =
        observed.result?.outcome === "unknown" &&
        (observed.admission === null ||
          ["evaluating", "held", "passed", "approved", "dispatching"].includes(
            observed.admission.status,
          ))
          ? undefined
          : observed.result;
      if (observed.admission || resolved) {
        const timestamp = yield* now;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            if (observed.admission)
              yield* store.observeAdmission(row.observation_key, observed.admission, timestamp);
            if (resolved)
              yield* store.resolve(
                row.observation_key,
                resolved,
                observed.admission?.id ?? null,
                timestamp,
              );
          }),
        );
      }
    }
    const fresh = yield* store.get(row.observation_key);
    if (!fresh) return;
    yield* wake(fresh);
    const committed = yield* store.get(row.observation_key);
    if (
      !committed ||
      !intent(committed).registered ||
      committed.link_generation !== peer.generation ||
      committed.session_id !== peer.receiverSessionId ||
      intent(committed).acknowledged ||
      !["delivered", "suppressed"].includes(committed.state)
    )
      return;
    if (!(yield* current(peer))) return;
    const disposition = committed.state === "delivered" ? "delivered" : "suppressed";
    if (committed.kind === "recovered_notice")
      yield* call(
        peer,
        "t3_remote_admission_notice_ack",
        {
          receiverEnvironmentId: peer.environmentId,
          admissionId: committed.admission_id,
          recoveredRevision: committed.recovered_revision,
          disposition,
        },
        Review.RemoteAdmissionAckResult,
      );
    else if (committed.kind === "retry")
      yield* bindings.ackRetry(peer, committed.attempt_id!, committed.observation_key, disposition);
    else
      yield* call(
        peer,
        "t3_remote_admission_ack",
        { clientRequestId: committed.client_request_id, disposition },
        Review.RemoteAdmissionAckResult,
      );
    if (yield* current(peer))
      yield* sql.withTransaction(
        store.updateIntent(committed.observation_key, { acknowledged: true }, yield* now),
      );
  });
  // Individual admission/observation failures do not own the peer's delivery loop.
  const isolateRow = <E>(row: ObservationRow, effect: Effect.Effect<void, E>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logDebug("Origin launch observation row deferred.", {
              observationKey: row.observation_key,
            }),
      ),
    );
  const discover = Effect.fn("OriginCoordinator.discover")(function* (
    peer: Bindings.OriginPeerBinding,
    status: Review.RemoteAdmissionPeerStatus,
    rows: ReadonlyArray<ObservationRow>,
    observeRow: typeof isolateRow,
  ) {
    // Inline success/refusal released its waiter without a wake. It may not
    // have learned the receiver admission ID. Retry discovery fills only that
    // missing correlation via the original pure lookup; it never replays launch.
    if (
      status.attempts.some(
        (attempt) =>
          !rows.some(
            (row) => row.kind === "launch" && row.admission_id === attempt.rootAdmissionId,
          ),
      )
    ) {
      for (const root of rows.filter(
        (row) =>
          row.kind === "launch" &&
          row.admission_id === null &&
          !intent(row).legacyWire &&
          !delivery.isSending(row.observation_key),
      )) {
        if (!(yield* current(peer))) return;
        yield* observeRow(
          root,
          Effect.gen(function* () {
            const observed = yield* call(
              peer,
              "t3_remote_admission_observe",
              { clientRequestId: root.client_request_id },
              Review.RemoteAdmissionObservation,
            );
            if (!(yield* current(peer)) || observed.admission === null) return;
            yield* sql.withTransaction(
              store.observeAdmission(root.observation_key, observed.admission, yield* now),
            );
            root.admission_id = observed.admission.id;
          }),
        );
      }
    }
    for (const attempt of status.attempts) {
      if (!(yield* current(peer))) return;
      if (attempt.receiverEnvironmentId !== peer.environmentId) continue;
      const key = `retry:${peer.environmentId}:${attempt.attemptId}`;
      const existing = yield* store.get(key);
      // The register reply can be lost after the receiver advanced. Reconcile
      // our existing durable identity instead of waiting for "prepared" again.
      // Existing retry rows have already had their registration attempt this pass.
      if (existing || attempt.state !== "prepared") continue;
      const root = rows.find(
        (row) => row.kind === "launch" && row.admission_id === attempt.rootAdmissionId,
      );
      const predecessor = rows.find((row) => row.admission_id === attempt.predecessorAdmissionId);
      if (!root || !predecessor || !(yield* store.anchor(root.root_observation_key))) continue;
      const timestamp = yield* now;
      const row: ObservationRow = {
        ...root,
        observation_key: key,
        kind: "retry",
        root_observation_key: root.root_observation_key,
        predecessor_observation_key: predecessor.observation_key,
        client_request_id: attempt.attemptId,
        receiver_namespace: `admission-retry:${attempt.predecessorAdmissionId}`,
        admission_id: attempt.childAdmissionId,
        attempt_id: attempt.attemptId,
        result_json: null,
        state: "intent",
        created_at: timestamp,
        updated_at: timestamp,
        terminal_at: null,
        intent_json: encodeIntent({
          phase: "prepared",
          fingerprint: attempt.attemptId,
          registered: false,
          acknowledged: false,
          limits: intent(root).limits ?? Bindings.protocolLimits,
        }),
      };
      yield* observeRow(
        row,
        sql.withTransaction(store.prepareInTransaction(row)).pipe(
          Effect.flatMap((prepared) => registerRetry(peer, prepared)),
          Effect.asVoid,
        ),
      );
    }
    for (const notice of status.notices) {
      if (!(yield* current(peer))) return;
      if (notice.receiverEnvironmentId !== peer.environmentId) continue;
      const anchor = yield* store.anchor(notice.returnBinding.rootObservationKey);
      if (
        !anchor ||
        anchor.session_id !== peer.receiverSessionId ||
        anchor.peer_environment_id !== peer.environmentId
      )
        continue;
      const binding = decodeReturnBinding(anchor.return_binding_json);
      if (
        binding.originThreadId !== notice.returnBinding.originThreadId ||
        binding.returnRouteKey !== notice.returnBinding.returnRouteKey
      )
        continue;
      const key = `notice:${peer.environmentId}:${notice.admissionId}:${notice.recoveredRevision}`;
      const timestamp = yield* now;
      const row = yield* sql.withTransaction(
        store.prepareInTransaction({
          observation_key: key,
          peer_environment_id: peer.environmentId,
          link_generation: peer.generation,
          session_id: peer.receiverSessionId,
          client_request_id: key,
          receiver_namespace: `client:${peer.receiverSessionId}`,
          kind: "recovered_notice",
          root_observation_key: binding.rootObservationKey,
          predecessor_observation_key: null,
          admission_id: notice.admissionId,
          attempt_id: null,
          recovered_revision: notice.recoveredRevision,
          return_binding_json: anchor.return_binding_json,
          result_json: encodeLaunchResult(notice.result),
          state: "resolved",
          intent_json: encodeIntent({
            phase: "prepared",
            fingerprint: notice.evidenceDigest,
            registered: false,
            acknowledged: false,
          }),
          created_at: timestamp,
          updated_at: timestamp,
          terminal_at: null,
        }),
      );
      if (!intent(row).registered)
        yield* observeRow(
          row,
          Effect.gen(function* () {
            yield* call(
              peer,
              "t3_remote_admission_notice_register",
              {
                receiverEnvironmentId: peer.environmentId,
                admissionId: notice.admissionId,
                recoveredRevision: notice.recoveredRevision,
                observationKey: key,
              },
              Review.RemoteAdmissionNoticeRegisterResult,
            );
            if (yield* current(peer))
              yield* sql.withTransaction(store.updateIntent(key, { registered: true }, timestamp));
          }),
        );
    }
  });
  const resolveReplaced = Effect.fn("OriginCoordinator.resolveReplaced")(function* (
    peer: Bindings.OriginPeerBinding,
    retained: ReadonlyArray<ObservationRow>,
  ) {
    for (const row of retained) {
      if (
        row.peer_environment_id !== peer.environmentId ||
        row.link_generation === peer.generation ||
        !["intent", "pending"].includes(row.state) ||
        intent(row).legacyWire ||
        delivery.isSending(row.observation_key)
      )
        continue;
      const timestamp = yield* now;
      yield* store.resolve(
        row.observation_key,
        {
          outcome: "unknown",
          stages: {
            creation: "unknown",
            availability: "unknown",
            initialMessage: "unconfirmed",
            preparation: "unknown",
            providerProgress: "unknown",
          },
          threadId: null,
          recordedAt: timestamp,
          reasonCode: "link_replaced",
        },
        row.admission_id,
        timestamp,
      );
      const resolved = yield* store.get(row.observation_key);
      if (resolved) yield* isolateRow(resolved, wake(resolved));
    }
  });
  const run = Effect.fn("OriginCoordinator.run")(function* (
    environmentId: EnvironmentId,
    generation: string,
    wakeup: Queue.Queue<void>,
  ) {
    const peer = yield* bindings.current(environmentId);
    if (!peer || peer.generation !== generation) return;
    yield* resolveReplaced(peer, yield* store.list());
    const capabilities = yield* call(
      peer,
      "orchestrator_capabilities",
      {},
      OrchestratorMcpCapabilitiesResult,
    );
    const features = capabilities.features;
    const projection =
      features.remoteAdmissionPeerStatusVersion === Review.REMOTE_ADMISSION_PEER_STATUS_VERSION;
    const registration =
      features.remoteAdmissionCapabilitiesRegisterVersion ===
      Review.REMOTE_ADMISSION_CAPABILITIES_REGISTER_VERSION;
    const retry =
      features.remoteAdmissionRetryObservationVersion ===
      Review.REMOTE_ADMISSION_RETRY_OBSERVATION_VERSION;
    const recovered =
      features.remoteAdmissionRecoveredResultObservationVersion ===
      Review.REMOTE_ADMISSION_RECOVERED_RESULT_VERSION;
    // Long-poll support is independent: the parent negotiates it through this binding.
    const longPoll = projection && peer.peerLongPoll === true;
    if (registration) {
      const versions: Review.RemoteAdmissionPeerVersions = {
        ...(projection ? { peerProjection: Review.REMOTE_ADMISSION_PEER_STATUS_VERSION } : {}),
        ...(longPoll ? { peerLongPoll: Review.REMOTE_ADMISSION_PEER_STATUS_VERSION } : {}),
        ...(retry ? { retryObservation: Review.REMOTE_ADMISSION_RETRY_OBSERVATION_VERSION } : {}),
        ...(recovered
          ? { recoveredResultObservation: Review.REMOTE_ADMISSION_RECOVERED_RESULT_VERSION }
          : {}),
        ...(features.remoteAdmissionRecoveryStatusVersion ===
        Review.REMOTE_ADMISSION_RECOVERY_STATUS_VERSION
          ? { recoveryInspection: Review.REMOTE_ADMISSION_RECOVERY_STATUS_VERSION }
          : {}),
      };
      const registrationId = evidenceDigest([peer.generation, versions]);
      yield* call(
        peer,
        "t3_remote_admission_capabilities_register",
        { coordinatorGeneration: registrationId, versions },
        Review.RemoteAdmissionCapabilitiesRegisterResult,
      );
    }
    let after: string | undefined;
    let ordinal = (yield* sql<{
      ordinal: number;
    }>`SELECT COALESCE(MAX(ordinal),0) AS ordinal FROM jones_remote_grant_status_cache WHERE peer_environment_id = ${peer.environmentId} AND link_generation = ${peer.generation}`)[0]!
      .ordinal;
    while (yield* current(peer)) {
      const rows = (yield* store.list()).filter(
        (row) =>
          row.peer_environment_id === peer.environmentId &&
          row.session_id === peer.receiverSessionId &&
          row.link_generation === peer.generation,
      );
      // A failed row must neither stop its siblings nor sleep through a
      // reconnect on a peer without long polling.
      let disconnected = false;
      const observeRow: typeof isolateRow = (row, effect) =>
        isolateRow(
          row,
          effect.pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (isPeerTransportFailure(error)) disconnected = true;
              }),
            ),
          ),
        );
      const clock = Date.parse(yield* now);
      let relevant = rows.some(
        (row) =>
          ["intent", "pending", "resolved"].includes(row.state) ||
          (["delivered", "suppressed"].includes(row.state) && !intent(row).acknowledged) ||
          (row.result_json !== null && Date.parse(row.updated_at) > clock - 30 * 86400_000),
      );
      // Resume registration from local durable intent before discovery (including
      // a long poll). A lost accepted reply must not depend on re-listing a child.
      for (const row of rows) {
        if (row.kind === "retry" && !intent(row).registered)
          yield* observeRow(row, follow(peer, row));
      }
      if (projection) {
        const status = yield* call(
          peer,
          "t3_remote_admission_peer_status",
          { ...(after ? { after } : {}), timeoutMs: longPoll ? 50_000 : 0 },
          Review.RemoteAdmissionPeerStatus,
        );
        if (
          !(yield* current(peer)) ||
          status.receiverEnvironmentId !== peer.environmentId ||
          status.sessionId !== peer.receiverSessionId
        )
          return;
        after = status.after;
        ordinal += 1;
        const timestamp = yield* now;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (const grant of status.grants) {
              if (
                grant.binding.receiverEnvironmentId !== peer.environmentId ||
                grant.binding.sessionId !== peer.receiverSessionId
              )
                continue;
              relevant ||=
                grant.state !== "revoked" ||
                Date.parse(grant.revokedAt ?? grant.expiresAt) >
                  Date.parse(timestamp) - 30 * 86400_000;
              yield* sql`INSERT INTO jones_remote_grant_status_cache (peer_environment_id,link_generation,grant_id,ordinal,status_json,observed_at)
              VALUES (${peer.environmentId},${peer.generation},${grant.grantId},${ordinal},${encodeGrant(grant)},${timestamp})
              ON CONFLICT(peer_environment_id,link_generation,grant_id) DO UPDATE SET ordinal = excluded.ordinal, status_json = excluded.status_json, observed_at = excluded.observed_at`;
            }
          }),
        );
        yield* discover(
          peer,
          {
            ...status,
            attempts: retry && registration ? status.attempts : [],
            notices: recovered && registration ? status.notices : [],
          },
          rows,
          observeRow,
        );
      }
      // A sender on the previous link may have released its fence during this pass.
      const retained = yield* store.list();
      yield* resolveReplaced(peer, retained);
      const pendingRows = retained.filter(
        (row) =>
          row.peer_environment_id === peer.environmentId &&
          row.session_id === peer.receiverSessionId &&
          row.link_generation === peer.generation,
      );
      relevant ||= pendingRows.some((row) => ["intent", "pending", "resolved"].includes(row.state));
      for (const row of pendingRows) {
        if (!(yield* current(peer))) return;
        if (row.kind !== "retry" || intent(row).registered)
          yield* observeRow(row, follow(peer, row));
      }
      if (!relevant && !disconnected && (yield* Queue.size(wakeup)) === 0) return;
      const delay = longPoll ? 1_000 : disconnected ? 5_000 : FALLBACK_MS;
      yield* Effect.race(Effect.sleep(delay), Queue.take(wakeup));
    }
  });
  const reconcile = Effect.fn("OriginCoordinator.reconcile")(
    function* (changes: ReadonlyMap<EnvironmentId, string | null>) {
      if (!(yield* store.available)) return;
      const retained = yield* store.list();
      // A committed result already belongs to its original waiter. Its local
      // delivery survives an expired or replaced link, even before peer discovery.
      for (const row of retained) {
        if (row.state === "resolved") yield* isolateRow(row, wake(row));
      }
      for (const [environmentId, generation] of changes) {
        const old = running.get(environmentId);
        if (old?.generation === generation) {
          yield* Queue.offer(old.wakeup, undefined);
          continue;
        }
        if (old?.fiber) yield* Fiber.interrupt(old.fiber);
        running.delete(environmentId);
        if (generation === null) continue;
        const entry: { generation: string; wakeup: Queue.Queue<void>; fiber?: Fiber.Fiber<void> } =
          { generation, wakeup: yield* Queue.sliding<void>(1) };
        running.set(environmentId, entry);
        // Discovery can itself be offline. Keep it in the same per-peer fiber as
        // delivery so neither a slow handshake nor a retry holds up other links.
        entry.fiber = yield* Effect.gen(function* () {
          let delay = 1_000;
          while (true) {
            const result = yield* Effect.result(run(environmentId, generation, entry.wakeup));
            if (result._tag === "Success") break;
            const error = result.failure;
            if (delay === 1_000)
              yield* Effect.logWarning(
                "Origin launch follower paused or deferred; durable intent retained.",
                { environmentId },
              );
            // Auth failures pause this exact generation. No refresh/re-pair/admin path.
            if (isOrchestratorMcpFailure(error) && error.code === "capability_denied") return;
            if (!isOrchestratorMcpFailure(error) || error.code !== "orchestration_error") break;
            // A route failure may precede recordOutcome. Recheck even if no
            // other caller is around to report a successful connection.
            yield* Effect.race(Effect.sleep(delay), Queue.take(entry.wakeup));
            delay = Math.min(delay * 2, isPeerTransportFailure(error) ? 5_000 : 30_000);
          }
          if (running.get(environmentId) === entry) running.delete(environmentId);
        }).pipe(Effect.forkScoped);
      }
    },
    Effect.mapError(
      () =>
        // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Launch observation coordination is unavailable.",
        }),
    ),
  );
  return OriginCoordinator.of({ reconcile });
});
export const layer = Layer.effect(OriginCoordinator, make);
