import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  settlementEntryId,
  type SettlementArrival,
  type SettlementEntry,
  type SettlementInboxState,
} from "./model.ts";

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Deterministic metadata conflict resolution keeps the union associative as well
// as commutative. A confirmed shell observation refreshes labels after merging.
function compareEntry(a: SettlementEntry, b: SettlementEntry): number {
  return (
    Number(a.answer !== undefined) - Number(b.answer !== undefined) ||
    Number((a.projectRemaining?.length ?? 0) > 0) - Number((b.projectRemaining?.length ?? 0) > 0) ||
    a.detectedAtMs - b.detectedAtMs ||
    compareText(a.title, b.title) ||
    Number(a.threadGone) - Number(b.threadGone) ||
    compareText(
      JSON.stringify(a.projectRemaining ?? []),
      JSON.stringify(b.projectRemaining ?? []),
    ) ||
    compareText(a.answer ?? "", b.answer ?? "")
  );
}

/** Entries outlive their dismissal, so a dismissed one gives back the space its answer took. */
function withoutAnswer(entry: SettlementEntry): SettlementEntry {
  if (entry.answer === undefined) return entry;
  const { answer: _answer, ...rest } = entry;
  return rest;
}

export function mergeInbox(a: SettlementInboxState, b: SettlementInboxState): SettlementInboxState {
  const entries = new Map<string, SettlementEntry>();
  for (const entry of [...a.entries, ...b.entries]) {
    const existing = entries.get(entry.id);
    if (existing === undefined || compareEntry(existing, entry) < 0) entries.set(entry.id, entry);
  }
  const acknowledged = new Set([...a.acknowledged, ...b.acknowledged]);
  return {
    version: 1,
    entries: [...entries.values()]
      .map((entry) => (acknowledged.has(entry.id) ? withoutAnswer(entry) : entry))
      .sort((left, right) => compareText(left.id, right.id)),
    acknowledged: [...acknowledged].sort(compareText),
  };
}

export function addArrivals(
  inbox: SettlementInboxState,
  arrivals: readonly SettlementArrival[],
  nowMs: number,
): SettlementInboxState {
  if (arrivals.length === 0) return inbox;
  return mergeInbox(inbox, {
    version: 1,
    entries: arrivals.map((arrival) => ({
      ...arrival,
      id: settlementEntryId(arrival.environmentId, arrival.threadId, arrival.settledAtMs),
      detectedAtMs: nowMs,
      threadGone: false,
    })),
    acknowledged: [],
  });
}

export function refreshThreads(
  inbox: SettlementInboxState,
  environmentId: EnvironmentId,
  titles: ReadonlyMap<ThreadId, string>,
  gone: ReadonlySet<ThreadId>,
  excluded: ReadonlySet<ThreadId> = new Set(),
): SettlementInboxState {
  let changed = false;
  const excludedIds: string[] = [];
  const entries = inbox.entries.flatMap((entry) => {
    if (entry.environmentId !== environmentId) return [entry];
    if (excluded.has(entry.threadId)) {
      excludedIds.push(entry.id);
      changed = true;
      return [];
    }
    const title = titles.get(entry.threadId) ?? entry.title;
    const threadGone = gone.has(entry.threadId)
      ? true
      : titles.has(entry.threadId)
        ? false
        : entry.threadGone;
    if (title === entry.title && threadGone === entry.threadGone) return [entry];
    changed = true;
    return [{ ...entry, title, threadGone }];
  });
  if (!changed) return inbox;
  const refreshed = { ...inbox, entries };
  return excludedIds.length > 0 ? dismiss(refreshed, excludedIds) : refreshed;
}

export function dismiss(
  inbox: SettlementInboxState,
  shownIds: readonly string[],
): SettlementInboxState {
  return mergeInbox(inbox, { version: 1, entries: [], acknowledged: [...shownIds] });
}

export function visibleEntries(inbox: SettlementInboxState): SettlementEntry[] {
  const latest = new Map<string, SettlementEntry>();
  for (const entry of inbox.entries) {
    const key = JSON.stringify([entry.environmentId, entry.threadId]);
    const previous = latest.get(key);
    if (
      previous === undefined ||
      entry.settledAtMs > previous.settledAtMs ||
      (entry.settledAtMs === previous.settledAtMs && compareEntry(previous, entry) < 0)
    )
      latest.set(key, entry);
  }
  const acknowledged = new Set(inbox.acknowledged);
  // Select the latest before filtering acknowledgements: dismissing a re-settle
  // must never uncover an older, superseded notification for that thread.
  // An answer is not superseded: it stays until it is dismissed itself.
  const latestIds = new Set([...latest.values()].map((entry) => entry.id));
  return inbox.entries
    .filter(
      (entry) =>
        !acknowledged.has(entry.id) && (entry.answer !== undefined || latestIds.has(entry.id)),
    )
    .sort((a, b) => b.settledAtMs - a.settledAtMs || compareText(a.id, b.id));
}
