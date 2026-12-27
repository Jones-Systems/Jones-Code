import {
  TimerInput,
  TimerResult,
  TimerPeerInput,
  TimerReplica,
} from "@t3tools/contracts/jones/bulletproofTimer";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Invocation from "../../../mcp/McpInvocationContext.ts";
import * as Access from "../../../mcp/McpToolAccess.ts";
import { assertFullAccess, readCaller } from "../../../mcp/threadAccess.ts";
import * as Threads from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Timers from "./BulletproofTimers.ts";

const shared = {
  dependencies: [Invocation.McpInvocationContext, Threads.ThreadManagementService],
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
};
export const TimerTool = Tool.make("bulletproof_timer", {
  ...shared,
  parameters: TimerInput,
  success: TimerResult,
  description:
    "Only for an explicit owner request for this exact bulletproof timer or watcher. Arm once with a unique jobKey (UUID), revision 1, schedule.runAt UTC ISO Z, optional everyMs (>=120000), prompt and three ordered members (environment, project, provider instance and model IDs). Use different accounts. Omit target to launch locally on the winning member, or name an existing member thread. Full-access/default required. Check all three readbacks. Use status with jobKey and optional occurrence UTC. Edit by arming the same hosts with the next revision. Cancel with the next revision. Retry unchanged. Partitioned launches can duplicate.",
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, Invocation.hiddenFromOutsideClients);
export const ReplicaTool = Tool.make("t3_timer_replica", {
  ...shared,
  parameters: TimerPeerInput,
  success: TimerReplica,
  description: "Internal full-access timer replication, occurrence proof and destination delivery.",
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, Invocation.linkedCallersOnly);

const access = Effect.gen(function* () {
  const caller = yield* readCaller();
  yield* assertFullAccess(caller, "Redundant timers require full access in default mode.");
  const timers = yield* Effect.serviceOption(Timers.BulletproofTimers);
  if (
    Option.isNone(timers) ||
    (caller.scope.runtimeModeCeiling ?? "full-access") !== "full-access"
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Redundant timers unavailable.",
    });
  }
  return { scope: caller.scope, timers: timers.value };
});
export const timerHandler = Access.writesOwnerWork("manage timers", (input: TimerInput) =>
  Effect.gen(function* () {
    const { scope, timers } = yield* access;
    const caller = yield* Invocation.requireThreadScope(scope, "bulletproof_timer");
    return yield* timers.request(caller.thread.threadId, input);
  }),
);
export const replicaHandler = Access.writesOwnerWork(
  "manage timer replicas",
  (input: TimerPeerInput) =>
    Effect.gen(function* () {
      const { scope, timers } = yield* access;
      if (scope.client?.linked !== true || scope.linkedEnvironments === false)
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Requires an active full-access link.",
        });
      return yield* timers.peer(input);
    }),
);
