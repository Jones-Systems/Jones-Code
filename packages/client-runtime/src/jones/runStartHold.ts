import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type {
  HostStartAdmissionSnapshot,
  HostStartAdmissionStatus,
} from "@t3tools/contracts/jones/hostStartAdmission";
import { parseStartHold } from "@t3tools/contracts/jones/queuedRunHold";
import type {
  OrchestrationV2Run,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";

interface ActivityRun {
  readonly runId: RunId;
  readonly status: OrchestrationV2RunStatus;
}

/** The run whose wait the thread shows: one that is starting, else the first held message. */
export function waitingStart(
  activityRun: ActivityRun | null,
  runs: ReadonlyArray<OrchestrationV2Run>,
): ActivityRun | null {
  const active =
    activityRun?.status === "preparing" ||
    activityRun?.status === "starting" ||
    activityRun?.status === "running" ||
    activityRun?.status === "waiting";
  const held = active
    ? undefined
    : runs.find((run) => run.status === "queued" && run.queueHeld === true);
  return held === undefined ? activityRun : { runId: held.id, status: held.status };
}

/**
 * The run to ask its server about, or null when nothing can hold its start: only a run that has yet
 * to start can wait, and a Stop or a replacement ends that before the server is asked again.
 */
export function startHoldRunId(
  run: ActivityRun | null,
  capabilities: Pick<ExecutionEnvironmentCapabilities, "runStartHold"> | undefined,
): RunId | null {
  return capabilities?.runStartHold === true &&
    (run?.status === "preparing" || run?.status === "starting" || run?.status === "queued")
    ? run.runId
    : null;
}

/** Why this run has not started. Only its own hold counts, never the host-wide state. */
export function presentRunStartHold(
  result: AsyncResult.AsyncResult<HostStartAdmissionSnapshot | null, unknown>,
  resolve: M = mSource,
): string | null {
  // An answer from before a failed read may no longer be true.
  const hold = AsyncResult.isSuccess(result) ? result.value?.runHold : null;
  return hold ? holdLabel(hold, resolve) : null;
}

function startHoldLabel(
  hold: NonNullable<HostStartAdmissionStatus["startHold"]>,
  resolve: M,
): string {
  // The server stopped trying, so the message needs Resume.
  if (!hold.waits) {
    return hold.blocker === "goal"
      ? resolve(msg("This thread's goal needs attention before the next message can start"))
      : resolve(msg("Not sent yet. Choose Resume to try again"));
  }
  switch (parseStartHold(`start_wait:${hold.blocker}`)?.blocker) {
    case "background":
    case "subagents":
      return resolve(msg("Waiting for the previous agent's background work to finish"));
    case "restart":
    case "writer":
    case "exit":
      return resolve(msg("Waiting for the previous agent to finish"));
    case "shared_folder":
      return resolve(msg("Waiting for another agent working in this folder"));
    default:
      return resolve(msg("Waiting for its turn to start"));
  }
}

function holdLabel(hold: HostStartAdmissionStatus, resolve: M): string {
  if (hold.startHold) return startHoldLabel(hold.startHold, resolve);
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
