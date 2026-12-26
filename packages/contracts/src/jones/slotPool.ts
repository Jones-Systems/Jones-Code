import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpInteractionMode,
  OrchestratorMcpRuntimeMode,
  OrchestratorMcpTarget,
  OrchestratorMcpTargetOptions,
  OrchestratorMcpTaskRole,
} from "../orchestratorMcp.ts";
import { DelegatedTaskSupervisionFields } from "./delegatedTaskSupervision.ts";
import { DelegatedTaskWorkspaceFields } from "./delegatedTaskWorkspace.ts";
import { HostStartAdmissionStatus } from "./hostStartAdmission.ts";

const SLOT_POOL_MAX_TARGET = 64;
const SLOT_POOL_MAX_CEILING = 96;
export const SLOT_POOL_RECENT_EVENTS_LIMIT = 25;

/** Above the target, so that a stand-in can start for a leaf nobody can confirm. */
export const defaultSlotPoolCeiling = (targetN: number): number => targetN + Math.ceil(targetN / 4);

export const defaultSlotPoolMaxUnknown = (targetN: number, ceilingC: number): number =>
  Math.max(1, Math.min(ceilingC, Math.max(2, ceilingC - targetN)));

export const defaultSlotPoolCircuitBreakerThreshold = (targetN: number): number =>
  Math.max(3, Math.ceil(targetN / 2));

export const slotPoolClientRequestId = (
  poolId: string,
  slotIndex: number,
  generation: number,
): string => `pool:${poolId}:slot:${slotIndex}:gen:${generation}`;

export const SlotPoolId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.makeFilter((value) =>
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)
      ? true
      : "poolId must start with an ASCII letter or digit and contain only letters, digits, '.', '_', ':', or '-'.",
  ),
).annotate({
  description: "Stable identifier for a server-side slot pool owned by this parent thread.",
});
export type SlotPoolId = typeof SlotPoolId.Type;

export const SlotPoolState = Schema.Literals(["active", "draining", "paused_breaker", "drained"]);
export type SlotPoolState = typeof SlotPoolState.Type;

export const SlotPoolSlotState = Schema.Literals([
  "EMPTY",
  "LAUNCHING",
  "LIVE",
  "NEEDS_INPUT",
  "UNKNOWN",
  "QUARANTINED",
]);
export type SlotPoolSlotState = typeof SlotPoolSlotState.Type;

export const SlotPoolEventKind = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "needs_input",
  "unknown",
  "quarantined",
  "breaker_tripped",
]);
export type SlotPoolEventKind = typeof SlotPoolEventKind.Type;

const SlotPoolBoundedTargetN = PositiveInt.check(Schema.isLessThanOrEqualTo(SLOT_POOL_MAX_TARGET));
const SlotPoolBoundedCeilingC = PositiveInt.check(
  Schema.isLessThanOrEqualTo(SLOT_POOL_MAX_CEILING),
);

export const SlotPoolTemplate = Schema.Struct({
  task: TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).annotate({
    description:
      "Prompt for each delegated leaf. Optional placeholders {{poolId}}, {{slotIndex}}, and {{generation}} are expanded per launch.",
  }),
  target: Schema.optional(
    Schema.Union([OrchestratorMcpTarget, Schema.fromJsonString(OrchestratorMcpTarget)]),
  ),
  options: Schema.optional(
    OrchestratorMcpTargetOptions.annotate({
      description: "Provider model options applied to target when target.options is omitted.",
    }),
  ),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  role: Schema.optional(OrchestratorMcpTaskRole),
  isolation: Schema.optional(Schema.Literals(["shared", "worktree"])),
  ...DelegatedTaskWorkspaceFields,
  runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
  ...DelegatedTaskSupervisionFields,
});
export type SlotPoolTemplate = typeof SlotPoolTemplate.Type;

export const OrchestratorMcpPoolCreateInput = Schema.Struct({
  poolId: Schema.optional(SlotPoolId),
  targetN: SlotPoolBoundedTargetN.annotate({
    description: `Leaves to keep active (1-${SLOT_POOL_MAX_TARGET}, e.g. 6-12). UNKNOWN and QUARANTINED leaves don't count as active, though they may still run; see ceilingC.`,
  }),
  ceilingC: Schema.optional(
    SlotPoolBoundedCeilingC.annotate({
      description:
        "Most leaves that may run at once, counting UNKNOWN and QUARANTINED ones. The default, targetN + ceil(targetN / 4), is above targetN, so a stand-in can start for a leaf that can't be confirmed, and both may run. Set it to targetN to never start more than targetN.",
    }),
  ),
  maxUnknown: Schema.optional(
    SlotPoolBoundedCeilingC.annotate({
      description: "Trip the pool circuit breaker once this many slots are simultaneously UNKNOWN.",
    }),
  ),
  circuitBreakerThreshold: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(100)).annotate({
      description: "Trip the pool circuit breaker after this many consecutive leaf failures.",
    }),
  ),
  template: SlotPoolTemplate,
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpPoolCreateInput = typeof OrchestratorMcpPoolCreateInput.Type;

