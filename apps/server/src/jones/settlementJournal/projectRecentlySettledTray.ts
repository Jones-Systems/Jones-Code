import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type RecentlySettledTrayItem,
  type RecentlySettledTraySnapshot,
  SETTLEMENT_TRAY_CAPABILITY,
  SETTLEMENT_TRAY_MAX_ITEMS,
  type SettlementJournalEntry,
  isSettlementStateOutcome,
} from "@t3tools/contracts/jones/settlementJournal";

import { isoAt } from "./SettlementJournal.ts";

const newestFirst = (left: RecentlySettledTrayItem, right: RecentlySettledTrayItem): number => {
  const byTime = Date.parse(right.settledAt) - Date.parse(left.settledAt);
  if (byTime !== 0) return byTime;
  return left.entryId < right.entryId ? 1 : left.entryId > right.entryId ? -1 : 0;
};

/**
 * The "Recently settled" tray at `nowMs`, from journal entries in append order. A thread is in the
 * tray when its latest settle or reopen is a settle whose retention ends after `nowMs`. Refused and
 * cancelled attempts change nothing, so they neither add a thread nor remove one.
 */
export const projectRecentlySettledTray = (
  entries: Iterable<SettlementJournalEntry>,
  nowMs: number,
): RecentlySettledTraySnapshot => {
  const latestStateChange = new Map<ThreadId, SettlementJournalEntry>();
  for (const entry of entries) {
    if (isSettlementStateOutcome(entry.outcome)) latestStateChange.set(entry.threadId, entry);
  }
  const items: Array<RecentlySettledTrayItem> = [];
  for (const entry of latestStateChange.values()) {
    if (entry.outcome !== "settled" || Date.parse(entry.retentionExpiresAt) <= nowMs) continue;
    items.push({
      threadId: entry.threadId,
      entryId: entry.id,
      path: entry.path,
      actor: entry.actor,
      reason: entry.reason,
      settledAt: entry.createdAt,
      retentionExpiresAt: entry.retentionExpiresAt,
    });
  }
  items.sort(newestFirst);
  return {
    schemaVersion: SETTLEMENT_TRAY_CAPABILITY.schemaVersion,
    generatedAt: isoAt(nowMs),
    total: items.length,
    items: items.slice(0, SETTLEMENT_TRAY_MAX_ITEMS),
    truncated: items.length > SETTLEMENT_TRAY_MAX_ITEMS,
  };
};
