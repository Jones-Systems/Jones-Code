import type { ConnectionWakeup } from "../../connection/wakeups.ts";

// Native resume, page restore and visibility can describe one wake. Only deduplicate
// transport probes, leaving the visibility consumer's data refresh intact.
export function makeResumeGate() {
  let last: { reason: ConnectionWakeup; at: number } | undefined;
  return (reason: ConnectionWakeup, now: number) => {
    if (reason !== "system-resume" && reason !== "application-active") return true;
    if (
      last !== undefined &&
      (reason === "system-resume" || last.reason === "system-resume") &&
      now >= last.at &&
      now - last.at < 1_000
    )
      return false;
    last = { reason, at: now };
    return true;
  };
}
