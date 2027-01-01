import * as JonesRemoteRuntime from "../jones/remoteDelegation/Runtime.ts";
import type { EnvironmentId, NodeId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpFailure,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskLookupInput,
  OrchestratorMcpDelegateTaskLookupResult,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadRun,
  OrchestratorMcpRemoteWaitReason,
  OrchestratorMcpTaskCancelResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { DelegatedTaskStopUnconfirmed } from "@t3tools/contracts/jones/remoteTaskObservation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
export { FollowRetrySchedule } from "../jones/remoteDelegation/retrySchedule.ts";
type ThreadScope = McpInvocationContext.McpThreadInvocationScope;

export class RemoteDelegation extends Context.Service<
  RemoteDelegation,
  {
    readonly lookup: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskLookupInput,
    ) => Effect.Effect<OrchestratorMcpDelegateTaskLookupResult>;
    readonly unboundWaitReason: (
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<OrchestratorMcpRemoteWaitReason | undefined>;
    /** Why a Stop this finished task owes its linked environment is not confirmed, if known. */
    readonly unconfirmedStop: (
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<DelegatedTaskStopUnconfirmed | undefined>;
    readonly observe: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<
      {
        readonly observation: import("@t3tools/contracts/jones/remoteTaskObservation").RemoteTaskObservation;
        readonly latestTerminalSummary: string | null;
      },
      OrchestratorMcpFailure
    >;
    readonly delegate: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput & {
        readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
          readonly environmentId: EnvironmentId;
        };
      },
    ) => Effect.Effect<
      OrchestratorMcpDelegateTaskLookupInput & { readonly taskId: NodeId },
      OrchestratorMcpFailure
    >;
    /**
     * Records a new task when a send, or an answer to a question (`answeredRequestId`), started
     * or queued a run on the thread of one of this thread's tasks, as a follow-up to a child
     * here does. Anything else is returned as it came. So is an answer to a question of a task
     * that is still open, since that task waits for the answer's run too.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<OrchestratorMcpThreadSendInput, "message" | "clientRequestId"> & {
        readonly answeredRequestId?: RuntimeRequestId;
      },
      sent: OrchestratorMcpThreadSendResult,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
    /**
     * Stops the task's thread there, then completes it here as cancelled. A
     * task that already has its result keeps it; its thread there is still
     * stopped, as cancelling a local task stops follow-up work on its child.
     */
    readonly cancel: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      input: {
        readonly reason?: string | undefined;
        readonly clientRequestId?: string | undefined;
      },
    ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
    /**
     * The status of the task's run there, or null when it cannot be read: an
     * unreachable machine reads as no news rather than failing the read here.
     */
    readonly runStatus: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<OrchestratorMcpThreadRun["status"] | null>;
    /**
     * Follows every open remote task until it ends, including after a
     * restart, and a finished one again when a Stop here owes it a stop there.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/RemoteDelegation") {}

export const layer = Layer.effect(RemoteDelegation, JonesRemoteRuntime.make);
