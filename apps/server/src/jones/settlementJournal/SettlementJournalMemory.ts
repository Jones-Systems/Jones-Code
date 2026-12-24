import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SettlementJournalEntry } from "@t3tools/contracts/jones/settlementJournal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  SettlementJournal,
  SettlementJournalRequestConflict,
  appendedAtMs,
  decodeAttempt,
  makeEntry,
  requestKey,
  requestMismatch,
} from "./SettlementJournal.ts";
import { projectRecentlySettledTray } from "./projectRecentlySettledTray.ts";

/**
 * The in-memory reference journal. Property tests hold the SQLite journal to it, so keep it a
 * direct statement of the rules rather than an optimised copy of the SQL.
 */
export const layer = Layer.sync(SettlementJournal, () => {
  const entries: Array<SettlementJournalEntry> = [];
  const byRequest = new Map<string, SettlementJournalEntry>();

  const record: SettlementJournal["Service"]["record"] = Effect.fn(
    "SettlementJournalMemory.record",
  )(function* (input) {
    const attempt = yield* decodeAttempt(input);
    const nowMs = yield* Clock.currentTimeMillis;
    // One synchronous step from the request lookup to the append: no fiber can interleave.
    return yield* Effect.suspend(() => {
      const key = requestKey(attempt);
      const existing = key === null ? undefined : byRequest.get(key);
      if (existing !== undefined) {
        const mismatch = requestMismatch(existing, attempt);
        return mismatch === null
          ? Effect.succeed(existing)
          : Effect.fail(SettlementJournalRequestConflict.fromEntry(existing, mismatch));
      }
      const entry = makeEntry(
        entries.length + 1,
        attempt,
        appendedAtMs(entries.at(-1)?.createdAt ?? null, nowMs),
      );
      entries.push(entry);
      if (key !== null) byRequest.set(key, entry);
      return Effect.succeed(entry);
    });
  });

  return SettlementJournal.of({
    record,
    history: Effect.fn("SettlementJournalMemory.history")((threadId: ThreadId) =>
      Effect.sync(() => entries.filter((entry) => entry.threadId === threadId)),
    ),
    recentlySettledTray: Effect.map(Clock.currentTimeMillis, (nowMs) =>
      projectRecentlySettledTray(entries, nowMs),
    ),
  });
});
