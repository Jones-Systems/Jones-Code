import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  RecentlySettledTraySnapshot,
  SETTLEMENT_JOURNAL_RETENTION_MS,
  SETTLEMENT_TRAY_MAX_ITEMS,
  type SettlementAttempt,
  type SettlementJournalEntry,
  type SettlementOutcome,
} from "@t3tools/contracts/jones/settlementJournal";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { isoAt, makeEntry } from "./SettlementJournal.ts";
import { projectRecentlySettledTray } from "./projectRecentlySettledTray.ts";

const decodeTray = Schema.decodeUnknownSync(RecentlySettledTraySnapshot);
const T0 = Date.parse("2026-12-01T00:00:00.000Z");

const attempt = (thread: string, outcome: SettlementOutcome): SettlementAttempt => ({
  threadId: ThreadId.make(thread),
  path: "ui_action",
  actor: { _tag: "owner" },
  outcome,
  blockerCodes: outcome === "refused" ? ["active_run"] : [],
  reason: null,
});

/** Entries in append order, each `[thread, outcome, offset from T0 in ms]`. */
const journal = (
  rows: ReadonlyArray<readonly [string, SettlementOutcome, number]>,
): Array<SettlementJournalEntry> =>
  rows.map(([thread, outcome, offsetMs], index) =>
    makeEntry(index + 1, attempt(thread, outcome), T0 + offsetMs),
  );

const threadsIn = (entries: ReadonlyArray<SettlementJournalEntry>, nowMs: number) =>
  projectRecentlySettledTray(entries, nowMs).items.map((item) => item.threadId);

describe("projectRecentlySettledTray", () => {
  it("lists settled threads newest first and describes the settle that put them there", () => {
    const entries = journal([
      ["a", "settled", 0],
      ["b", "settled", 10],
      ["c", "settled", 5],
    ]);
    const tray = projectRecentlySettledTray(entries, T0 + 20);
    expect(decodeTray(tray)).toEqual(tray);
    expect(tray.items.map((item) => item.threadId)).toEqual(["b", "c", "a"]);
    expect(tray.items[0]).toEqual({
      threadId: "b",
      entryId: "sje_000000000002",
      path: "ui_action",
      actor: { _tag: "owner" },
      reason: null,
      settledAt: isoAt(T0 + 10),
      retentionExpiresAt: isoAt(T0 + 10 + SETTLEMENT_JOURNAL_RETENTION_MS),
    });
    expect(tray).toMatchObject({
      schemaVersion: "t3.settlement-tray/v1",
      generatedAt: isoAt(T0 + 20),
      total: 3,
      truncated: false,
    });
  });

  it("breaks equal settle times by descending entry id", () => {
    const entries = journal([
      ["a", "settled", 7],
      ["b", "settled", 7],
      ["c", "settled", 7],
    ]);
    expect(threadsIn(entries, T0 + 7)).toEqual(["c", "b", "a"]);
    // Input order does not matter for display order; only for which entry is a thread's latest.
    expect(threadsIn([...entries].reverse(), T0 + 7)).toEqual(["c", "b", "a"]);
  });

  it("never lets a refused or cancelled attempt add or remove a thread", () => {
    expect(
      threadsIn(
        journal([
          ["a", "refused", 0],
          ["a", "cancelled", 1],
        ]),
        T0 + 2,
      ),
    ).toEqual([]);
    const settledThenRefused = journal([
      ["a", "settled", 0],
      ["a", "refused", 1],
      ["a", "cancelled", 2],
    ]);
    const tray = projectRecentlySettledTray(settledThenRefused, T0 + 3);
    expect(tray.items.map((item) => [item.threadId, item.entryId])).toEqual([
      ["a", "sje_000000000001"],
    ]);
  });

  it("drops a reopened thread, even within the same millisecond, until it is settled again", () => {
    expect(
      threadsIn(
        journal([
          ["a", "settled", 0],
          ["a", "reopened", 0],
          ["b", "settled", 0],
        ]),
        T0,
      ),
    ).toEqual(["b"]);
    const resettled = projectRecentlySettledTray(
      journal([
        ["a", "settled", 0],
        ["a", "reopened", 1],
        ["a", "settled", 2],
      ]),
      T0 + 3,
    );
    expect(resettled.items.map((item) => item.entryId)).toEqual(["sje_000000000003"]);
    expect(threadsIn(journal([["a", "reopened", 0]]), T0)).toEqual([]);
  });

  it("keeps a thread until the instant its retention ends", () => {
    const entries = journal([["a", "settled", 0]]);
    expect(threadsIn(entries, T0 + SETTLEMENT_JOURNAL_RETENTION_MS - 1)).toEqual(["a"]);
    expect(threadsIn(entries, T0 + SETTLEMENT_JOURNAL_RETENTION_MS)).toEqual([]);
    expect(threadsIn(entries, T0 + SETTLEMENT_JOURNAL_RETENTION_MS + 1)).toEqual([]);
    // An expired settle does not fall back to an earlier one.
    const twice = journal([
      ["a", "settled", 0],
      ["a", "settled", 1_000],
    ]);
    expect(threadsIn(twice, T0 + SETTLEMENT_JOURNAL_RETENTION_MS + 999)).toEqual(["a"]);
    expect(threadsIn(twice, T0 + SETTLEMENT_JOURNAL_RETENTION_MS + 1_000)).toEqual([]);
  });

  it("caps the list and counts every thread in the tray", () => {
    const count = SETTLEMENT_TRAY_MAX_ITEMS + 2;
    const entries = journal(
      Array.from({ length: count }, (_, index) => [`t${index}`, "settled", index] as const),
    );
    const tray = projectRecentlySettledTray(entries, T0 + count);
    expect(decodeTray(tray)).toEqual(tray);
    expect(tray.total).toBe(count);
    expect(tray.items).toHaveLength(SETTLEMENT_TRAY_MAX_ITEMS);
    expect(tray.truncated).toBe(true);
    expect(tray.items[0]?.threadId).toBe(`t${count - 1}`);
    expect(projectRecentlySettledTray([], T0)).toEqual({
      schemaVersion: "t3.settlement-tray/v1",
      generatedAt: isoAt(T0),
      total: 0,
      items: [],
      truncated: false,
    });
  });
});
