import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  RecentlySettledTraySnapshot,
  SETTLEMENT_JOURNAL_BLOCKER_CODE_MAX_LENGTH,
  SETTLEMENT_JOURNAL_MAX_BLOCKER_CODES,
  SETTLEMENT_JOURNAL_REASON_MAX_LENGTH,
  SETTLEMENT_JOURNAL_RETENTION_MS,
  SETTLEMENT_TRAY_CAPABILITY,
  SETTLEMENT_TRAY_MAX_ITEMS,
  SettlementActor,
  SettlementAttempt,
  SettlementJournalEntry,
  SettlementOutcome,
  SettlementPath,
  SettlementTrayCapability,
  isSettlementStateOutcome,
} from "./settlementJournal.ts";

const decodeCapability = Schema.decodeUnknownSync(SettlementTrayCapability);
const decodeActor = Schema.decodeUnknownSync(SettlementActor);
const decodeAttempt = Schema.decodeUnknownSync(SettlementAttempt);
const decodeEntry = Schema.decodeUnknownSync(SettlementJournalEntry);
const decodeTray = Schema.decodeUnknownSync(RecentlySettledTraySnapshot);
const encodeTray = Schema.encodeSync(RecentlySettledTraySnapshot);

const DAY_MS = 24 * 60 * 60 * 1000;
const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const T0 = Date.parse("2026-12-01T00:00:00.000Z");

const attempt = {
  threadId: "thread-a",
  path: "direct_tool",
  actor: { _tag: "agent", actorThreadId: "thread-a", clientRequestId: "settle-1" },
  outcome: "settled",
  blockerCodes: [],
  reason: null,
};
const entry = {
  ...attempt,
  id: "sje_000000000001",
  createdAt: at(T0),
  retentionExpiresAt: at(T0 + SETTLEMENT_JOURNAL_RETENTION_MS),
};
const item = (threadId: string, entryId: string, settledAtMs: number) => ({
  threadId,
  entryId,
  path: "ui_action",
  actor: { _tag: "owner" },
  reason: null,
  settledAt: at(settledAtMs),
  retentionExpiresAt: at(settledAtMs + SETTLEMENT_JOURNAL_RETENTION_MS),
});
const tray = (items: ReadonlyArray<ReturnType<typeof item>>, extra: object = {}) => ({
  schemaVersion: SETTLEMENT_TRAY_CAPABILITY.schemaVersion,
  generatedAt: at(T0 + DAY_MS),
  total: items.length,
  items,
  truncated: false,
  ...extra,
});

