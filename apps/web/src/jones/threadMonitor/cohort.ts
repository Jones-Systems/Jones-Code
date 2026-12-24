import {
  buildMonitorCohort,
  monitorThreadKey,
  type MonitorEnvironmentInput,
} from "@t3tools/client-runtime/jones/thread-monitor";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import { countRows } from "./store";

type ListInput = MonitorEnvironmentInput & { readonly canRestore: boolean };

function projectEnvironment(input: ListInput, now: number) {
  const cohort = buildMonitorCohort([input], now);
  // A future completion can enter Done and a snooze can end without a new shell.
  let nextChange = cohort.nextDoneExpiryMs ?? Infinity;
  for (const thread of input.threads) {
    for (const stamp of [thread.snoozedUntil, thread.latestRunCompletedAt]) {
      if (stamp == null) continue;
      const time = DateTime.toEpochMillis(stamp);
      if (time > now) nextChange = Math.min(nextChange, time);
    }
  }
  const restore = {
    available: input.canRestore,
    reason: input.canRestore ? null : "Server does not support exact settlement restoration",
  };
  const rows = cohort.rows.map((row) => ({ ...row, actions: { ...row.actions, restore } }));
  return { input, now, nextChange, rows };
}

type Projection = ReturnType<typeof projectEnvironment>;

// Only list rendering can ignore streaming text and counters. Actions and
// detail read live shells. A running row's timestamp still orders the list and
// guards settlement. Fall back to the model for snoozes and all other changes.
function reuseProjection(cached: Projection, input: ListInput): Projection | null {
  const before = cached.input;
  const threads = input.threads;
  if (before.threads.length !== threads.length || !Equal.equals({ ...before, threads }, input))
    return null;
  if (before.threads === threads) return cached;
  let times: Map<ThreadId, string> | undefined;
  for (let index = 0; index < threads.length; index++) {
    const thread = before.threads[index]!;
    const next = threads[index]!;
    if (thread === next) continue;
    if (
      !Equal.equals(
        {
          ...thread,
          itemCount: next.itemCount,
          visibleItemCount: next.visibleItemCount,
          latestVisibleMessage: next.latestVisibleMessage,
          updatedAt: next.updatedAt,
        },
        next,
      )
    )
      return null;
    if (!Equal.equals(thread.updatedAt, next.updatedAt)) {
      if (thread.status !== "running" || thread.snoozedUntil != null) return null;
      (times ??= new Map()).set(thread.id, DateTime.formatIso(next.updatedAt));
    }
  }
  const changedTimes = times;
  if (!changedTimes) return { ...cached, input };
  const rows = cached.rows.map((row) => {
    const updatedAt = changedTimes.get(row.threadId);
    return updatedAt === undefined ? row : { ...row, updatedAt };
  });
  return { ...cached, input, rows };
}

function combine(parts: ReadonlyArray<Projection>) {
  const rows = parts.flatMap((part) => part.rows);
  // Preserve buildMonitorCohort's global order, including ties across machines.
  rows.sort(
    (a, b) =>
      Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
      monitorThreadKey(a).localeCompare(monitorThreadKey(b)),
  );
  return {
    environments: parts.map((part) => part.input.environment),
    rows,
    counts: countRows(rows),
    nextChange: parts.reduce((time, part) => Math.min(time, part.nextChange), Infinity),
  };
}

export type MonitorList = ReturnType<typeof combine>;

export function createMonitorList() {
  let previous: ReadonlyArray<Projection> = [];
  let list = combine(previous);
  return (inputs: ReadonlyArray<ListInput>, now: number) => {
    const parts = inputs.map((input, index) => {
      const cached = previous[index];
      if (cached && now >= cached.now && now < cached.nextChange) {
        const retained = reuseProjection(cached, input);
        if (retained) return retained;
      }
      return projectEnvironment(input, now);
    });
    if (
      parts.length !== previous.length ||
      parts.some((part, i) => part.rows !== previous[i]?.rows)
    )
      list = combine(parts);
    previous = parts;
    return list;
  };
}
