import {
  OrchestratorMcpPoolCreateInput,
  OrchestratorMcpPoolDrainInput,
  OrchestratorMcpPoolSetTargetInput,
  OrchestratorMcpPoolStatusInput,
  OrchestratorMcpPoolStatusResult,
} from "@t3tools/contracts/jones/slotPool";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SlotPoolService from "./SlotPoolService.ts";

const slotPoolDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Server-side slot pools are unavailable in this server embedding.",
  });

export const PoolCreateTool = Tool.make("pool_create", {
  description:
    "Create a durable server-side slot pool owned by THIS parent thread. Keeps up to `targetN` delegated leaves active. A leaf that can't be confirmed gets a stand-in, so up to `ceilingC` leaves (default targetN + ceil(targetN/4)) may run at once; set `ceilingC` to `targetN` to rule that out. Pools have completion-order automatic refill, monotonic per-slot generation fencing, host start admission respect, and a circuit breaker on repeated failures or unknowns. Reuse `clientRequestId` for idempotency.",
  parameters: OrchestratorMcpPoolCreateInput,
  success: OrchestratorMcpPoolStatusResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: slotPoolDependencies,
})
  .annotate(Tool.Title, "Create a server-side slot pool")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const PoolStatusTool = Tool.make("pool_status", {
  description:
    "Read-only census of a server-side slot pool owned by THIS parent thread: pool state (active, draining, paused_breaker, drained), targetN, ceilingC, counts (live, launching, needsInput, unknown, quarantined, failed, completed, vacant), per-slot state/taskId/childThreadId/generation/lastError/lastEvidenceAt, and recent events.",
  parameters: OrchestratorMcpPoolStatusInput,
  success: OrchestratorMcpPoolStatusResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: slotPoolDependencies,
})
  .annotate(Tool.Title, "Get slot pool status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const PoolSetTargetTool = Tool.make("pool_set_target", {
  description:
    "Adjust `targetN` (and optional `ceilingC`, `maxUnknown`, `circuitBreakerThreshold`) of a slot pool owned by THIS parent thread, pass `resumeBreaker: true` to explicitly resume a `paused_breaker` pool, or pass `releaseQuarantined: true` with a `slotIndex` and `generation` to free a `QUARANTINED` slot once you have checked that its leaf stopped. Reuse `clientRequestId` only to repeat a call: until the server restarts, a repeat changes nothing.",
  parameters: OrchestratorMcpPoolSetTargetInput,
  success: OrchestratorMcpPoolStatusResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: slotPoolDependencies,
})
  .annotate(Tool.Title, "Adjust slot pool target or resume breaker")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const PoolDrainTool = Tool.make("pool_drain", {
  description:
    "Stop refilling new leaves for a server-side slot pool owned by THIS parent thread and let currently live slots finish cleanly until the pool reaches `drained`.",
  parameters: OrchestratorMcpPoolDrainInput,
  success: OrchestratorMcpPoolStatusResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: slotPoolDependencies,
})
  .annotate(Tool.Title, "Drain a server-side slot pool")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const poolCreateHandler = McpToolAccess.actsAsCaller(
  (input: OrchestratorMcpPoolCreateInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* Effect.serviceOption(SlotPoolService.SlotPoolService);
      if (Option.isNone(service)) return yield* unavailable();
      return yield* service.value.createPool(scope, input);
    }),
);

export const poolStatusHandler = McpToolAccess.readsAsCaller(
  (input: OrchestratorMcpPoolStatusInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* Effect.serviceOption(SlotPoolService.SlotPoolService);
      if (Option.isNone(service)) return yield* unavailable();
      return yield* service.value.getPoolStatus(scope, input);
    }),
);

export const poolSetTargetHandler = McpToolAccess.actsAsCaller(
  (input: OrchestratorMcpPoolSetTargetInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* Effect.serviceOption(SlotPoolService.SlotPoolService);
      if (Option.isNone(service)) return yield* unavailable();
      return yield* service.value.setTarget(scope, input);
    }),
);

export const poolDrainHandler = McpToolAccess.actsAsCaller((input: OrchestratorMcpPoolDrainInput) =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const service = yield* Effect.serviceOption(SlotPoolService.SlotPoolService);
    if (Option.isNone(service)) return yield* unavailable();
    return yield* service.value.drainPool(scope, input);
  }),
);
