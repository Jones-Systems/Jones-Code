import {
  CommandId,
  MessageId,
  type NodeId,
  OrchestratorMcpFailure,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  ThreadId,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { resolveRuntimeMode } from "../../mcp/delegatedTaskModes.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { LinkedRequestSentAtOverride } from "../peerTransport/LinkedRequestContext.ts";
import * as IntentStore from "./IntentStore.ts";
import * as ObservationSupport from "./ObservationSupport.ts";
import { backoffSchedule, makeKeyedLock, terminalRetentionCutoff } from "./shared.ts";
import { ObserveTool } from "../remoteAdmissionIntegration/protocolTools.ts";
import { CancelRemoteAdmissionTool } from "../remoteAdmissionIntegration/tools.ts";

// The synchronous submit attempt is excluded. Held approval polls never spend
// this per-activation budget, and successful holds do not reset spent failures.
const recoveryFailureBudget = 8;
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
) {
  const store = yield* IntentStore.make;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const scope = yield* Scope.Scope;
  const recovering = new Set<CommandId>();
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
        message: "The original remote delegation reservation was refused.",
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
          message: "The original remote delegation reservation was refused.",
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
  const observeCancelledLaunch = Effect.fn("RemoteDelegationLifecycle.observeCancelledLaunch")(
    function* (intent: IntentStore.Intent) {
      const { envelope } = intent;
      const { clientRequestId, projectId, modelSelection } = envelope.launch;
      if (clientRequestId === undefined || projectId === undefined || modelSelection === undefined)
        return yield* unavailable();
      const caller = scopeOf(intent);
      const observation = yield* forwarding.call(caller, ObserveTool, envelope.environmentId, {
        clientRequestId,
      });
      if (
        observation.result?.outcome === "refused" ||
        observation.result?.outcome === "not_created"
      ) {
        if (
          observation.admission !== null &&
          (intent.admission?.firstExactHold !== true ||
            intent.admission.id !== observation.admission.id ||
            intent.admission.bindingDigest !== observation.admission.bindingDigest)
        )
          return yield* unavailable();
        return null;
      }
      const result = observation.result;
      if (
        result?.outcome !== "created" ||
        result.threadId === null ||
        result.stages.initialMessage !== "accepted"
      )
        return yield* unavailable();
      const threadId = ThreadId.make(result.threadId);
      // Linked launch uses its creation command ID for the first message. A
      // later run on the same thread is not evidence of the original launch.
      const transcript = yield* forwarding.readThread(caller, envelope.environmentId, {
        threadId,
        afterPosition: -1,
        limit: 12,
      });
      const initial = transcript.items.find(
        (item) =>
          item.sourceThreadId === threadId &&
          item.type === "user_message" &&
          item.messageId === MessageId.make(threadId),
      );
      if (
        transcript.thread.threadId !== threadId ||
        transcript.thread.projectId !== projectId ||
        initial?.runId == null
      )
        return yield* unavailable();
      return { threadId, projectId, modelSelection, runId: initial.runId, status: null };
    },
  );
  const attempt = (id: CommandId): Effect.Effect<void, OrchestratorMcpFailure> =>
    locked(
      id,
      Effect.gen(function* () {
        const saved = yield* store.get(id);
        if (saved === undefined || saved.status !== "pending") return;
        const intent = yield* reserve(saved);
        const task = yield* taskFor(intent);
        if (task === undefined) return yield* unavailable();
        const admission = intent.admission;
        if (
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
        return yield* Effect.gen(function* () {
          const { envelope } = intent;
          const link = yield* links.get(envelope.environmentId).pipe(Effect.mapError(unavailable));
          if (Option.isNone(link) || DateTime.formatIso(link.value.linkedAt) !== envelope.linkedAt)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "The original remote delegation link is unavailable or was replaced; execution remains unresolved.",
            });
          const caller = scopeOf(intent);
          if (task.result !== null && intent.admission != null && intent.launched === null) {
            const withdrawn = yield* forwarding.call(
              caller,
              CancelRemoteAdmissionTool,
              envelope.environmentId,
              {
                id: intent.admission.id,
                bindingDigest: intent.admission.bindingDigest,
              },
            );
            yield* store.admission(id, {
              id: withdrawn.id,
              bindingDigest: withdrawn.bindingDigest,
              status: withdrawn.status,
              ...(intent.admission.firstExactHold === true ? { firstExactHold: true } : {}),
            });
            if (
              intent.admission.firstExactHold === true &&
              (withdrawn.status === "cancelled" || withdrawn.status === "denied")
            ) {
              yield* store.finish(id, "stopped");
              return;
            }
          }
          let launched = intent.launched;
          // A successful launch response with no attributed run may already have effects.
          // Retain its child/response identity and park reconciliation without another mutation.
          if (launched !== null && launched.runId === null && task.result === null)
            return yield* park(id);
          if ((launched === null || launched.runId === null) && task.result !== null) {
            launched = yield* observeCancelledLaunch(intent);
            if (launched === null) {
              if (intent.launched !== null) return yield* unavailable();
              return yield* store.finish(id, "stopped");
            }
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
              !(yield* ObservationSupport.supported(forwarding, caller, envelope.environmentId))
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
              if (heldAdmission(error)) {
                const progress = `Awaiting owner approval in ${envelope.label}.`;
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
          const remoteChild: OrchestrationV2RemoteTaskChild = {
            environmentId: envelope.environmentId,
            threadId: launched.threadId,
            label: envelope.label,
            // The title it launched with there, so the task keeps naming that thread.
            title: envelope.launch.title,
            ...(launched.runId === null ? {} : { runId: launched.runId }),
          };
          if (launched.runId === null && task.result === null) return;
          yield* threads
            .dispatch({
              type: "delegated_task.remote.bind",
              commandId: CommandId.make(`${id}:bind`),
              parentThreadId: envelope.request.parentThreadId,
              taskId: task.id,
              remoteChild,
            })
            .pipe(Effect.mapError(unavailable));
          yield* store.recorded(id, task.id);
          yield* onBound(envelope.request.parentThreadId, task.id);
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
  const activate = (id: CommandId, synchronous = false) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (recovering.has(id)) return Effect.void;
        recovering.add(id);
        // Guard ownership passes to the fork atomically; network work stays interruptible.
        const recovery = restore(
          Effect.suspend(() => {
            let failures = 0;
            return attempt(id).pipe(
              Effect.retry({
                schedule: backoffSchedule,
                while: (error) => heldAdmission(error) || ++failures < recoveryFailureBudget,
              }),
              Effect.catchTags({ OrchestratorMcpFailure: () => park(id) }),
              Effect.catchTags({
                OrchestratorMcpFailure: () =>
                  Effect.logWarning("Unable to record remote delegation reconciliation hold."),
              }),
            );
          }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              recovering.delete(id);
            }),
          ),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
        if (!synchronous) return recovery;
        let background = false;
        return restore(attempt(id)).pipe(
          Effect.catchTags({
            OrchestratorMcpFailure: () => {
              background = true;
              return recovery;
            },
          }),
          Effect.ensuring(
            Effect.sync(() => {
              if (!background) recovering.delete(id);
            }),
          ),
        );
      }),
    );
  const submit = Effect.fn("RemoteDelegationLifecycle.submit")(function* (
    commandId: CommandId,
    request: unknown,
    envelope: IntentStore.IntentEnvelope,
  ) {
    const intent = yield* store.prepare(commandId, request, envelope);
    const reserved = yield* locked(commandId, reserve(intent));
    yield* activate(commandId, true);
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
    if (intent?.status === "pending") yield* activate(intent.commandId);
    return { taskId: task.id, status: "cancel_requested" as const };
  });
  return {
    submit,
    replay,
    cancelPending,
    taskEnded: Effect.fn("RemoteDelegationLifecycle.taskEnded")(function* (taskId: NodeId) {
      const intent = yield* store.byTask(taskId);
      if (intent?.status === "pending") yield* activate(intent.commandId);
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
