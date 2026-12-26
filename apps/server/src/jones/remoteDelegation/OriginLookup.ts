import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskLookupInput,
  type OrchestratorMcpDelegateTaskLookupResult,
} from "@t3tools/contracts/orchestratorMcp";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import type { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import type { PeerForwarding } from "../../peer/PeerForwarding.ts";
import { forwardedRequestId } from "../mcp/callerKeyNamespace.ts";
import { delegateLaunchKey, type Intent, type make as makeIntentStore } from "./IntentStore.ts";
import { DELEGATED_LAUNCH_LOOKUP_VERSION, LookupDelegatedLaunchTool } from "./LaunchLookup.ts";
import { capabilities } from "./ObservationSupport.ts";

const unknown: OrchestratorMcpDelegateTaskLookupResult = {
  outcome: "unknown",
  localTask: null,
  receiverThreadId: null,
  receiverRunId: null,
  stopDuty: "unknown",
};

function terminalStatus(task: OrchestrationV2Subagent) {
  if (task.result === null) return null;
  switch (task.status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return task.status;
    default:
      return null;
  }
}

type Store = Effect.Success<typeof makeIntentStore>;

export const makeOriginLookup = (
  store: Pick<Store, "lookupSnapshot">,
  readReceipt: ThreadManagementService["Service"]["getCommandReceipt"],
  readProjection: ProjectionStoreV2["Service"]["getThreadRecords"],
  forwarding: Pick<PeerForwarding["Service"], "call">,
) => {
  const local = Effect.fn("RemoteDelegation.lookupLocal")(function* (
    scope: McpThreadInvocationScope,
    input: OrchestratorMcpDelegateTaskLookupInput,
  ) {
    const parent = scope.thread.threadId;
    const launchKey = delegateLaunchKey(parent, input.clientRequestId);
    return yield* store.lookupSnapshot(parent, launchKey, (intents) =>
      Effect.gen(function* () {
        if (intents.length === 0) return "never saved" as const;
        // Even a match on another target makes this reused parent key ambiguous.
        const [intent] = intents;
        if (intents.length !== 1 || intent === undefined) return undefined;
        const { envelope } = intent;
        const request = envelope.request;
        if (
          envelope.environmentId !== input.environmentId ||
          envelope.scope.environmentId !== scope.environmentId ||
          envelope.scope.thread.threadId !== parent ||
          envelope.launch.delegatedFrom?.environmentId !== scope.environmentId ||
          envelope.launch.delegatedFrom?.threadId !== parent ||
          request.commandId !== intent.commandId ||
          request.driver !== "remote"
        )
          return undefined;
        const derived = derive.delegatedTaskNode({ commandId: intent.commandId });
        if (intent.taskId !== null && intent.taskId !== derived) return undefined;
        const receipt = yield* readReceipt(intent.commandId);
        if (
          Option.isSome(receipt) &&
          (receipt.value.threadId !== parent || receipt.value.commandType !== request.type)
        )
          return undefined;
        const records = yield* readProjection(parent, ["subagents"], {
          subagentIds: [derived],
        });
        const task = records.subagents.find((candidate) => candidate.id === derived);
        const rejected = Option.isSome(receipt) && receipt.value.status === "rejected";
        if (
          task !== undefined &&
          (task.threadId !== parent ||
            task.runId !== request.parentRunId ||
            task.parentNodeId !== request.parentNodeId ||
            task.driver !== request.driver ||
            task.origin !== "app_owned" ||
            task.childThreadId !== null ||
            rejected ||
            (task.remoteChild !== undefined &&
              task.remoteChild.environmentId !== input.environmentId))
        )
          return undefined;
        return { intent, task, rejected };
      }),
    );
  });
  const receiver = Effect.fn("RemoteDelegation.lookupReceiver")(function* (intent: Intent) {
    const { envelope } = intent;
    const { linkGeneration, environmentId } = envelope;
    const { projectId, clientRequestId } = envelope.launch;
    if (linkGeneration === undefined || projectId === undefined || clientRequestId === undefined)
      return undefined;
    const scope: McpThreadInvocationScope = {
      ...envelope.scope,
      capabilities: new Set(["orchestration"]),
      client: undefined,
      issuedAt: 0,
    };
    const options = {
      existingTask: true,
      expectedGeneration: linkGeneration,
      recordLinkMetadata: false,
    } as const;
    const { features } = yield* forwarding.call(scope, capabilities, environmentId, {}, options);
    if (features.delegatedLaunchLookupVersion !== DELEGATED_LAUNCH_LOOKUP_VERSION) return undefined;
    const observed = yield* forwarding.call(
      scope,
      LookupDelegatedLaunchTool,
      environmentId,
      {
        wireRequestId: forwardedRequestId(envelope.scope.requestNamespace, clientRequestId),
        projectId,
      },
      options,
    );
    return observed.projectId === projectId ? observed : undefined;
  });
  const lookup = Effect.fn("RemoteDelegation.lookup")(function* (
    scope: McpThreadInvocationScope,
    input: OrchestratorMcpDelegateTaskLookupInput,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskLookupResult> {
    const snapshot = yield* local(scope, input).pipe(Effect.orElseSucceed(() => undefined));
    if (snapshot === undefined) return unknown;
    if (snapshot === "never saved") return { ...unknown, launchSaved: false };
    const { intent, task, rejected } = snapshot;
    const status = task === undefined ? null : terminalStatus(task);
    const localTask = task === undefined ? null : { taskId: task.id, terminalStatus: status };
    const child = task?.remoteChild;
    const saved = intent.launched;
    if (
      (saved !== null && saved.projectId !== intent.envelope.launch.projectId) ||
      (child !== undefined &&
        saved !== null &&
        (child.threadId !== saved.threadId ||
          (child.runId !== undefined && saved.runId !== null && child.runId !== saved.runId)))
    )
      return { ...unknown, localTask };
    const closedLocally =
      (!intent.launchStarted &&
        (rejected || intent.status === "stopped" || intent.status === "denied")) ||
      // A cancel that lands first settles the same exact denial as stopped.
      ((intent.status === "denied" || intent.status === "stopped") &&
        intent.admission?.firstExactHold === true &&
        (intent.admission.status === "denied" || intent.admission.status === "cancelled"));
    const closedUnboundLaunch = child === undefined && intent.status === "stopped";
    let receiverThreadId = child?.threadId ?? saved?.threadId ?? null;
    let receiverRunId = child?.runId ?? saved?.runId ?? null;
    const remote =
      !closedLocally &&
      !(closedUnboundLaunch && receiverThreadId !== null) &&
      receiverRunId === null &&
      intent.launchStarted
        ? yield* receiver(intent).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    if (
      remote?.threadId != null &&
      receiverThreadId !== null &&
      remote.threadId !== receiverThreadId
    )
      return { ...unknown, localTask };
    receiverThreadId ??= remote?.threadId ?? null;
    receiverRunId ??= remote?.runId ?? null;
    const noEffect = closedLocally || remote?.state === "known_no_effect";
    if (noEffect && receiverThreadId !== null) return { ...unknown, localTask };
    const stopDuty =
      noEffect ||
      closedUnboundLaunch ||
      child?.stoppedThere === true ||
      (status === null && task !== undefined && child?.stoppedThere !== false)
        ? "none"
        : child?.stoppedThere === false ||
            ((status === "cancelled" || status === "interrupted") && intent.launchStarted)
          ? "owed"
          : task === undefined || (status === "failed" && child !== undefined)
            ? "unknown"
            : "none";
    return {
      outcome: noEffect
        ? "known_no_effect"
        : receiverThreadId !== null && remote?.state !== "unknown"
          ? "confirmed"
          : "unknown",
      localTask,
      receiverThreadId,
      receiverRunId,
      stopDuty,
    };
  });
  const addFailureEvidence = Effect.fn("RemoteDelegation.addLookupFailureEvidence")(function* (
    scope: McpThreadInvocationScope,
    input: OrchestratorMcpDelegateTaskLookupInput,
    failure: OrchestratorMcpFailure,
  ) {
    const snapshot = yield* local(scope, input).pipe(Effect.orElseSucceed(() => undefined));
    return snapshot === undefined || snapshot === "never saved" || snapshot.task === undefined
      ? failure
      : new OrchestratorMcpFailure({
          ...failure,
          code: failure.code,
          message: failure.message,
          delegationLookup: { ...input, taskId: snapshot.task.id },
        });
  });
  return { lookup, addFailureEvidence, lookupReceiver: receiver };
};
