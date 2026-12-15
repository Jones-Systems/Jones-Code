import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";

/**
 * The server-owned settlement journal and its "Recently settled" tray. Every settle attempt, from
 * any dispatch site, appends one attributed entry, and no entry is ever rewritten. The tray lists
 * the threads whose latest settle or reopen is a settle still inside its retention window.
 * Nothing records entries, advertises the capability or serves the tray yet.
 */
export const SETTLEMENT_TRAY_CAPABILITY = { schemaVersion: "t3.settlement-tray/v1" } as const;
export const SettlementTrayCapability = Schema.Struct({
  schemaVersion: Schema.Literal(SETTLEMENT_TRAY_CAPABILITY.schemaVersion),
});

/** An entry keeps its thread in the tray for thirty days after it was recorded. */
export const SETTLEMENT_JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const SETTLEMENT_TRAY_MAX_ITEMS = 100;
export const SETTLEMENT_JOURNAL_MAX_BLOCKER_CODES = 32;
export const SETTLEMENT_JOURNAL_BLOCKER_CODE_MAX_LENGTH = 64;
export const SETTLEMENT_JOURNAL_REASON_MAX_LENGTH = 500;

/** Where a settle was dispatched from. Closed: a new site needs a new schema version. */
export const SettlementPath = Schema.Literals([
  // An agent's own settle tool call.
  "direct_tool",
  // The organize tool settling this or another thread.
  "organize_tool",
  // A settle the owner chose in a client.
  "ui_action",
  // A settle requested during a turn and carried out when that turn ended.
  "deferred_turn_end",
  // One request settling several threads.
  "bulk_settle",
]);
export type SettlementPath = typeof SettlementPath.Type;

/**
 * `settled` and `reopened` change whether the thread is settled. A refused or cancelled attempt
 * changes nothing, but it is recorded all the same.
 */
export const SettlementOutcome = Schema.Literals(["settled", "refused", "cancelled", "reopened"]);
export type SettlementOutcome = typeof SettlementOutcome.Type;

export const isSettlementStateOutcome = (
  outcome: SettlementOutcome,
): outcome is "settled" | "reopened" => outcome === "settled" || outcome === "reopened";

/** Assigned by the journal in append order, so ids sort in the order entries were recorded. */
export const SettlementJournalEntryId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("SettlementJournalEntryId"),
);
export type SettlementJournalEntryId = typeof SettlementJournalEntryId.Type;

export const SettlementClientRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

const actorFields = {
  /** The thread whose agent or session acted, when known. */
  actorThreadId: Schema.optionalKey(ThreadId),
  /** The caller's retry key. A repeat on the same thread returns the entry first recorded for it. */
  clientRequestId: Schema.optionalKey(SettlementClientRequestId),
} as const;

/** Who asked for the settle. Every entry names one: the journal holds no anonymous attempts. */
export const SettlementActor = Schema.Union([
  Schema.TaggedStruct("owner", actorFields),
  Schema.TaggedStruct("agent", actorFields),
  Schema.TaggedStruct("system_recovery", actorFields),
]);
export type SettlementActor = typeof SettlementActor.Type;

const BlockerCode = TrimmedNonEmptyString.check(
  Schema.isMaxLength(SETTLEMENT_JOURNAL_BLOCKER_CODE_MAX_LENGTH),
);
const Reason = TrimmedNonEmptyString.check(
  Schema.isMaxLength(SETTLEMENT_JOURNAL_REASON_MAX_LENGTH),
);

const attemptFields = {
  threadId: ThreadId,
  path: SettlementPath,
  actor: SettlementActor,
  outcome: SettlementOutcome,
  /** What blocked the settle, most important first. A forced settle may list what it overrode. */
  blockerCodes: Schema.Array(BlockerCode).check(
    Schema.isMaxLength(SETTLEMENT_JOURNAL_MAX_BLOCKER_CODES),
  ),
  reason: Schema.NullOr(Reason),
} as const;

const attemptIssue = (attempt: {
  readonly outcome: SettlementOutcome;
  readonly blockerCodes: ReadonlyArray<string>;
  readonly reason: string | null;
}): true | string => {
  if (new Set(attempt.blockerCodes).size !== attempt.blockerCodes.length) {
    return "Blocker codes must be unique.";
  }
  return attempt.outcome === "refused" &&
    attempt.blockerCodes.length === 0 &&
    attempt.reason === null
    ? "A refused attempt must say why, with a blocker code or a reason."
    : true;
};

