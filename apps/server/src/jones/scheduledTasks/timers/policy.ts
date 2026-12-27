import * as DateTime from "effect/DateTime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TimerDefinition } from "@t3tools/contracts/jones/bulletproofTimer";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

export const GRACE_MS = 90_000;
export const STAGGER_MS = 20_000;
export const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
export const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
export const ids = (job: TimerDefinition) => job.schedule.members.map((m) => m.environmentId);
export const offset = (job: TimerDefinition, here: EnvironmentId) =>
  ids(job).indexOf(here) * STAGGER_MS;
export const occurrenceKey = (job: TimerDefinition, due: number) =>
  `timer:${job.jobKey}:${job.revision}:${due}`;

export function validSlot(job: TimerDefinition, due: number) {
  const elapsed = due - Date.parse(job.schedule.runAt);
  return (
    elapsed === 0 ||
    (elapsed > 0 && job.schedule.everyMs !== undefined && elapsed % job.schedule.everyMs === 0)
  );
}

// A long sleep coalesces past intervals. Keep the original UTC phase across all three hosts.
export function latestSlot(job: TimerDefinition, first: number, now: number) {
  const every = job.schedule.everyMs;
  return every === undefined
    ? first
    : first + Math.max(0, Math.floor((now - first) / every)) * every;
}
