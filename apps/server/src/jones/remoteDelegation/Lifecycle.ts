import { makeOriginLookup } from "./OriginLookup.ts";
import {
  CommandId,
  MessageId,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as SqlClient from "effect/sql/SqlClient";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { resolveRuntimeMode } from "../../mcp/delegatedTaskModes.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { LinkedRequestSentAtOverride } from "../peerTransport/LinkedRequestContext.ts";
import * as IntentStore from "./IntentStore.ts";
import * as ObservationSupport from "./ObservationSupport.ts";
import { backoffDelayMillis, makeKeyedLock, terminalRetentionCutoff } from "./shared.ts";
import {
  CancelDelegatedLaunchTool,
  DELEGATED_LAUNCH_CANCELLATION_VERSION,
} from "./LaunchCancellation.ts";
import { CancelRemoteAdmissionTool } from "../remoteAdmissionIntegration/tools.ts";

// The synchronous submit attempt is excluded. Held approval polls never spend
// this per-activation budget, and successful holds do not reset spent failures.
// Once it is spent the task is parked and attempts go on at the capped retry delay.
const recoveryFailureBudget = 8;
export const admissionProgress = (label: string) => `Awaiting owner approval in ${label}.`;
const heldAdmission = (error: OrchestratorMcpFailure) =>
  error.code === "remote_admission_pending" && error.remoteAdmission?.status === "held";
const terminalAdmission = (admission: IntentStore.Intent["admission"] | undefined) =>
  admission?.status === "denied" || admission?.status === "cancelled";
const matchesFirstHold = (
  intent: IntentStore.Intent,
  admission: NonNullable<OrchestratorMcpFailure["remoteAdmission"]>,
) =>
  intent.admission?.firstExactHold === true &&
  intent.admission.id === admission.id &&
  intent.admission.bindingDigest === admission.bindingDigest;
const permanentRefusal = (error: OrchestratorMcpFailure) =>
  error.code === "invalid_request" ||
  error.code === "request_conflict" ||
  error.code === "remote_admission_denied" ||
  error.code === "launch_fenced" ||
  error.code === "thread_credential_required" ||
  error.code === "target_required" ||
  error.code === "parent_not_active" ||
  error.code === "runtime_mode_escalation_denied" ||
  error.code === "interaction_mode_escalation_denied" ||
  error.code === "capability_denied" ||
  error.code === "provider_unavailable" ||
  error.code === "model_unavailable";
const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Remote delegation is durably pending reconciliation.",
  });
const scopeOf = (intent: IntentStore.Intent): McpThreadInvocationScope => ({
  ...intent.envelope.scope,
  capabilities: new Set(["orchestration"]),
  client: undefined,
  issuedAt: 0,
});