const parsedTime = (value: string): number | null => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

const retentionIssue = (start: string, end: string, what: string): true | string => {
  const startMs = parsedTime(start);
  const endMs = parsedTime(end);
  if (startMs === null || endMs === null) return `${what} times must be ISO date-times.`;
  return endMs - startMs === SETTLEMENT_JOURNAL_RETENTION_MS
    ? true
    : `${what} retention must end thirty days after it was recorded.`;
};

/** One settle attempt as a dispatch site reports it, before the journal assigns id and times. */
export const SettlementAttempt = Schema.Struct(attemptFields).check(
  Schema.makeFilter((attempt) => attemptIssue(attempt)),
);
export type SettlementAttempt = typeof SettlementAttempt.Type;

/** One recorded attempt. Append-only: a later reopen is a new entry, never an edit of this one. */
export const SettlementJournalEntry = Schema.Struct({
  id: SettlementJournalEntryId,
  ...attemptFields,
  createdAt: IsoDateTime,
  retentionExpiresAt: IsoDateTime,
}).check(
  Schema.makeFilter((entry) => {
    const issue = attemptIssue(entry);
    return issue === true
      ? retentionIssue(entry.createdAt, entry.retentionExpiresAt, "An entry's")
      : issue;
  }),
);
export type SettlementJournalEntry = typeof SettlementJournalEntry.Type;

/** A thread in the tray, described by the settle entry that put it there. */
export const RecentlySettledTrayItem = Schema.Struct({
  threadId: ThreadId,
  entryId: SettlementJournalEntryId,
  path: SettlementPath,
  actor: SettlementActor,
  reason: Schema.NullOr(Reason),
  settledAt: IsoDateTime,
  /** When the thread leaves the tray unless it is settled again. */
  retentionExpiresAt: IsoDateTime,
});
export type RecentlySettledTrayItem = typeof RecentlySettledTrayItem.Type;

export const RecentlySettledTraySnapshot = Schema.Struct({
  schemaVersion: SettlementTrayCapability.fields.schemaVersion,
  /** The instant the tray was computed for. */
  generatedAt: IsoDateTime,
  /** Every thread in the tray. Unlike the list, never capped. */
  total: NonNegativeInt,
  /** Newest settle first. Settles recorded in the same millisecond list the greater entry id first. */
  items: Schema.Array(RecentlySettledTrayItem).check(Schema.isMaxLength(SETTLEMENT_TRAY_MAX_ITEMS)),
  /** True exactly when threads in the tray are missing from the list. */
  truncated: Schema.Boolean,
}).check(
  Schema.makeFilter((tray) => {
    if (tray.items.length !== Math.min(tray.total, SETTLEMENT_TRAY_MAX_ITEMS)) {
      return "The list holds every thread in the tray up to the cap.";
    }
    if (tray.truncated !== tray.total > tray.items.length) {
      return "Truncation must match the threads beyond the list.";
    }
    const generatedAtMs = parsedTime(tray.generatedAt);
    if (generatedAtMs === null) return "The tray time must be an ISO date-time.";
    const threads = new Set<string>();
    let previous: { readonly settledAtMs: number; readonly entryId: string } | null = null;
    for (const item of tray.items) {
      const retention = retentionIssue(item.settledAt, item.retentionExpiresAt, "A tray item's");
      if (retention !== true) return retention;
      if (Date.parse(item.retentionExpiresAt) <= generatedAtMs) {
        return "A tray item must still be inside its retention window.";
      }
      if (threads.has(item.threadId)) return "A thread appears in the tray at most once.";
      threads.add(item.threadId);
      const settledAtMs = Date.parse(item.settledAt);
      if (
        previous !== null &&
        (settledAtMs > previous.settledAtMs ||
          (settledAtMs === previous.settledAtMs && item.entryId >= previous.entryId))
      ) {
        return "Tray items must be newest first, then by descending entry id.";
      }
      previous = { settledAtMs, entryId: item.entryId };
    }
    return true;
  }),
);
export type RecentlySettledTraySnapshot = typeof RecentlySettledTraySnapshot.Type;
