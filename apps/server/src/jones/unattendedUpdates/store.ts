// oxlint-disable effecttsgo/node-builtin-import -- This private record shares the updater's ordinary-UID journal primitives.
import * as NodePath from "node:path";
import {
  UnattendedUpdatesStatus,
  type UnattendedUpdateAttempt,
  type UnattendedUpdatesSettings,
} from "@t3tools/contracts/jones/unattendedUpdates";
import {
  ownedDirectory,
  readPrivateJson,
  replacePrivateJson,
} from "@t3tools/shared/jones/privateJournal";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { OvernightWindow } from "./window.ts";

/**
 * What unattended installs have done on this host. It lives beside the updater's own records, not
 * in the database: a rolled-back update restores the database, and that must not forget an attempt.
 */
const UnattendedRecord = Schema.Struct({
  schema: Schema.Literal(1),
  ...UnattendedUpdatesStatus.fields,
  /** The build running here and when this host first ran it, which dates the last install. */
  installed: Schema.optionalKey(Schema.Struct({ version: Schema.String, since: Schema.String })),
  /** The last stage an overnight pass selected itself. Every other one is someone's choice. */
  ownStage: Schema.optionalKey(Schema.String),
});
type UnattendedRecord = typeof UnattendedRecord.Type;

const decodeRecord = Schema.decodeUnknownSync(UnattendedRecord);
const RECORD_LIMIT = 64 * 1024;
const MAX_ATTEMPTS = 20;
const MAX_SKIPS = 20;
/** A reason that still holds is written again only this often. */
const SKIP_REFRESH_MS = 5 * 60_000;

export const unattendedRecordFile = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", "jones-unattended", "state.json");

/** Null when nothing was recorded. An unreadable record throws instead of reading as empty. */
export async function readUnattendedRecord(baseDir: string): Promise<UnattendedRecord | null> {
  const raw = await readPrivateJson(unattendedRecordFile(baseDir), RECORD_LIMIT);
  return raw === null ? null : decodeRecord(raw);
}

class UnattendedRecordError extends Schema.TaggedError<UnattendedRecordError>()(
  "UnattendedRecordError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "The unattended update record could not be read or saved.";
  }
}

/** One read or edit of the record as an Effect. */
export const withRecord = <A>(work: () => Promise<A>): Effect.Effect<A, UnattendedRecordError> =>
  Effect.tryPromise({ try: work, catch: (cause) => new UnattendedRecordError({ cause }) });

const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const epoch = (value: string | undefined) =>
  value === undefined
    ? null
    : Option.getOrNull(Option.map(DateTime.make(value), DateTime.toEpochMillis));
const bounded = (reason: string) => reason.slice(0, 600);

export interface UnattendedStore {
  readonly read: () => Promise<UnattendedRecord>;
  /** Saves the setting as this host sees it, for a reader that has no live server. */
  readonly noteSettings: (settings: UnattendedUpdatesSettings) => Promise<void>;
  /**
   * Dates the running build and settles an attempt a restart ended. Returns when this host first
   * ran this build, in epoch milliseconds.
   */
  readonly noteInstalled: (
    build: { readonly version: string; readonly sourceSha: string | undefined },
    now: number,
  ) => Promise<number | null>;
  readonly noteSkip: (
    window: OvernightWindow,
    skip: { readonly code: string; readonly reason: string },
    now: number,
  ) => Promise<void>;
  /** Marks a stage as the overnight pass's own, so a later pass may replace it. */
  readonly noteOwnStage: (stagedHandle: string) => Promise<void>;
  /** False when this build already had its attempt. The record is durable before this returns. */
  readonly beginAttempt: (sourceSha: string, now: number) => Promise<boolean>;
  readonly finishAttempt: (
    sourceSha: string,
    outcome: UnattendedUpdateAttempt["outcome"],
    reason: string,
  ) => Promise<void>;
}