export const OrchestratorMcpPoolStatusInput = Schema.Struct({
  poolId: SlotPoolId,
});
export type OrchestratorMcpPoolStatusInput = typeof OrchestratorMcpPoolStatusInput.Type;

export const OrchestratorMcpPoolSetTargetInput = Schema.Struct({
  poolId: SlotPoolId,
  targetN: Schema.optional(
    SlotPoolBoundedTargetN.annotate({
      description: `New number of leaves to keep active (1-${SLOT_POOL_MAX_TARGET}). Above the current ceilingC, it also raises ceilingC to its default for the new target.`,
    }),
  ),
  ceilingC: Schema.optional(
    SlotPoolBoundedCeilingC.annotate({
      description:
        "Optional new ceilingC (>= targetN): the most leaves that may run at once, counting UNKNOWN and QUARANTINED ones. Lowering it stops no leaf.",
    }),
  ),
  maxUnknown: Schema.optional(
    SlotPoolBoundedCeilingC.annotate({
      description: "Optional new unknown-slot breaker threshold.",
    }),
  ),
  circuitBreakerThreshold: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(100)).annotate({
      description: "Optional new consecutive-failure breaker threshold.",
    }),
  ),
  resumeBreaker: Schema.optional(
    Schema.Boolean.annotate({
      description: "Explicitly resume a paused_breaker pool after reviewing failures/unknowns.",
    }),
  ),
  releaseQuarantined: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Free one QUARANTINED slot, whose leaf nobody could confirm. First check that the leaf has stopped, then pass its slotIndex and generation. On its own, this also works while the pool drains.",
    }),
  ),
  slotIndex: Schema.optional(
    NonNegativeInt.annotate({
      description: "With releaseQuarantined: the slot to free.",
    }),
  ),
  generation: Schema.optional(
    PositiveInt.annotate({
      description:
        "With releaseQuarantined: the generation of the leaf you checked, from its message or pool_status. Nothing is freed if the slot holds a later one.",
    }),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpPoolSetTargetInput = typeof OrchestratorMcpPoolSetTargetInput.Type;

export const OrchestratorMcpPoolDrainInput = Schema.Struct({
  poolId: SlotPoolId,
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpPoolDrainInput = typeof OrchestratorMcpPoolDrainInput.Type;

export const SlotPoolSlotStatus = Schema.Struct({
  slotIndex: NonNegativeInt,
  state: SlotPoolSlotState,
  generation: NonNegativeInt,
  clientRequestId: Schema.NullOr(Schema.String),
  taskId: Schema.NullOr(NodeId),
  childThreadId: Schema.NullOr(ThreadId),
  childRunId: Schema.NullOr(RunId),
  lastError: Schema.NullOr(Schema.String),
  lastEvidenceAt: Schema.NullOr(IsoDateTime),
  updatedAt: IsoDateTime,
});
export type SlotPoolSlotStatus = typeof SlotPoolSlotStatus.Type;

export const SlotPoolCounts = Schema.Struct({
  live: NonNegativeInt,
  launching: NonNegativeInt,
  needsInput: NonNegativeInt,
  unknown: NonNegativeInt,
  quarantined: NonNegativeInt,
  failed: NonNegativeInt,
  completed: NonNegativeInt,
  vacant: NonNegativeInt,
});
export type SlotPoolCounts = typeof SlotPoolCounts.Type;

export const SlotPoolEventRecord = Schema.Struct({
  slotIndex: NonNegativeInt,
  generation: PositiveInt,
  kind: SlotPoolEventKind,
  taskId: Schema.NullOr(NodeId),
  childThreadId: Schema.NullOr(ThreadId),
  error: Schema.NullOr(Schema.String),
  occurredAt: IsoDateTime,
});
export type SlotPoolEventRecord = typeof SlotPoolEventRecord.Type;

export const OrchestratorMcpPoolStatusResult = Schema.Struct({
  poolId: SlotPoolId,
  parentThreadId: ThreadId,
  state: SlotPoolState,
  targetN: PositiveInt,
  ceilingC: PositiveInt,
  maxUnknown: PositiveInt,
  circuitBreakerThreshold: PositiveInt,
  consecutiveFailures: NonNegativeInt,
  breakerReason: Schema.NullOr(Schema.String),
  counts: SlotPoolCounts,
  slots: Schema.Array(SlotPoolSlotStatus),
  recentEvents: Schema.Array(SlotPoolEventRecord),
  hostAdmission: Schema.optional(HostStartAdmissionStatus),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpPoolStatusResult = typeof OrchestratorMcpPoolStatusResult.Type;
