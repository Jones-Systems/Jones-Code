import {
  CommandId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { DispatcherSlotError } from "@t3tools/contracts/jones/dispatcher";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import type { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import type { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import type { ServerSettingsService } from "../../serverSettings.ts";
import { readIngressByMessage, recordIngress } from "../ingressProvenance/store.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { isAccountFailure, type RecoveryAccounts } from "./RecoveryAccounts.ts";
import {
  finishReplay,
  type PendingReplay,
  readPendingReplays,
  readRecoveryChain,
  type RecoveryChain,
  recordRecovery,
  replayMessageId,
} from "./recoveryStore.ts";
import { ACCOUNT_CHECK_INTERVAL_MS, recoveryDueAt, recoveryState } from "./rotationPolicy.ts";
import { dispatcherDigest, type GuardedReplacement, readSlot, storageError } from "./slotStore.ts";
import { type HeldReason, readUnansweredRequests } from "./unansweredRequests.ts";

const REPLAY_COMMAND_PREFIX = "jones:dispatcher:replay:";
/** A delivery that still fails after this long is shown to the owner instead. */
const REPLAY_GIVE_UP_MS = 10 * 60_000;
/** In-thread account failover owns a failed run for at most this long. */
const FAILOVER_GRACE_MS = 10 * 60_000;

interface FailedDispatcher {
  readonly threadId: ThreadId;
  readonly threadCreatedAt: string;
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly runId: RunId;
  readonly failedAt: number;
  readonly failure: OrchestrationV2ProviderFailure | null;
  readonly failedInstanceId: ModelSelection["instanceId"];
  readonly previous: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly chain: RecoveryChain;
}

interface Replacement {
  readonly threadId: ThreadId;
  readonly slotRevision: number;
  readonly selection: ModelSelection;
}

/** What subscribers see while the bound Dispatcher's last run is a failure. */
export const describeRecovery = Effect.fn("DispatcherRecovery.describe")(function* (
  shell: OrchestrationV2ThreadShell,
) {
  const runId = shell.latestRunId;
  const failedAt = shell.latestRunCompletedAt ?? shell.latestRunRequestedAt;
  if (runId === null || failedAt === null || failedAt === undefined) return undefined;
  const { attempt, rootRunId } = yield* readRecoveryChain(shell.id, runId);
  const state = recoveryState({
    attempt,
    failedAt: DateTime.toEpochMillis(failedAt),
    now: yield* Clock.currentTimeMillis,
  });
  // One alert covers a chain of retries. After the last one, each new failure is news again.
  return { runId: state === "stopped" ? runId : rootRunId, state };
});

export function makeFailureRecovery(input: {
  readonly sql: SqlClient.SqlClient;
  readonly projections: ProjectionStoreV2["Service"];
  readonly projects: ProjectStoreV2["Service"];
  readonly orchestrator: Pick<OrchestratorV2["Service"], "dispatch">;
  readonly settings: ServerSettingsService["Service"];
  readonly accounts: RecoveryAccounts["Service"];
  readonly directoryAvailable: (path: string) => Effect.Effect<boolean>;
  readonly replace: (
    request: {
      readonly clientRequestId: string;
      readonly expectedRevision: number;
      readonly projectId: ProjectId;
      readonly modelSelection: ModelSelection;
    },
    guard: GuardedReplacement,
  ) => Effect.Effect<unknown, DispatcherSlotError>;
}) {
  const { sql, projections, projects, orchestrator, settings, accounts } = input;
  const withSql = Effect.provideService(SqlClient.SqlClient, sql);
  const tables = makeJonesTablePresence(sql);
  let lastCheck: { readonly runId: RunId; readonly at: number } | undefined;

  const failoverOwns = Effect.fn("DispatcherRecovery.failoverOwns")(function* (threadId: ThreadId) {
    if (!(yield* tables("jones_codex_failover_steps"))) return false;
    const open = yield* sql`
      SELECT 1 FROM jones_codex_failover_steps WHERE thread_id = ${threadId} AND status = 'switched'
      UNION ALL SELECT 1 FROM jones_codex_failover_decisions
      WHERE thread_id = ${threadId} AND state = 'deferred' LIMIT 1
    `;
    return open.length > 0;
  });

  /** The bound Dispatcher when it is idle after a failed run and nothing will restart it. */
  const readFailedDispatcher = Effect.fn("DispatcherRecovery.readFailedDispatcher")(function* () {
    const { binding, revision } = yield* readSlot();
    if (!binding) return null;
    const { threadId, threadCreatedAt } = binding;
    const shell = yield* projections.getThreadShell(threadId);
    if (
      !shell ||
      DateTime.formatIso(shell.createdAt) !== threadCreatedAt ||
      shell.archivedAt !== null ||
      shell.deletedAt !== null ||
      shell.status !== "failed" ||
      shell.activeRunId !== null ||
      shell.latestRunId === null ||
      shell.pendingRuntimeRequest !== null ||
      shell.blockedOnThreadWait === true ||
      (shell.pendingBackgroundTasks?.length ?? 0) > 0 ||
      (shell.runningSubagentCount ?? 0) > 0
    )
      return null;
    const run = yield* projections.getRun(threadId, shell.latestRunId);
    if (run?.status !== "failed") return null;
    const { runs, turnItems } = yield* projections.getThreadRecords(
      threadId,
      ["runs", "turnItems"],
      {
        runStatuses: ["preparing", "queued", "starting", "running", "waiting"],
        turnItemRunIds: [run.id],
        turnItemTypes: ["error"],
      },
    );
    // Messages held behind the failure move with it. Any other unfinished run is about to start.
    if (runs.some(({ status, queueHeld }) => status !== "queued" || queueHeld !== true))
      return null;
    const failedAt = DateTime.toEpochMillis(run.completedAt ?? run.requestedAt);
    if (
      (yield* Clock.currentTimeMillis) - failedAt < FAILOVER_GRACE_MS &&
      (yield* failoverOwns(threadId))
    )
      return null;
    return {
      threadId,
      threadCreatedAt,
      projectId: shell.projectId,
      revision,
      runId: run.id,
      failedAt,
      failure: latestRootProviderFailure(run, turnItems),
      failedInstanceId: run.providerInstanceId,
      previous: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
      chain: yield* readRecoveryChain(threadId, run.id),
    } satisfies FailedDispatcher;
  }, withSql);

  /** Records what the failed Dispatcher still owes. The caller holds the replacing transaction. */
  const carry = Effect.fn("DispatcherRecovery.carry")(
    function* (failed: FailedDispatcher, chain: RecoveryChain, replacement: Replacement) {
      const now = yield* Clock.currentTimeMillis;
      yield* recordRecovery({
        requests: yield* readUnansweredRequests(projections, failed.threadId, now),
        chain,
        replacementThreadId: replacement.threadId,
        slotRevision: replacement.slotRevision,
        selection: replacement.selection,
      });
    },
    withSql,
    Effect.mapError(storageError),
  );

  const guard = (failed: FailedDispatcher, selection: ModelSelection): GuardedReplacement => ({
    automaticPrecondition: Effect.fn("DispatcherRecovery.revalidate")(function* (created) {
      const current = yield* readFailedDispatcher();
      return (
        current?.runId === failed.runId &&
        current.revision === failed.revision &&
        current.projectId === created.projectId &&
        current.chain.attempt === failed.chain.attempt &&
        dispatcherDigest(created.modelSelection) === dispatcherDigest(selection) &&
        resolveProjectProviderInstanceEnabled(
          yield* settings.getSettings,
          created.projectId,
          selection.instanceId,
        )
      );
    }, Effect.mapError(storageError)),
    onCommit: (created, slotRevision) =>
      carry(failed, failed.chain, {
        threadId: created.id,
        slotRevision,
        selection,
      }),
  });

  /** For a replacement somebody asked for. Failure records never stand in its way. */
  const readFailedToCarry = readFailedDispatcher().pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not read the failed Dispatcher being replaced", { error }).pipe(
        Effect.as(null),
      ),
    ),
  );
  const carryRequested = (failed: FailedDispatcher, replacement: Replacement) =>
    carry(failed, { rootRunId: failed.runId, attempt: 0, failedInstanceIds: [] }, replacement).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not carry requests from the Dispatcher being replaced", { error }),
      ),
    );
  const requestedReplacement = Effect.sync((): GuardedReplacement => {
    let failed: FailedDispatcher | null = null;
    return {
      automaticPrecondition: () =>
        readFailedToCarry.pipe(
          Effect.map((found) => {
            failed = found;
            return true;
          }),
        ),
      onCommit: (created, slotRevision) =>
        failed === null
          ? Effect.void
          : carryRequested(failed, {
              threadId: created.id,
              slotRevision,
              selection: created.modelSelection,
            }),
    };
  });

  /** Replaces a failed Dispatcher once its wait is over and an enabled account can run it. */
  const recoverIfFailed = Effect.fn("DispatcherRecovery.recoverIfFailed")(function* () {
    const failed = yield* readFailedDispatcher().pipe(sql.withTransaction, readOnly);
    if (!failed) return;
    const now = yield* Clock.currentTimeMillis;
    const { chain, failedInstanceId, projectId, revision, runId } = failed;
    const dueAt = recoveryDueAt(chain.attempt, failed.failedAt);
    if (
      dueAt === null ||
      now < dueAt ||
      (lastCheck?.runId === runId && now - lastCheck.at < ACCOUNT_CHECK_INTERVAL_MS)
    )
      return;
    lastCheck = { runId, at: now };
    const project = yield* projects.get(projectId);
    if (Option.isNone(project) || !(yield* input.directoryAvailable(project.value.workspaceRoot)))
      return;
    const selection = yield* accounts.select({
      projectId,
      runtimeMode: failed.runtimeMode,
      previous: failed.previous,
      refused: isAccountFailure(failed.failure)
        ? [failedInstanceId, ...chain.failedInstanceIds]
        : [],
    });
    const details = {
      runId,
      attempt: chain.attempt,
      failureClass: failed.failure?.class ?? "unknown",
      failedInstanceId,
    };
    if (!selection)
      return yield* Effect.logWarning(
        "The failed Dispatcher is waiting for an account that can run it",
        details,
      );
    yield* input.replace(
      {
        clientRequestId: "dispatcher-recover-v1:" + dispatcherDigest({ runId, revision }),
        expectedRevision: revision,
        projectId,
        modelSelection: selection,
      },
      guard(failed, selection),
    );
    yield* Effect.logInfo("Replaced a failed Dispatcher", {
      ...details,
      instanceId: selection.instanceId,
      model: selection.model,
    });
  }, withSql);

  const acceptedMessage = (messageId: MessageId) =>
    sql`SELECT 1 FROM orchestration_v2_projection_messages WHERE message_id = ${messageId}`.pipe(
      Effect.map((rows) => rows.length > 0),
    );
  const rejected = (commandId: CommandId) =>
    sql`SELECT 1 FROM orchestration_command_receipts
      WHERE command_id = ${commandId} AND status = 'rejected'`.pipe(
      Effect.map((rows) => rows.length > 0),
    );

  /** Makes sure the old thread can no longer run this request itself. */
  const releaseSource = Effect.fn("DispatcherRecovery.releaseSource")(function* (
    { runId, threadId, createdAt }: PendingReplay,
    key: string,
  ) {
    const run = yield* projections.getRun(threadId, runId);
    if (run?.status === "queued" || run?.status === "cancelled") {
      // Repeating our own cancellation succeeds. A request its owner cancelled is refused here.
      const cancelled = yield* orchestrator
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(REPLAY_COMMAND_PREFIX + "cancel:" + key),
          threadId,
          runId,
        })
        .pipe(Effect.result);
      if (cancelled._tag === "Success") return "released";
      return (yield* projections.getRun(threadId, runId))?.status === "queued"
        ? "retry"
        : "skipped";
    }
    if (run?.status !== "failed") return "skipped";
    const thread = yield* projections.findThread(threadId);
    if (thread?.limitRecovery?.runId === runId && thread.limitRecovery.autoResume)
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(REPLAY_COMMAND_PREFIX + "resume-off:" + key),
        threadId,
        limitRecovery: null,
      });
    const newer = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND status <> 'queued' AND requested_at > ${createdAt} LIMIT 1
    `;
    return newer.length > 0 ? "skipped" : "released";
  });

  /** Returns false when the request is still undelivered and should be tried again. */
  const deliver = Effect.fn("DispatcherRecovery.deliver")(function* (replay: PendingReplay) {
    const { runId, threadId, replacementThreadId } = replay;
    const finish = (outcome: "delivered" | "skipped" | HeldReason) =>
      Effect.as(finishReplay(runId, outcome), true);
    const messageId = MessageId.make(replayMessageId(runId));
    // A restart can follow the accepted message but precede this row's update.
    if (yield* acceptedMessage(messageId)) return yield* finish("delivered");
    const { binding } = yield* readSlot();
    const replacement = yield* projections.findThread(replacementThreadId);
    const source = (yield* projections.getMessagesById(threadId, [replay.messageId])).get(
      replay.messageId,
    );
    if (
      !source ||
      binding?.threadId !== replacementThreadId ||
      !replacement ||
      replacement.archivedAt !== null ||
      replacement.deletedAt !== null
    )
      return yield* finish("delivery_failed");
    const key = dispatcherDigest({ runId });
    const commandId = CommandId.make(REPLAY_COMMAND_PREFIX + key);
    const release = yield* releaseSource(replay, key);
    if (release === "skipped") return yield* finish("skipped");
    if (release === "released") {
      const origin = yield* readIngressByMessage(source.id);
      if (origin)
        yield* recordIngress({ ...origin, commandId, messageId, threadId: replacementThreadId });
      const sent = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId: replacementThreadId,
          messageId,
          createdBy: source.createdBy,
          creationSource: source.creationSource,
          text: source.text,
          attachments: source.attachments,
          ...(source.context ? { context: source.context } : {}),
          dispatchMode: { type: "queue_after_active" },
        })
        .pipe(Effect.result);
      if (sent._tag === "Success" || (yield* acceptedMessage(messageId)))
        return yield* finish("delivered");
      yield* Effect.logWarning("Could not send a failed request to the new Dispatcher", {
        runId,
        error: sent.failure._tag,
      });
      if (yield* rejected(commandId)) return yield* finish("delivery_failed");
    }
    return (yield* Clock.currentTimeMillis) - Date.parse(replay.createdAt) >= REPLAY_GIVE_UP_MS
      ? yield* finish("delivery_failed")
      : false;
  });

  /** Sends each carried request once. Repeating this after a restart sends nothing twice. */
  const deliverPending = Effect.fn("DispatcherRecovery.deliverPending")(function* () {
    // Requests keep their order, so an unfinished one holds the rest until the next check.
    for (const replay of yield* readPendingReplays().pipe(readOnly))
      if (!(yield* deliver(replay))) return;
  }, withSql);

  return {
    recoverIfFailed,
    deliverPending,
    requestedReplacement,
    readFailedToCarry,
    carryRequested,
  };
}