export function createUnattendedStore(
  baseDir: string,
  defaults: UnattendedUpdatesSettings,
): UnattendedStore {
  const file = unattendedRecordFile(baseDir);
  const empty: UnattendedRecord = { schema: 1, ...defaults, attempts: [] };
  const read = async () => (await readUnattendedRecord(baseDir)) ?? empty;
  // One server owns this record; its own edits still must not overlap.
  let turn: Promise<unknown> = Promise.resolve();
  const edit = <A>(
    change: (record: UnattendedRecord) => { readonly next: UnattendedRecord; readonly result: A },
  ): Promise<A> => {
    const work = turn.then(async () => {
      const record = await read();
      const { next, result } = change(record);
      if (next !== record) {
        await ownedDirectory(NodePath.dirname(file));
        await replacePrivateJson(file, next, RECORD_LIMIT);
      }
      return result;
    });
    turn = work.catch(() => undefined);
    return work;
  };
  const attempted = (record: UnattendedRecord, sourceSha: string) =>
    record.attempts.some((attempt) => attempt.sourceSha === sourceSha);
  return {
    read,
    noteSettings: (settings) =>
      edit((record) => ({
        next:
          record.enabled === settings.enabled &&
          record.windowStart === settings.windowStart &&
          record.windowEnd === settings.windowEnd &&
          record.timeZone === settings.timeZone
            ? record
            : { ...record, ...settings },
        result: undefined,
      })),
    noteInstalled: (build, now) =>
      edit((record) => {
        const installed =
          record.installed?.version === build.version
            ? record.installed
            : { version: build.version, since: isoAt(now) };
        // An attempt still open when a server starts ended with that restart, one way or the other.
        const attempts = record.attempts.some(({ outcome }) => outcome === "started")
          ? record.attempts.map((attempt) =>
              attempt.outcome !== "started"
                ? attempt
                : attempt.sourceSha === build.sourceSha
                  ? { ...attempt, outcome: "installed" as const }
                  : {
                      ...attempt,
                      outcome: "not-installed" as const,
                      reason: "This computer came back on a different build.",
                    },
            )
          : record.attempts;
        return {
          next:
            installed === record.installed && attempts === record.attempts
              ? record
              : { ...record, installed, attempts },
          result: epoch(installed.since),
        };
      }),
    noteSkip: (window, skip, now) =>
      edit((record) => {
        const startsAt = isoAt(window.startsAt);
        const kept = record.window?.startsAt === startsAt ? record.window.skips : [];
        const prior = kept.find(({ code }) => code === skip.code);
        const last = epoch(prior?.lastAt);
        if (
          prior !== undefined &&
          kept.at(-1)?.code === skip.code &&
          last !== null &&
          now - last < SKIP_REFRESH_MS
        )
          return { next: record, result: undefined };
        const entry = {
          code: skip.code,
          reason: bounded(skip.reason),
          firstAt: prior?.firstAt ?? isoAt(now),
          lastAt: isoAt(now),
        };
        // The latest reason is last, so a reader sees what held at the end of the window.
        const skips = [...kept.filter(({ code }) => code !== skip.code), entry].slice(-MAX_SKIPS);
        return {
          next: { ...record, window: { startsAt, endsAt: isoAt(window.endsAt), skips } },
          result: undefined,
        };
      }),
    noteOwnStage: (ownStage) =>
      edit((record) => ({ next: { ...record, ownStage }, result: undefined })),
    beginAttempt: (sourceSha, now) =>
      edit((record) =>
        attempted(record, sourceSha)
          ? { next: record, result: false }
          : {
              next: {
                ...record,
                attempts: [
                  ...record.attempts,
                  { sourceSha, attemptedAt: isoAt(now), outcome: "started" as const },
                ].slice(-MAX_ATTEMPTS),
              },
              result: true,
            },
      ),
    finishAttempt: (sourceSha, outcome, reason) =>
      edit((record) => ({
        next: attempted(record, sourceSha)
          ? {
              ...record,
              attempts: record.attempts.map((attempt) =>
                attempt.sourceSha === sourceSha
                  ? { ...attempt, outcome, reason: bounded(reason) }
                  : attempt,
              ),
            }
          : record,
        result: undefined,
      })),
  };
}
