import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  groupPersonalThreads,
  openPersonalWorkstreams,
  personalThreadKey,
  type PersonalWorkstreamsState,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { classifyThreadStatus } from "../threadStatusFilter/model";
import {
  orderPersonalWorkstreamThreads,
  personalSidebarRosterTotals,
  personalSidebarSummaryThreads,
  personalSidebarUnsettledThreads,
  summarizePersonalThreads,
  type PersonalThreadSummary,
} from "../workstreams/personalPresentation";
import type { PersonalStatusFilter } from "../workstreams/personalStatusFilter";
import { personalWorkstreamAutomaticColors } from "../workstreams/personalRail";

/**
 * The filter a Workstream gutter starts from. It is the Workstream's own baseline, "all", and not
 * the main sidebar's: a gutter lists one Workstream and neither follows nor changes the filters
 * the sidebar keeps.
 */
export const GUTTER_BASELINE_FILTER: PersonalStatusFilter = "all";

export interface WorkstreamGutterRoster {
  /** The open Workstream, or `null` when it is closed, deleted or not loaded. */
  readonly workstream: PersonalWorkstreamView | null;
  /** Its color among every open Workstream, snoozed ones included, as the main sidebar assigns it. */
  readonly automaticColor: string | undefined;
  /** Counts for the status pill: the Workstream's unsettled, awake threads before any filter. */
  readonly summary: PersonalThreadSummary;
  /** Its unsettled threads, snoozed ones included, regardless of filters. */
  readonly rosterTotal: number;
  /** The rows to show: awake threads the filter lets through, pinned first. */
  readonly members: readonly EnvironmentThreadShell[];
  /** Awake threads in the same order before the filter; the first is the Workstream's top thread. */
  readonly eligible: readonly EnvironmentThreadShell[];
  /** Every unsettled thread assigned to the Workstream, snoozed or filtered out, by thread key. */
  readonly memberKeys: ReadonlySet<string>;
}

type StatusFilterThread = Parameters<typeof classifyThreadStatus>[0];

/**
 * Applies a status filter to threads that are already unsettled and awake, the way the sidebar's
 * own filters read them: a status keeps its threads, "not" filters keep the rest, and Pinned keeps
 * pins.
 */
export function filterGutterThreadsByStatus(
  threads: readonly EnvironmentThreadShell[],
  filter: PersonalStatusFilter,
  nowMs: number,
): readonly EnvironmentThreadShell[] {
  if (filter === "all") return threads;
  return threads.filter((thread) => {
    if (filter === "pinned") return thread.pinnedAt != null;
    const status = classifyThreadStatus(
      { ...thread, runtime: thread.runtime ?? null } as StatusFilterThread,
      "current",
      false,
      undefined,
      nowMs,
    );
    switch (filter) {
      case "working":
      case "input":
      case "done":
        return status === filter;
      case "hide-working":
        return status !== "working";
      case "hide-input":
        return status !== "input";
      case "hide-done":
        return status !== "done";
    }
  });
}

/**
 * Reads Workstreams out of the thread roster for a gutter, sharing the grouping between them. Colors come from every open
 * Workstream before snoozing, so a Workstream looks the same here as in the sidebar; the pill counts
 * are the sidebar's (unsettled, awake threads) and are not narrowed by the filter that narrows the
 * rows.
 */
export function workstreamGutterRosters(input: {
  readonly state: PersonalWorkstreamsState;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly filter: PersonalStatusFilter;
  readonly nowMs: number;
}): (workstreamId: string) => WorkstreamGutterRoster {
  const { state, threads, filter, nowMs } = input;
  const open = openPersonalWorkstreams(state);
  const colors = personalWorkstreamAutomaticColors(open);
  const totals = personalSidebarRosterTotals(state, threads);
  const { groups } = groupPersonalThreads(state, personalSidebarUnsettledThreads(threads));
  const groupById = new Map(groups.map((group) => [group.workstream.id, group]));
  return (workstreamId) => {
    const group = groupById.get(workstreamId);
    return {
      workstream: group?.workstream ?? null,
      automaticColor: colors.get(workstreamId),
      rosterTotal: totals.get(workstreamId) ?? 0,
      ...gutterThreadRows(group?.threads ?? [], filter, nowMs),
    };
  };
}

/** What a gutter lists and counts for one group of unsettled threads. */
export function gutterThreadRows(
  threads: readonly EnvironmentThreadShell[],
  filter: PersonalStatusFilter,
  nowMs: number,
): Pick<WorkstreamGutterRoster, "summary" | "members" | "eligible" | "memberKeys"> {
  const awake = personalSidebarSummaryThreads(threads, new Date(nowMs).toISOString());
  return {
    summary: summarizePersonalThreads(awake, nowMs),
    members: orderPersonalWorkstreamThreads(filterGutterThreadsByStatus(awake, filter, nowMs)),
    eligible: orderPersonalWorkstreamThreads(awake),
    memberKeys: new Set(threads.map(personalThreadKey)),
  };
}

export function buildWorkstreamGutterRoster({
  workstreamId,
  ...input
}: Parameters<typeof workstreamGutterRosters>[0] & {
  readonly workstreamId: string;
}): WorkstreamGutterRoster {
  return workstreamGutterRosters(input)(workstreamId);
}

/**
 * Whether the Workstream list has been heard from at all. Before that, a Workstream that is not in
 * it is not loaded yet, which is different from one that was closed or deleted.
 */
export function isWorkstreamListKnown(state: PersonalWorkstreamsState): boolean {
  return state.environments.some((entry) => entry.confirmed || entry.workstreams !== undefined);
}

/**
 * The thread a Workstream gutter shows. A thread picked in the gutter stays while it is a member,
 * whatever the filter hides, and while nothing yet says otherwise: a thread whose shell has not
 * arrived is not evidence that it left, so a reconnect does not move the view. Otherwise the
 * Workstream's top thread is shown, or none when it has no active thread.
 */
export function resolveGutterThread(input: {
  readonly selected: ScopedThreadRef | null | undefined;
  readonly roster: Pick<WorkstreamGutterRoster, "memberKeys" | "eligible">;
  /** Keys of every thread shell currently loaded, to tell a missing shell from a departed thread. */
  readonly loadedKeys: ReadonlySet<string>;
}): ScopedThreadRef | null {
  const { selected, roster, loadedKeys } = input;
  if (selected) {
    const key = personalThreadKey({ environmentId: selected.environmentId, id: selected.threadId });
    if (roster.memberKeys.has(key) || !loadedKeys.has(key)) return selected;
  }
  const top = roster.eligible[0];
  return top ? scopeThreadRef(top.environmentId, top.id) : null;
}
