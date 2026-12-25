import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/**
 * Helpers shared by the remote delegation, peer monitor and remote admission
 * modules, which each used to carry their own copy.
 */

/**
 * How long a finished remote delegation row outlives its end before startup
 * recovery may delete it. The rows only serve replays of an already finished
 * request, so a month is far longer than any retry or reconciliation window
 * while still bounding what a long-lived server accumulates.
 */
export const TERMINAL_RETENTION = Duration.days(30);

/** The newest time, in epoch milliseconds, a finished row may carry and still be pruned. */
export const terminalRetentionCutoffMillis = Effect.map(
  Clock.currentTimeMillis,
  (now) => now - Duration.toMillis(TERMINAL_RETENTION),
);

/** The same cutoff as an ISO UTC string, for comparison with stored timestamps. */
export const terminalRetentionCutoff = Effect.map(terminalRetentionCutoffMillis, (millis) =>
  DateTime.formatIso(DateTime.makeUnsafe(millis)),
);

/** Rows removed by one transaction while pruning, so a large backlog never holds the writer. */
export const PRUNE_BATCH_SIZE = 200;

/** Statuses after which a run or task never moves again. */
const TERMINAL_STATUSES = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
] as const;

export const isTerminalStatus = (status: string): boolean =>
  (TERMINAL_STATUSES as ReadonlyArray<string>).includes(status);

const BACKOFF_BASE = Duration.seconds(2);
const BACKOFF_CAP = Duration.minutes(5);

/** Retry delays double from two seconds to five minutes, starting at attempt one. */
export const backoffDelayMillis = (failures: number, jitter: number): number =>
  Math.min(
    Duration.toMillis(BACKOFF_CAP),
    Duration.toMillis(BACKOFF_BASE) * 2 ** (failures - 1) * jitter,
  );

const MAX_LINKED_READ_PAGES = 100;
const MAX_LINKED_READ_RECORDS = 5_000;

/** Bound one sequential scan, including any speculative reads it uses. */
export function limitLinkedReads<Input, Page, E, R>(
  read: (input: Input) => Effect.Effect<Page, E, R>,
  records: (page: Page) => number,
) {
  let pagesLeft = MAX_LINKED_READ_PAGES;
  let recordsLeft = MAX_LINKED_READ_RECORDS;
  return (input: Input): Effect.Effect<Page | undefined, E, R> =>
    Effect.suspend(() => {
      if (pagesLeft === 0 || recordsLeft <= 0) return Effect.undefined;
      pagesLeft--;
      return read(input).pipe(
        Effect.map((page) => {
          recordsLeft -= records(page);
          return recordsLeft < 0 ? undefined : page;
        }),
      );
    });
}

export const incompleteLinkedProjects =
  "The linked project list could not be read completely. Choose a project by ID.";

interface LinkedProjectPage<Project> {
  readonly projects: ReadonlyArray<Project>;
  readonly nextCursor: number | null;
}

/** A complete scan is required to prove that a project is missing or unique. */
export const scanLinkedProjects = Effect.fn("LinkedProjects.scan")(function* <Project, Match, E, R>(
  read: (cursor: number) => Effect.Effect<LinkedProjectPage<Project>, E, R>,
  match: (project: Project) => Match | undefined,
  firstMatch = false,
): Effect.fn.Return<ReadonlyArray<Match> | undefined, E, R> {
  const matches: Match[] = [];
  const seen = new Set<number>();
  const readPage = limitLinkedReads(read, (page) => page.projects.length);
  let cursor: number | null = 0;
  while (cursor !== null) {
    if (seen.has(cursor)) return undefined;
    seen.add(cursor);
    const page: LinkedProjectPage<Project> | undefined = yield* readPage(cursor);
    if (page === undefined) return undefined;
    for (const project of page.projects) {
      const found = match(project);
      if (found === undefined) continue;
      matches.push(found);
      if (firstMatch) return matches;
    }
    cursor = page.nextCursor;
  }
  return matches;
});

/**
 * Canonical JSON: object keys sorted by UTF-16 code unit and undefined members
 * dropped. Persisted request fingerprints and digests depend on these exact bytes.
 */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  return JSON.stringify(value);
};

export const canonicalSendArguments = (encoded: Readonly<Record<string, unknown>>): string => {
  const { environmentId: _routing, ...args } = encoded;
  return canonicalJson(args);
};

const assertJson = (value: unknown): void => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (Array.isArray(value)) return value.forEach(assertJson);
  if (typeof value === "object") {
    for (const key of Object.keys(value)) assertJson((value as Record<string, unknown>)[key]);
    return;
  }
  throw new Error("Input must be JSON");
};

/** Canonical JSON for hashed bindings: rejects anything JSON cannot represent instead of dropping it. */
export const canonicalJsonStrict = (value: unknown): string => {
  assertJson(value);
  return canonicalJson(value);
};

/**
 * One mutual-exclusion lock per key. A key's lock exists only while someone
 * holds or awaits it, so a long-lived server does not accumulate one per key
 * it has ever seen.
 */
export const makeKeyedLock = <Key>() => {
  const entries = new Map<Key, { readonly lock: Semaphore.Semaphore; users: number }>();
  const locked = <A, E, R>(key: Key, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        let entry = entries.get(key);
        if (entry === undefined) {
          entry = { lock: Semaphore.makeUnsafe(1), users: 0 };
          entries.set(key, entry);
        }
        entry.users += 1;
        return entry;
      }),
      (entry) => entry.lock.withPermits(1)(effect),
      (entry) =>
        Effect.sync(() => {
          entry.users -= 1;
          if (entry.users === 0 && entries.get(key) === entry) entries.delete(key);
        }),
    );
  return { locked, size: () => entries.size };
};