describe("settlement journal contract", () => {
  it("names the tray capability version and a thirty-day retention", () => {
    expect(decodeCapability({ schemaVersion: "t3.settlement-tray/v1" })).toEqual({
      schemaVersion: "t3.settlement-tray/v1",
    });
    expect(() => decodeCapability({ schemaVersion: "t3.settlement-tray/v2" })).toThrow();
    expect(SETTLEMENT_JOURNAL_RETENTION_MS).toBe(30 * DAY_MS);
  });

  it("closes the five dispatch paths and four outcomes", () => {
    expect(SettlementPath.literals).toEqual([
      "direct_tool",
      "organize_tool",
      "ui_action",
      "deferred_turn_end",
      "bulk_settle",
    ]);
    expect(SettlementOutcome.literals).toEqual(["settled", "refused", "cancelled", "reopened"]);
    expect(SettlementOutcome.literals.filter(isSettlementStateOutcome)).toEqual([
      "settled",
      "reopened",
    ]);
  });

  it("accepts every attributed attempt and trims its strings", () => {
    for (const path of SettlementPath.literals) {
      for (const outcome of SettlementOutcome.literals) {
        for (const _tag of ["owner", "agent", "system_recovery"] as const) {
          const decoded = decodeAttempt({
            ...attempt,
            path,
            outcome,
            actor: { _tag },
            reason: outcome === "refused" ? "An active run" : null,
          });
          expect(decoded.path).toBe(path);
          expect(decoded.actor).toEqual({ _tag });
        }
      }
    }
    expect(decodeAttempt({ ...attempt, threadId: " thread-a ", reason: "  done  " })).toMatchObject(
      { threadId: "thread-a", reason: "done" },
    );
  });

  it("refuses anonymous or unattributed attempts", () => {
    const { path: _path, ...noPath } = attempt;
    const { actor: _actor, ...noActor } = attempt;
    const { outcome: _outcome, ...noOutcome } = attempt;
    for (const invalid of [
      noPath,
      noActor,
      noOutcome,
      { ...attempt, path: "" },
      { ...attempt, path: "mcp_tool" },
      { ...attempt, outcome: "requested" },
      { ...attempt, actor: {} },
      { ...attempt, actor: { _tag: "anonymous" } },
      { ...attempt, actor: { _tag: "agent", actorThreadId: "  " } },
      { ...attempt, actor: { _tag: "agent", clientRequestId: "" } },
      { ...attempt, threadId: "" },
      { ...attempt, blockerCodes: undefined },
    ]) {
      expect(() => decodeAttempt(invalid)).toThrow();
    }
  });

  it("requires a refusal to say why and keeps blocker codes unique and bounded", () => {
    expect(() => decodeAttempt({ ...attempt, outcome: "refused" })).toThrow(/must say why/);
    expect(
      decodeAttempt({ ...attempt, outcome: "refused", blockerCodes: ["active_run"] }),
    ).toMatchObject({ blockerCodes: ["active_run"] });
    expect(decodeAttempt({ ...attempt, outcome: "refused", reason: "Not yours" })).toMatchObject({
      reason: "Not yours",
    });
    // A forced settle may record the blockers it overrode; a cancellation may record none.
    expect(decodeAttempt({ ...attempt, blockerCodes: ["pr_watch"] }).blockerCodes).toEqual([
      "pr_watch",
    ]);
    expect(decodeAttempt({ ...attempt, outcome: "cancelled" }).outcome).toBe("cancelled");
    expect(() => decodeAttempt({ ...attempt, blockerCodes: ["a", "a"] })).toThrow(/unique/);
    expect(() => decodeAttempt({ ...attempt, blockerCodes: [" "] })).toThrow();
    expect(() =>
      decodeAttempt({
        ...attempt,
        blockerCodes: ["x".repeat(SETTLEMENT_JOURNAL_BLOCKER_CODE_MAX_LENGTH + 1)],
      }),
    ).toThrow();
    expect(() =>
      decodeAttempt({
        ...attempt,
        blockerCodes: Array.from(
          { length: SETTLEMENT_JOURNAL_MAX_BLOCKER_CODES + 1 },
          (_, index) => `code-${index}`,
        ),
      }),
    ).toThrow();
    expect(() =>
      decodeAttempt({ ...attempt, reason: "x".repeat(SETTLEMENT_JOURNAL_REASON_MAX_LENGTH + 1) }),
    ).toThrow();
    expect(() => decodeAttempt({ ...attempt, reason: "" })).toThrow();
  });

  it("decodes each actor with optional attribution keys only", () => {
    expect(decodeActor({ _tag: "system_recovery" })).toEqual({ _tag: "system_recovery" });
    expect(decodeActor({ _tag: "owner", clientRequestId: "ui-1" })).toEqual({
      _tag: "owner",
      clientRequestId: "ui-1",
    });
    expect(() => decodeActor({ _tag: "owner", actorThreadId: null })).toThrow();
  });

  it("holds an entry to exactly thirty days of retention from a parseable time", () => {
    expect(decodeEntry(entry)).toMatchObject({ id: "sje_000000000001", outcome: "settled" });
    expect(() =>
      decodeEntry({ ...entry, retentionExpiresAt: at(T0 + SETTLEMENT_JOURNAL_RETENTION_MS - 1) }),
    ).toThrow(/thirty days/);
    expect(() =>
      decodeEntry({ ...entry, retentionExpiresAt: at(T0 + SETTLEMENT_JOURNAL_RETENTION_MS + 1) }),
    ).toThrow(/thirty days/);
    expect(() => decodeEntry({ ...entry, createdAt: "yesterday" })).toThrow(/ISO/);
    expect(() => decodeEntry({ ...entry, id: "" })).toThrow();
    expect(() => decodeEntry({ ...entry, outcome: "refused" })).toThrow(/must say why/);
  });

  it("accepts a coherent tray and survives the wire", () => {
    const snapshot = tray([
      item("thread-b", "sje_000000000003", T0 + 2_000),
      item("thread-c", "sje_000000000002", T0 + 1_000),
      item("thread-a", "sje_000000000001", T0 + 1_000),
    ]);
    const decoded = decodeTray(snapshot);
    expect(decodeTray(JSON.parse(JSON.stringify(encodeTray(decoded))))).toEqual(decoded);
    expect(decodeTray(tray([]))).toMatchObject({ total: 0, items: [], truncated: false });
  });

  it("refuses an incoherent tray", () => {
    const newer = item("thread-b", "sje_000000000002", T0 + 2_000);
    const older = item("thread-a", "sje_000000000001", T0 + 1_000);
    const sameTimeLower = item("thread-c", "sje_000000000001", T0 + 2_000);
    const cases: ReadonlyArray<readonly [RegExp, unknown]> = [
      [/newest first/, tray([older, newer])],
      [/newest first/, tray([sameTimeLower, newer])],
      [/at most once/, tray([newer, { ...newer, entryId: "sje_000000000001" }])],
      [/up to the cap/, tray([newer], { total: 0 })],
      [/Truncation/, tray([newer], { truncated: true })],
      [/retention window/, tray([older], { generatedAt: older.retentionExpiresAt })],
      [/thirty days/, tray([{ ...older, retentionExpiresAt: at(T0 + 40 * DAY_MS) }])],
      [/ISO/, tray([older], { generatedAt: "now" })],
    ];
    for (const [message, snapshot] of cases) {
      expect(() => decodeTray(snapshot), String(message)).toThrow(message);
    }
    expect(() => decodeTray({ ...tray([]), schemaVersion: "t3.settlement-tray/v0" })).toThrow();
  });

  it("caps the list and reports truncation against the uncapped total", () => {
    const items = Array.from({ length: SETTLEMENT_TRAY_MAX_ITEMS }, (_, index) =>
      item(
        `thread-${index}`,
        `sje_${String(SETTLEMENT_TRAY_MAX_ITEMS - index).padStart(12, "0")}`,
        T0 + (SETTLEMENT_TRAY_MAX_ITEMS - index),
      ),
    );
    expect(
      decodeTray(tray(items, { total: SETTLEMENT_TRAY_MAX_ITEMS + 5, truncated: true })),
    ).toMatchObject({ total: SETTLEMENT_TRAY_MAX_ITEMS + 5, truncated: true });
    expect(() =>
      decodeTray(
        tray([...items, item("thread-extra", "sje_000000000000", T0)], {
          total: SETTLEMENT_TRAY_MAX_ITEMS + 1,
          truncated: true,
        }),
      ),
    ).toThrow();
  });
});
