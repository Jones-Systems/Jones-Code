import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type RecentlySettledTraySnapshot,
  SETTLEMENT_JOURNAL_RETENTION_MS,
  SettlementAttempt,
  type SettlementJournalEntry,
  SettlementJournalEntryId,
} from "@t3tools/contracts/jones/settlementJournal";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * The append-only settlement journal behind the "Recently settled" tray. This module holds the
 * service tag and the rules both implementations share; SettlementJournalMemory.ts and
 * SettlementJournalSqlite.ts implement it. Nothing provides the service or records entries yet.
 */

export class SettlementJournalInvalidAttempt extends Schema.TaggedError<SettlementJournalInvalidAttempt>()(
  "SettlementJournalInvalidAttempt",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "A settlement attempt must name its thread, dispatch path, actor and outcome, and a refusal must say why.";
  }
}

const RequestMismatch = Schema.Literals(["outcome", "path", "actor"]);
export type RequestMismatch = typeof RequestMismatch.Type;

/** A client request id already recorded on the thread for a different attempt. Nothing is written. */
export class SettlementJournalRequestConflict extends Schema.TaggedError<SettlementJournalRequestConflict>()(
  "SettlementJournalRequestConflict",
  {
    threadId: ThreadId,
    existingEntryId: SettlementJournalEntryId,
    mismatch: RequestMismatch,
  },
) {
  static fromEntry(
    existing: SettlementJournalEntry,
    mismatch: RequestMismatch,
  ): SettlementJournalRequestConflict {
    return new SettlementJournalRequestConflict({
      threadId: existing.threadId,
      existingEntryId: existing.id,
      mismatch,
    });
  }

  override get message(): string {
    return `This client request id is already recorded on thread ${this.threadId} with a different ${this.mismatch}. Use a new client request id for a new attempt.`;
  }
}

export class SettlementJournalStoreError extends Schema.TaggedError<SettlementJournalStoreError>()(
  "SettlementJournalStoreError",
  { operation: Schema.Literals(["record", "history", "tray"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `The settlement journal could not complete its ${this.operation} operation.`;
  }
}

export class SettlementJournal extends Context.Service<
  SettlementJournal,
  {
    /**
     * Appends one entry for the attempt, or returns the entry already recorded for its client
     * request id on that thread. A different attempt under that id fails and writes nothing.
     */
    readonly record: (
      attempt: SettlementAttempt,
    ) => Effect.Effect<
      SettlementJournalEntry,
      | SettlementJournalInvalidAttempt
      | SettlementJournalRequestConflict
      | SettlementJournalStoreError
    >;
    /** Every entry for the thread, oldest first. */
    readonly history: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<SettlementJournalEntry>, SettlementJournalStoreError>;
    /** The tray as of the current clock. */
    readonly recentlySettledTray: Effect.Effect<
      RecentlySettledTraySnapshot,
      SettlementJournalStoreError
    >;
  }
>()("t3/jones/settlementJournal/SettlementJournal") {}

const decodeAttemptEffect = Schema.decodeUnknownEffect(SettlementAttempt);

/** Checks the attempt at runtime too, so an unattributed one fails closed whatever its static type. */
export const decodeAttempt = (input: unknown) =>
  decodeAttemptEffect(input).pipe(
    Effect.mapError((cause) => new SettlementJournalInvalidAttempt({ cause })),
  );

export const requestKey = (attempt: SettlementAttempt): string | null =>
  attempt.actor.clientRequestId === undefined
    ? null
    : `${attempt.threadId}\u0000${attempt.actor.clientRequestId}`;

/**
 * How a repeated request differs from its recorded entry, or null for a true retry. Blocker codes
 * and the reason may differ between retries; the first recorded entry stands.
 */
export const requestMismatch = (
  existing: SettlementJournalEntry,
  attempt: SettlementAttempt,
): RequestMismatch | null => {
  if (existing.outcome !== attempt.outcome) return "outcome";
  if (existing.path !== attempt.path) return "path";
  return existing.actor._tag !== attempt.actor._tag ||
    existing.actor.actorThreadId !== attempt.actor.actorThreadId
    ? "actor"
    : null;
};

/** The journal's wire form of an instant: UTC, millisecond precision, fixed width. */
export const isoAt = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** Sequences start at 1. The padding keeps id order equal to append order. */
const entryIdFor = (sequence: number): SettlementJournalEntryId =>
  SettlementJournalEntryId.make(`sje_${sequence.toString().padStart(12, "0")}`);

/**
 * An entry is never recorded before the one appended ahead of it. A clock that steps back records
 * the previous entry's instant, so recording time, append order and id order always agree.
 */
export const appendedAtMs = (previousCreatedAt: string | null, nowMs: number): number =>
  previousCreatedAt === null ? nowMs : Math.max(Date.parse(previousCreatedAt), nowMs);

const freezeEntry = (entry: SettlementJournalEntry): SettlementJournalEntry => {
  Object.freeze(entry.actor);
  Object.freeze(entry.blockerCodes);
  return Object.freeze(entry);
};

export const makeEntry = (
  sequence: number,
  attempt: SettlementAttempt,
  createdAtMs: number,
): SettlementJournalEntry =>
  freezeEntry({
    id: entryIdFor(sequence),
    threadId: attempt.threadId,
    path: attempt.path,
    actor: { ...attempt.actor },
    outcome: attempt.outcome,
    blockerCodes: [...attempt.blockerCodes],
    reason: attempt.reason,
    createdAt: isoAt(createdAtMs),
    retentionExpiresAt: isoAt(createdAtMs + SETTLEMENT_JOURNAL_RETENTION_MS),
  });