export const make = Effect.fn("RemoteDelegationLifecycle.make")(function* (
  onBound: (parentThreadId: ThreadId, taskId: NodeId) => Effect.Effect<void>,
  readProjection: ProjectionStoreV2["Service"]["getThreadRecords"],
) {
  const store = yield* IntentStore.make;
  const sql = yield* SqlClient.SqlClient;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { lookup, addFailureEvidence, lookupReceiver } = makeOriginLookup(
    store,
    threads.getCommandReceipt,
    readProjection,
    forwarding,
  );
  const scope = yield* Scope.Scope;
  const recovering = new Map<
    CommandId,
    { readonly signal: Queue.Queue<void>; budgetSpent: boolean }
  >();
  // A command's lock is dropped once nobody holds or awaits it.
  const { locked } = makeKeyedLock<CommandId>();
  const taskFor = (intent: IntentStore.Intent) =>
    threads
      .getThreadRecords(
        intent.envelope.request.parentThreadId,
        ["subagents"],
        intent.taskId === null ? {} : { subagentIds: [intent.taskId] },
      )
      .pipe(
        Effect.map(({ subagents }) => subagents.find((task) => task.id === intent.taskId)),
        Effect.mapError(unavailable),
      );
  const reserve = Effect.fn("RemoteDelegationLifecycle.reserve")(function* (
    intent: IntentStore.Intent,
  ) {
    if (intent.taskId !== null) return intent;
    if (intent.status === "denied")
      return yield* new OrchestratorMcpFailure({
        code: "parent_not_active",
        message:
          "The original remote delegation reservation was refused. Use a new clientRequestId for new work.",
      });
    const dispatched = yield* threads.dispatch(intent.envelope.request).pipe(Effect.result);
    if (dispatched._tag === "Failure") {
      const receipt = yield* threads
        .getCommandReceipt(intent.commandId)
        .pipe(Effect.mapError(unavailable));
      if (
        Option.isSome(receipt) &&
        receipt.value.status === "rejected" &&
        receipt.value.threadId === intent.envelope.request.parentThreadId &&
        receipt.value.commandType === intent.envelope.request.type
      ) {
        yield* store.finish(intent.commandId, "denied");
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message:
            "The original remote delegation reservation was refused. Use a new clientRequestId for new work.",
        });
      }
      return yield* unavailable();
    }
    const recorded = dispatched.success;
    const event = recorded.storedEvents.find((stored) => stored.event.type === "subagent.updated");
    let taskId = event?.event.type === "subagent.updated" ? event.event.payload.id : undefined;
    if (taskId === undefined && recorded.replayed) {
      const derived = derive.delegatedTaskNode({ commandId: intent.commandId });
      const retained = yield* taskFor({ ...intent, taskId: derived });
      if (
        retained?.driver === "remote" &&
        retained.origin === "app_owned" &&
        retained.runId === intent.envelope.request.parentRunId
      )
        taskId = derived;
    }
    if (taskId === undefined) return yield* unavailable();
    yield* store.reserved(intent.commandId, taskId);
    return { ...intent, taskId };
  });
  const finishDenied = Effect.fn("RemoteDelegationLifecycle.finishDenied")(function* (
    intent: IntentStore.Intent,
    error: OrchestratorMcpFailure,
  ) {
    if (intent.taskId === null) return yield* unavailable();
    const task = yield* taskFor(intent);
    if (task === undefined) return yield* unavailable();
    if (task.result !== null) return yield* store.finish(intent.commandId, "stopped");
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`${intent.commandId}:denied`),
        parentThreadId: intent.envelope.request.parentThreadId,
        taskId: intent.taskId,
        status: error.remoteAdmission?.status === "cancelled" ? "cancelled" : "failed",
        result:
          error.remoteAdmission?.status === "cancelled"
            ? "Remote admission withdrawn."
            : error.code === "remote_admission_denied"
              ? "Remote admission denied."
              : error.message,
      })
      .pipe(Effect.mapError(unavailable));
    yield* store.finish(intent.commandId, "denied");
  });
  const park = Effect.fn("RemoteDelegationLifecycle.park")(function* (id: CommandId) {
    const intent = yield* store.get(id);
    if (intent === undefined || intent.status !== "pending" || intent.taskId === null) return;
    if ((yield* taskFor(intent))?.result !== null) return;
    const progress = `Remote launch reconciliation in ${intent.envelope.label} is on hold; execution may already exist. Review observation support, the original request and connection, then retry reconciliation; do not launch a replacement.`;
    yield* threads
      .dispatch({
        type: "delegated_task.remote.hold",
        commandId: CommandId.make(`${id}:reconciliation-hold`),
        parentThreadId: intent.envelope.request.parentThreadId,
        taskId: intent.taskId,
        progress,
      })
      .pipe(Effect.mapError(unavailable));
    // The status line already says why the task waits. A notice would only reopen a settled parent.
    const { thread } = yield* threads
      .getThreadRecords(intent.envelope.request.parentThreadId, [])
      .pipe(Effect.mapError(unavailable));
    if (thread.settledAt !== null) return;
    // Both receipts are stable across activations, including after restart.
    // Cancellation still owes remote withdrawal/stop; it must not erase intent.
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${id}:reconciliation-notice`),
        threadId: intent.envelope.request.parentThreadId,
        messageId: MessageId.make(`${id}:reconciliation-notice`),
        text: `Remote task ${intent.taskId}: ${progress} Its original intent and any owner admission remain pending.`,
        attachments: [],
        createdBy: "system",
        creationSource: "mcp",
        dispatchMode: { type: "queue_after_active" },
      })
      .pipe(Effect.mapError(unavailable));
  });
  const reconcileCancelledLaunch = Effect.fn("RemoteDelegationLifecycle.reconcileCancelledLaunch")(
    function* (intent: IntentStore.Intent, expectedGeneration: string) {
      const { envelope } = intent;
      const { clientRequestId, projectId, modelSelection } = envelope.launch;
      if (clientRequestId === undefined || projectId === undefined || modelSelection === undefined)
        return yield* unavailable();
      const caller = scopeOf(intent);
      const options = { expectedGeneration, existingTask: true } as const;
      const { features } = yield* forwarding.call(
        caller,
        ObservationSupport.capabilities,
        envelope.environmentId,
        {},
        options,
      );
      if (features.delegatedLaunchCancellationVersion !== DELEGATED_LAUNCH_CANCELLATION_VERSION) {
        // Old receivers can still withdraw an exact held request; they cannot fence a late submission.
        if (intent.admission !== null && !terminalAdmission(intent.admission))
          yield* forwarding.call(
            caller,
            CancelRemoteAdmissionTool,
            envelope.environmentId,
            {
              id: intent.admission.id,
              bindingDigest: intent.admission.bindingDigest,
            },
            options,
          );
        return yield* unavailable();
      }
      const result = yield* forwarding.call(
        caller,
        CancelDelegatedLaunchTool,
        envelope.environmentId,
        { clientRequestId, projectId },
        options,
      );
      if (result.projectId !== projectId || result.state === "unknown") return yield* unavailable();
      if (result.state === "closed") return null;
      return {
        threadId: result.threadId,
        projectId,
        modelSelection,
        runId: result.runId,
        status: null,
      };
    },
  );
  const bindLaunched = Effect.fn("RemoteDelegationLifecycle.bindLaunched")(function* (
    intent: IntentStore.Intent,
    task: OrchestrationV2Subagent,
    launched: IntentStore.LaunchResult,
    runId: RunId,
  ) {
    const { commandId, envelope } = intent;
    const remoteChild: OrchestrationV2RemoteTaskChild = {
      environmentId: envelope.environmentId,
      threadId: launched.threadId,
      label: envelope.label,
      title: envelope.launch.title,
      runId,
    };
    yield* threads
      .dispatch({
        type: "delegated_task.remote.bind",
        commandId: CommandId.make(`${commandId}:bind`),
        parentThreadId: envelope.request.parentThreadId,
        taskId: task.id,
        remoteChild,
      })
      .pipe(Effect.mapError(unavailable));
    yield* store.recorded(commandId, task.id);
    yield* onBound(envelope.request.parentThreadId, task.id);
  });
  const attempt = (id: CommandId): Effect.Effect<void, OrchestratorMcpFailure> =>
    locked(
      id,
      Effect.gen(function* () {
        const saved = yield* store.get(id);
        if (saved === undefined || saved.status !== "pending") return;
        const intent = yield* reserve(saved);
        let task = yield* taskFor(intent);
        if (task === undefined) return yield* unavailable();
        const admission = intent.admission;
        if (
          task.result === null &&
          intent.launched === null &&
          admission?.firstExactHold === true &&
          terminalAdmission(admission)
        )
          return yield* finishDenied(
            intent,
            new OrchestratorMcpFailure({
              code: "remote_admission_denied",
              message: "The original held admission ended.",
              remoteAdmission: admission,
            }),
          );
        if (task.result !== null && !intent.launchStarted) {
          yield* store.finish(id, "stopped");
          return;
        }
        // Binding a confirmed launch is local and must survive link rotation.
        if (intent.launched?.runId != null)
          return yield* bindLaunched(intent, task, intent.launched, intent.launched.runId);
        if (intent.launched !== null && task.result === null) {
          const savedLaunch = intent.launched;
          const observed = yield* lookupReceiver(intent).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          task = yield* taskFor(intent);
          if (task === undefined) return yield* unavailable();
          if (
            observed?.state === "created" &&
            observed.projectId === savedLaunch.projectId &&
            observed.threadId === savedLaunch.threadId &&
            observed.runId !== null
          ) {
            const launched = { ...savedLaunch, runId: observed.runId };
            const recorded = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  // Serialize the recovered confirmation with link replacement on the writer.
                  const generation = yield* links.currentGeneration(intent.envelope.environmentId);
                  if (
                    Option.isNone(generation) ||
                    generation.value !== intent.envelope.linkGeneration
                  )
                    return false;
                  yield* store.launched(id, launched);
                  return true;
                }),
              )
              .pipe(Effect.mapError(unavailable));
            if (!recorded) return yield* park(id);
            return yield* bindLaunched(intent, task, launched, observed.runId);
          }
          if (task.result === null) return yield* park(id);
        }
        return yield* Effect.gen(function* () {
          const { envelope } = intent;
          const generation = yield* links
            .currentGeneration(envelope.environmentId)
            .pipe(Effect.map(Option.getOrUndefined), Effect.mapError(unavailable));
          const link = yield* links.get(envelope.environmentId).pipe(Effect.mapError(unavailable));
          if (Option.isNone(link) || DateTime.formatIso(link.value.linkedAt) !== envelope.linkedAt)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "The original remote delegation link is unavailable or was replaced; execution remains unresolved.",
            });
          if (
            generation === undefined ||
            (envelope.linkGeneration !== undefined
              ? envelope.linkGeneration !== generation
              : intent.launchStarted)
          )
            return yield* unavailable();
          // Older reservations can capture a generation before their first claim. A
          // possibly submitted legacy intent cannot substitute a different binding.
          if (envelope.linkGeneration === undefined)
            yield* store.captureUnsubmittedLink(intent.commandId, generation);
          const caller = scopeOf(intent);
          let launched = intent.launched;
          if ((launched === null || launched.runId === null) && task.result !== null) {
            launched = yield* reconcileCancelledLaunch(intent, generation);
            if (launched === null) return yield* store.finish(id, "stopped");
            if (intent.launched !== null && intent.launched.threadId !== launched.threadId)
              return yield* unavailable();
            yield* store.launched(id, launched);
          }
          if (launched === null) {
            if (
              !intent.launchStarted &&
              link.value.access !== "read-only" &&
              envelope.launch.runtimeMode !== undefined
            ) {
              yield* resolveRuntimeMode(link.value.access, envelope.launch.runtimeMode);
            }
            if (
              !(yield* ObservationSupport.supported(
                forwarding,
                caller,
                envelope.environmentId,
                generation,
              ))
            ) {
              return yield* ObservationSupport.unsupported();
            }
            const claim = yield* store.claimLaunch(intent, taskFor(intent));
            if (claim === "task_ended") return yield* unavailable();
            if (claim === "parent_stopped") {
              yield* threads
                .dispatch({
                  type: "delegated_task.remote.complete",
                  commandId: CommandId.make(`${id}:before-launch-stop`),
                  parentThreadId: envelope.request.parentThreadId,
                  taskId: task.id,
                  status: "interrupted",
                  result: "Stopped with its parent.",
                })
                .pipe(Effect.mapError(unavailable));
              if (!intent.launchStarted) yield* store.finish(id, "stopped");
              else return yield* unavailable();
              return;
            }
            const outcome = yield* forwarding
              .call(
                caller,
                ProjectToolkit.tools.t3_thread_launch,
                envelope.environmentId,
                envelope.launch,
                { expectedGeneration: generation },
              )
              .pipe(
                Effect.provideService(LinkedRequestSentAtOverride, intent.createdAt),
                Effect.result,
              );
            if (outcome._tag === "Failure") {
              const error = outcome.failure;
              if (error.remoteAdmission !== undefined) {
                const firstExactHold =
                  (!intent.launchStarted && heldAdmission(error)) ||
                  matchesFirstHold(intent, error.remoteAdmission);
                yield* store.admission(id, {
                  ...error.remoteAdmission,
                  ...(firstExactHold ? { firstExactHold: true } : {}),
                });
              }
              if (heldAdmission(error) && (yield* taskFor(intent))?.result === null) {
                const progress = admissionProgress(envelope.label);
                yield* threads
                  .dispatch({
                    type: "delegated_task.remote.hold",
                    commandId: CommandId.make(`${id}:hold`),
                    parentThreadId: envelope.request.parentThreadId,
                    taskId: task.id,
                    progress,
                  })
                  .pipe(Effect.mapError(unavailable));
                const current = yield* taskFor(intent);
                if (current?.result === null && envelope.request.completionWake !== "settled_only")
                  yield* threads
                    .dispatch({
                      type: "message.dispatch",
                      commandId: CommandId.make(`${id}:hold-notice`),
                      threadId: envelope.request.parentThreadId,
                      messageId: MessageId.make(`${id}:hold-notice`),
                      text: `Remote task ${task.id}: ${progress} Ask the owner to review it in that environment. This task remains pending; do not launch a replacement.`,
                      attachments: [],
                      createdBy: "system",
                      creationSource: "mcp",
                      dispatchMode: { type: "queue_after_active" },
                    })
                    .pipe(Effect.mapError(unavailable));
              }
              return yield* error;
            }
            launched = outcome.success;
            yield* store.launched(id, launched);
          }
          if (launched.runId === null) {
            if ((yield* taskFor(intent))?.result !== null) return yield* unavailable();
            return yield* park(id);
          }
          yield* bindLaunched(intent, task, launched, launched.runId);
        }).pipe(
          Effect.catchTags({
            OrchestratorMcpFailure: (error): Effect.Effect<void, OrchestratorMcpFailure> => {
              if (!permanentRefusal(error)) return Effect.fail(error);
              // A refusal on a later attempt cannot disprove an earlier launch.
              // Never clear launchStarted to turn uncertainty into a rejection.
              const exactHeldRefusal =
                error.code === "remote_admission_denied" &&
                error.remoteAdmission !== undefined &&
                terminalAdmission(error.remoteAdmission) &&
                matchesFirstHold(intent, error.remoteAdmission);
              return (
                intent.launchStarted && !exactHeldRefusal ? park(id) : finishDenied(intent, error)
              ).pipe(
                Effect.catchTags({
                  OrchestratorMcpFailure: () =>
                    Effect.logWarning(
                      "Unable to record remote delegation refusal; intent remains pending.",
                    ),
                }),
              );
            },
          }),
        );
      }),
    );
  /**
   * The peer accepted the launch but its run is still unknown, so its exact receipt can come later.
   * A missing or replaced link can never return that receipt.
   */
  const awaitsReceipt = Effect.fn("RemoteDelegationLifecycle.awaitsReceipt")(
    function* (id: CommandId) {
      const intent = yield* store.get(id);
      if (
        intent?.status !== "pending" ||
        intent.launched === null ||
        intent.launched.runId !== null
      )
        return false;
      const generation = yield* links.currentGeneration(intent.envelope.environmentId);
      return Option.isSome(generation) && generation.value === intent.envelope.linkGeneration;
    },
    Effect.orElseSucceed(() => false),
  );
  const activate = (id: CommandId, synchronous = false, wake = false) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const signal = yield* Queue.sliding<void>(1);
        const own = { signal, budgetSpent: false };
        const acquired = yield* Effect.sync(() => {
          const current = recovering.get(id);
          if (current !== undefined) {
            // Any activation reopens a spent budget. Only cancellation hurries one still running.
            if (wake || current.budgetSpent) Queue.offerUnsafe(current.signal, undefined);
            return false;
          }
          recovering.set(id, own);
          return true;
        });
        if (!acquired) return;
        const release = () => {
          if (recovering.get(id) === own) recovering.delete(id);
        };
        const releaseUnlessWoken = Effect.sync(() => {
          if (Queue.sizeUnsafe(signal) > 0) return false;
          release();
          return true;
        });
        // The single owner can wake early on cancellation without starting a second call.
        const recovery = restore(
          Effect.gen(function* () {
            let failures = 0;
            let retries = 0;
            let parked = false;
            while (true) {
              yield* Queue.poll(signal);
              const result = yield* attempt(id).pipe(Effect.result);
              const exhausted =
                result._tag === "Failure" &&
                !heldAdmission(result.failure) &&
                ++failures >= recoveryFailureBudget;
              if (exhausted && !parked)
                parked = yield* park(id).pipe(
                  Effect.as(true),
                  Effect.catchTags({
                    OrchestratorMcpFailure: () =>
                      Effect.logWarning(
                        "Unable to record remote delegation reconciliation hold.",
                      ).pipe(Effect.as(false)),
                  }),
                );
              const waiting = result._tag === "Success" && (yield* awaitsReceipt(id));
              if (result._tag === "Success" && !waiting) {
                if (yield* releaseUnlessWoken) return;
                failures = 0;
                retries = 0;
                own.budgetSpent = false;
                continue;
              }
              own.budgetSpent = waiting || failures >= recoveryFailureBudget;
              const delay = backoffDelayMillis(++retries, yield* Random.nextBetween(0.8, 1.2));
              const woken = yield* Queue.take(signal).pipe(Effect.timeoutOption(delay));
              if (own.budgetSpent && Option.isSome(woken)) {
                failures = 0;
                retries = 0;
                own.budgetSpent = false;
              }
            }
          }),
        ).pipe(Effect.ensuring(Effect.sync(release)), Effect.forkIn(scope), Effect.asVoid);
        if (!synchronous) return yield* recovery;
        let background = false;
        yield* restore(attempt(id).pipe(Effect.andThen(awaitsReceipt(id)))).pipe(
          Effect.flatMap((waiting) => {
            background = waiting;
            return waiting ? recovery : Effect.void;
          }),
          Effect.catchTags({
            OrchestratorMcpFailure: () => {
              background = true;
              return recovery;
            },
          }),
          Effect.ensuring(
            Effect.gen(function* () {
              if (!background && !(yield* releaseUnlessWoken)) yield* recovery;
            }),
          ),
        );
      }),
    );
  const submit = Effect.fn("RemoteDelegationLifecycle.submit")(function* (
    commandId: CommandId,
    request: unknown,
    envelope: IntentStore.IntentEnvelope,
    callerLaunchKey?: string,
  ) {
    // The thread's key can resolve to an intent saved under an earlier credential's id.
    const intent = yield* store.prepare(commandId, request, envelope, callerLaunchKey);
    const reserved = yield* locked(intent.commandId, reserve(intent));
    yield* activate(intent.commandId, true);
    return { taskId: reserved.taskId! };
  });
  const replay = Effect.fn("RemoteDelegationLifecycle.replay")(function* (
    commandId: CommandId,
    request: unknown,
  ) {
    const intent = yield* store.find(commandId, request);
    if (intent === undefined) return undefined;
    const reserved = yield* locked(commandId, reserve(intent));
    if (intent.status === "pending") yield* activate(commandId);
    else if (intent.status === "recorded")
      yield* onBound(intent.envelope.request.parentThreadId, reserved.taskId!);
    return { taskId: reserved.taskId! };
  });
  const cancelPending = Effect.fn("RemoteDelegationLifecycle.cancelPending")(function* (
    task: OrchestrationV2Subagent,
    commandId: CommandId,
    reason?: string,
  ) {
    // The reservation can be visible before its intent gains the task index.
    // The local cancellation still fences the launch when reservation resumes.
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId,
        parentThreadId: task.threadId,
        taskId: task.id,
        status: "cancelled",
        result:
          reason === undefined
            ? "Cancelled. Remote launch reconciliation remains pending."
            : `Cancelled: ${reason}. Remote launch reconciliation remains pending.`,
      })
      .pipe(Effect.mapError(unavailable));
    const intent = yield* store.byTask(task.id);
    if (intent?.status === "pending") yield* activate(intent.commandId, false, true);
    return { taskId: task.id, status: "cancel_requested" as const };
  });
  return {
    lookup,
    addFailureEvidence,
    byTask: store.byTask,
    byCallerKey: store.findByCallerKey,
    submit,
    replay,
    cancelPending,
    taskEnded: Effect.fn("RemoteDelegationLifecycle.taskEnded")(function* (taskId: NodeId) {
      const intent = yield* store.byTask(taskId);
      if (intent?.status === "pending") yield* activate(intent.commandId, false, true);
    }),
    // Startup first drops long-finished intents, then resumes only the pending ones.
    // A failed prune never blocks recovery.
    start: terminalRetentionCutoff.pipe(
      Effect.flatMap(store.pruneFinished),
      Effect.catchTags({
        OrchestratorMcpFailure: () =>
          Effect.logWarning("Unable to prune finished remote delegation intents."),
      }),
      Effect.andThen(store.pending),
      Effect.flatMap((pending) =>
        Effect.forEach(pending, (intent) => activate(intent.commandId), { discard: true }),
      ),
    ),
  };
});
