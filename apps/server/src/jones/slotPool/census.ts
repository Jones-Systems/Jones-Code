import type { HostStartAdmissionStatus } from "@t3tools/contracts/jones/hostStartAdmission";
import type {
  OrchestratorMcpPoolStatusResult,
  SlotPoolCounts,
  SlotPoolSlotStatus,
} from "@t3tools/contracts/jones/slotPool";
import type { SlotPoolRecord, SlotPoolSlotRecord, SlotPoolSnapshot } from "./SlotPoolStore.ts";

export function computeSlotPoolCounts(
  pool: Pick<SlotPoolRecord, "completedCount" | "failedCount">,
  slots: ReadonlyArray<Pick<SlotPoolSlotRecord, "state">>,
): SlotPoolCounts {
  let live = 0;
  let launching = 0;
  let needsInput = 0;
  let unknown = 0;
  let quarantined = 0;
  let vacant = 0;
  for (const slot of slots) {
    switch (slot.state) {
      case "LIVE":
        live += 1;
        break;
      case "LAUNCHING":
        launching += 1;
        break;
      case "NEEDS_INPUT":
        needsInput += 1;
        break;
      case "UNKNOWN":
        unknown += 1;
        break;
      case "QUARANTINED":
        quarantined += 1;
        break;
      case "EMPTY":
        vacant += 1;
        break;
    }
  }
  return {
    live,
    launching,
    needsInput,
    unknown,
    quarantined,
    failed: pool.failedCount,
    completed: pool.completedCount,
    vacant,
  };
}

const inFlightActiveCount = (counts: SlotPoolCounts): number =>
  counts.live + counts.launching + counts.needsInput;

export const canRefillSlot = (
  pool: Pick<SlotPoolRecord, "state" | "targetN" | "ceilingC">,
  counts: SlotPoolCounts,
): boolean => {
  if (pool.state !== "active") return false;
  const active = inFlightActiveCount(counts);
  const possiblyRunning = active + counts.unknown + counts.quarantined;
  return active < pool.targetN && possiblyRunning < pool.ceilingC && counts.vacant > 0;
};

export const isPoolFullyDrained = (counts: SlotPoolCounts): boolean =>
  inFlightActiveCount(counts) + counts.unknown + counts.quarantined === 0;

export function renderSlotPrompt(
  templateTask: string,
  context: {
    readonly poolId: string;
    readonly slotIndex: number;
    readonly generation: number;
  },
): string {
  return templateTask
    .replaceAll("{{poolId}}", context.poolId)
    .replaceAll("{{slotIndex}}", String(context.slotIndex))
    .replaceAll("{{generation}}", String(context.generation));
}

export function renderSlotTitle(
  templateTitle: string | undefined,
  context: {
    readonly poolId: string;
    readonly slotIndex: number;
    readonly generation: number;
  },
): string | undefined {
  if (templateTitle === undefined) return undefined;
  return renderSlotPrompt(templateTitle, context);
}

export function buildPoolStatusResult(
  snapshot: SlotPoolSnapshot,
  hostAdmission?: HostStartAdmissionStatus,
): OrchestratorMcpPoolStatusResult {
  const counts = computeSlotPoolCounts(snapshot.pool, snapshot.slots);
  const slots: Array<SlotPoolSlotStatus> = snapshot.slots.map((slot) => ({
    slotIndex: slot.slotIndex,
    state: slot.state,
    generation: slot.generation,
    clientRequestId: slot.clientRequestId,
    taskId: slot.taskId,
    childThreadId: slot.childThreadId,
    childRunId: slot.childRunId,
    lastError: slot.lastError,
    lastEvidenceAt: slot.lastEvidenceAt,
    updatedAt: slot.updatedAt,
  }));
  return {
    poolId: snapshot.pool.poolId,
    parentThreadId: snapshot.pool.parentThreadId,
    state: snapshot.pool.state,
    targetN: snapshot.pool.targetN,
    ceilingC: snapshot.pool.ceilingC,
    maxUnknown: snapshot.pool.maxUnknown,
    circuitBreakerThreshold: snapshot.pool.circuitBreakerThreshold,
    consecutiveFailures: snapshot.pool.consecutiveFailures,
    breakerReason: snapshot.pool.breakerReason,
    counts,
    slots,
    recentEvents: snapshot.recentEvents,
    ...(hostAdmission === undefined ? {} : { hostAdmission }),
    createdAt: snapshot.pool.createdAt,
    updatedAt: snapshot.pool.updatedAt,
  };
}
