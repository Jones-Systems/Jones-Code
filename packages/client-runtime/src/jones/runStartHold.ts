import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type {
  HostStartAdmissionSnapshot,
  HostStartAdmissionStatus,
} from "@t3tools/contracts/jones/hostStartAdmission";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";

/**
 * The run to ask its server about, or null when it cannot be waiting for the host: only a run that
 * has yet to start can be, and a Stop or a replacement ends that before the server is asked again.
 */
export function startHoldRunId(
  run: { readonly runId: RunId; readonly status: OrchestrationV2RunStatus } | null,
  capabilities: Pick<ExecutionEnvironmentCapabilities, "runStartHold"> | undefined,
): RunId | null {
  return capabilities?.runStartHold === true &&
    (run?.status === "preparing" || run?.status === "starting")
    ? run.runId
    : null;
}

/** Why the host holds this run. Only the run's own hold counts, never the host-wide state. */
export function presentRunStartHold(
  result: AsyncResult.AsyncResult<HostStartAdmissionSnapshot | null, unknown>,
  resolve: M = mSource,
): string | null {
  // An answer from before a failed read may no longer be true.
  const hold = AsyncResult.isSuccess(result) ? result.value?.runHold : null;
  return hold ? holdLabel(hold, resolve) : null;
}

function holdLabel(hold: HostStartAdmissionStatus, resolve: M): string {
  const load = hold.hostLoad;
  // A load hold carries `batch_cooldown` for clients that predate `hostLoad`.
  if (load?.held) {
    if (load.memoryHeld) return resolve(msg("Waiting for host memory pressure to clear"));
    // Below the slow line the load has cleared, and the agents it held start one at a time.
    if (load.loadPercent === null || load.loadPercent >= load.slowPercent) {
      return resolve(msg("Waiting for host load to clear"));
    }
    return resolve(msg("Waiting for its turn to start"));
  }
  switch (hold.reason) {
    case "macos_swap_hold":
      return resolve(msg("Waiting for host memory swapping to settle"));
    case "reserved_capacity":
      return resolve(msg("Waiting for other agents to finish starting"));
    case "batch_cooldown":
      return resolve(msg("Waiting for its turn to start"));
  }
}
