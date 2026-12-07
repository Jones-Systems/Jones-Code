import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  groupPersonalThreads,
  type PersonalWorkstreamsState,
  personalThreadKey,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { resolveSidebarThreadStatus } from "../../components/Sidebar.logic";
import { classifyThreadStatus } from "../threadStatusFilter/model";

export function summarizePersonalThreads(
  threads: readonly EnvironmentThreadShell[],
  now = Date.now(),
) {
  const seen = new Set<string>();
  let running = 0;
  let attention = 0;
  let failed = 0;
  let done = 0;
  for (const thread of threads) {
    const key = personalThreadKey(thread);
    if (seen.has(key)) continue;
    seen.add(key);
    if (effectiveSnoozed(thread, { now: new Date(now).toISOString() })) continue;
    const statusThread = { ...thread, runtime: thread.runtime ?? null };
    const status = resolveSidebarThreadStatus(statusThread);
    const category = classifyThreadStatus(statusThread, "current", false, undefined, now);
    if (category === "working") running += 1;
    if (category === "done") done += 1;
    if (status === "approval" || status === "input" || status === "request") attention += 1;
    if (status === "failed" || status === "limited") failed += 1;
  }
  return { total: seen.size, running, attention, failed, done };
}

export type PersonalThreadSummary = ReturnType<typeof summarizePersonalThreads>;

export function personalSidebarUnsettledThreads(threads: readonly EnvironmentThreadShell[]) {
  return threads.filter((thread) => thread.settledOverride !== "settled");
}

/** Roster totals include snoozed members and are independent of attention filters and row windows. */
export function personalSidebarRosterTotals(
  state: PersonalWorkstreamsState,
  threads: readonly EnvironmentThreadShell[],
): ReadonlyMap<string, number> {
  const roster = groupPersonalThreads(state, personalSidebarUnsettledThreads(threads));
  return new Map(
    roster.groups.map((group) => [
      group.workstream.id,
      new Set(group.threads.map(personalThreadKey)).size,
    ]),
  );
}

export function formatPersonalThreadCount(total: number) {
  return `${total} ${total === 1 ? "thread" : "threads"}`;
}

/** Workstreams and Unassigned own all pins; the Working shelf keeps its unassigned rows. */
export function personalSidebarRoster(
  state: PersonalWorkstreamsState,
  partition: {
    pinnedThreads: readonly EnvironmentThreadShell[];
    activeThreads: readonly EnvironmentThreadShell[];
    workingThreads: readonly EnvironmentThreadShell[];
  },
  keepsAwakeMemberUnassigned: (thread: EnvironmentThreadShell) => boolean = () => false,
) {
  const { workstreamIdByThreadKey } = groupPersonalThreads(state, partition.workingThreads);
  const assigned = (thread: EnvironmentThreadShell) =>
    workstreamIdByThreadKey.has(personalThreadKey(thread)) || keepsAwakeMemberUnassigned(thread);
  return {
    pinnedThreads: [],
    activeThreads: [
      ...partition.pinnedThreads,
      ...partition.activeThreads,
      ...partition.workingThreads.filter(assigned),
    ],
    workingThreads: partition.workingThreads.filter((thread) => !assigned(thread)),
  };
}

type ActiveOrderFields = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "unsettledAt" | "activeOrderKey"
>;
type WorkstreamOrderFields = ActiveOrderFields &
  Pick<EnvironmentThreadShell, "pinnedAt" | "pinOrderKey">;

export function orderPersonalActiveThreads<T extends ActiveOrderFields>(
  threads: readonly T[],
): T[] {
  const keyless: T[] = [];
  const arranged: T[] = [];
  for (const thread of threads) {
    if (thread.activeOrderKey == null) keyless.push(thread);
    else arranged.push(thread);
  }
  // Older manual moves can have leading-tier keys. They still follow truly keyless arrivals.
  return [...sortActiveThreadsByOrderKey(keyless), ...sortActiveThreadsByOrderKey(arranged)];
}

export function orderPersonalWorkstreamThreads<T extends WorkstreamOrderFields>(
  threads: readonly T[],
): T[] {
  return [
    ...sortPinnedThreadsByOrderKey(threads.filter((thread) => thread.pinnedAt != null)),
    ...orderPersonalActiveThreads(threads.filter((thread) => thread.pinnedAt == null)),
  ];
}

export function orderPersonalUnassignedThreads<T extends WorkstreamOrderFields>(
  threads: readonly T[],
): T[] {
  return orderPersonalWorkstreamThreads(threads);
}

export function personalSidebarSummaryThreads(
  threads: readonly EnvironmentThreadShell[],
  now: string,
) {
  return threads.filter(
    (thread) => thread.settledOverride !== "settled" && !effectiveSnoozed(thread, { now }),
  );
}
