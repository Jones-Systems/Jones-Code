import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  HISTORY_MIRROR_INVENTORY_ROUTE,
  HISTORY_MIRROR_LIMITS,
  HISTORY_MIRROR_QUERY_ROUTE,
  HISTORY_MIRROR_READER_TICKET_ROUTE,
  HISTORY_MIRROR_SYNC_ROUTE,
  HistoryMirrorCursor,
  HistoryMirrorError,
  HistoryMirrorInventoryResponse,
  type HistoryMirrorListQuery,
  type HistoryMirrorReadQuery,
  HistoryMirrorReaderTicketResponse,
  type HistoryMirrorRoute,
  type HistoryMirrorSearchQuery,
  type HistoryMirrorSubscription,
  type HistoryMirrorSubscriptionState,
  type HistoryMirrorSyncReport,
  HistoryMirrorSyncResponse,
  type HistoryMirrorTicketClaims,
  type SetHistoryMirrorSubscriptionInput,
  THREAD_HISTORY_MIRROR_VERSION,
} from "@t3tools/contracts/jones/historyMirror";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as Config from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { backgroundRead } from "../serverParallelism/readClassification.ts";
import {
  makeHistoryMirrorControl,
  type SubscriptionPatch,
  type SubscriptionRow,
} from "./controlStore.ts";
import { postPeer, type PeerPostOutcome } from "./peerHttp.ts";
import {
  failure,
  listFromReplica,
  type MirrorContext,
  readFromReplica,
  searchFromReplica,
} from "./reads.ts";
import { inventoryDigest } from "./sourceExport.ts";
import {
  Replica,
  ReplicaCorruptError,
  type ReplicaMeta,
  replicaPath,
  type Slices,
} from "./replica.ts";
import * as Signals from "./signals.ts";
import { recordSyncLine } from "./syncLog.ts";
import { SyncMeter } from "./syncMeter.ts";
import { decodeSyncResponse, nodeTurn } from "./syncResponse.ts";
import { decodeKey, mirrorKeyName, readerTicketName, verifyTicket } from "./tickets.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";
import { keepRunning } from "../liveness/keepRunning.ts";

export type MirrorOperation =
  | { readonly type: "list"; readonly input: HistoryMirrorListQuery }
  | { readonly type: "search"; readonly input: HistoryMirrorSearchQuery }
  | { readonly type: "read"; readonly input: HistoryMirrorReadQuery };

/** Offline backoff between attempts, in seconds. */
const OFFLINE_BACKOFF_SECONDS = [15, 30, 60, 120, 240, 300] as const;
const MAX_PAGES_PER_BURST = 100;
/**
 * A snapshot page is whole threads, so it asks for few: an older source knows no other way to keep
 * an answer small. A newer one also stops at `PAGE_BYTES`.
 */
const SNAPSHOT_THREADS_PER_PAGE = 10;
const PAGE_BYTES = 1024 * 1024;
/** Syncs the slowest recent one is picked from. */
const RECENT_SYNCS = 50;
/** Threads per targeted refetch; the sync request allows at most 50. */
const TARGETED_BATCH = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const INVENTORY_INTERVAL_MS = DAY_MS;
const WAKE_DEBOUNCE = Duration.seconds(2);
const MAX_IDLE = Duration.seconds(60);
const TICKET_REFRESH_MS = 12 * 60 * 60 * 1000;
const TICKET_MIN_REMAINING_MS = 24 * 60 * 60 * 1000;
const TICKET_RETRY_MS = 30 * 60 * 1000;
const PEER_TIMEOUT = Duration.seconds(60);

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const CursorState = Schema.Struct({
  mode: Schema.Literals(["snapshot", "delta"]),
  cursor: Schema.NullOr(HistoryMirrorCursor),
  since: Schema.NullOr(Schema.String),
  roundStartedAt: Schema.NullOr(Schema.String),
  lastInventoryAt: Schema.NullOr(Schema.String),
});
type CursorState = typeof CursorState.Type;
const CursorJson = Schema.fromJsonString(CursorState);
const decodeCursor = Schema.decodeUnknownOption(CursorJson);
const encodeCursor = Schema.encodeSync(CursorJson);
const INITIAL_CURSOR: CursorState = {
  mode: "snapshot",
  cursor: null,
  since: null,
  roundStartedAt: null,
  lastInventoryAt: null,
};

const CachedTicket = Schema.Struct({
  ticket: Schema.String,
  mirrorEnvironmentId: Schema.String,
  expiresAt: Schema.String,
  fetchedAt: Schema.String,
});
const CachedTicketJson = Schema.fromJsonString(CachedTicket);
const decodeCachedTicket = Schema.decodeUnknownOption(CachedTicketJson);
const encodeCachedTicket = Schema.encodeSync(CachedTicketJson);

/** A replica operation failed; `corrupt` means the file was replaced and its cursor reset. */
// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- legacy Jones error class predates schema tagged errors
export class ReplicaFailure extends Data.TaggedError("HistoryMirrorReplicaFailure")<{
  readonly corrupt: boolean;
  readonly cause: unknown;
}> {}

/** The copy was purged while its sync was under way, so the rest of that sync is dropped. */
class CopyPurged extends Schema.TaggedError<CopyPurged>()("HistoryMirrorCopyPurged", {}) {}

export type SyncOutcome =
  | "fresh"
  /** The round has more pages; the next burst continues it before it is reconciled. */
  | "syncing"
  | "disabled"
  | "offline_source"
  | "revoked"
  | "unsupported"
  | "error"
  | "purged";

export type QueryRefusal = {
  readonly status: number;
  readonly code:
    | "ticket_invalid"
    | "lease_expired"
    | "mirror_unavailable"
    | "thread_not_found"
    | "activity_unavailable"
    | "invalid_request";
  readonly message: string;
};

export class HistoryMirror extends Context.Service<
  HistoryMirror,
  {
    readonly listSubscriptions: Effect.Effect<
      ReadonlyArray<HistoryMirrorSubscription>,
      HistoryMirrorError
    >;
    readonly setSubscription: (
      input: SetHistoryMirrorSubscriptionInput,
    ) => Effect.Effect<HistoryMirrorSubscription, HistoryMirrorError>;
    /** One sync burst now; returns the subscription after it. */
    readonly syncNow: (
      source: EnvironmentId,
    ) => Effect.Effect<HistoryMirrorSubscription, HistoryMirrorError>;
    readonly syncOnce: (source: EnvironmentId) => Effect.Effect<SyncOutcome>;
    /** Deletes the replica file and the source's ticket key here. */
    readonly purge: (source: EnvironmentId, reason: string) => Effect.Effect<boolean>;
    readonly listRoutes: Effect.Effect<ReadonlyArray<HistoryMirrorRoute>, HistoryMirrorError>;
    readonly setRoute: (
      source: EnvironmentId,
      mirror: EnvironmentId | null,
      enabled: boolean,
    ) => Effect.Effect<HistoryMirrorRoute | null, HistoryMirrorError>;
    /** Reader side: fetches a fresh ticket from the source while it is reachable. */
    readonly refreshTicket: (source: EnvironmentId) => Effect.Effect<boolean>;
    /** Whether this environment can answer for `source` offline, locally or through a route. */
    readonly mirrorRead: (
      source: EnvironmentId,
      operation: MirrorOperation,
    ) => Effect.Effect<unknown, OrchestratorMcpFailure>;
    /** Mirror side: a third peer's read, after its ticket and the source's reader policy check. */
    readonly serveQuery: (
      source: EnvironmentId,
      ticket: string,
      operation: MirrorOperation,
    ) => Effect.Effect<unknown, QueryRefusal>;
    readonly wake: (source: EnvironmentId) => Effect.Effect<void>;
    /** The sync and reader-ticket workers; run scoped for the server's lifetime. */
    readonly run: Effect.Effect<never>;
  }
>()("t3/jones/historyMirror/HistoryMirror") {}

/** One sync's use of the peer and the copy. */
interface SyncSession {
  readonly source: EnvironmentId;
  readonly row: SubscriptionRow;
  readonly meter: SyncMeter;
  readonly post: <A>(
    route: string,
    body: unknown,
    schema: Schema.Decoder<A>,
  ) => Effect.Effect<PeerPostOutcome<A>, CopyPurged>;
  readonly postSync: (
    body: Record<string, unknown>,
  ) => Effect.Effect<PeerPostOutcome<HistoryMirrorSyncResponse>, CopyPurged>;
  readonly write: <A, E>(write: Effect.Effect<A, E>) => Effect.Effect<A, E | CopyPurged>;
  /** Runs sliced work on the copy, letting reads and everything else in between slices. */
  readonly inSlices: <A>(
    make: (replica: Replica) => Slices<A>,
  ) => Effect.Effect<A, ReplicaFailure | CopyPurged>;
}

const unavailable = (cause?: unknown) =>
  new HistoryMirrorError({
    reason: "unavailable",
    ...(cause instanceof Error ? { detail: cause.message.slice(0, 300) } : {}),
  });

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const addMillis = (iso: string, milliseconds: number) =>
  DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(iso), { milliseconds }));
const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* Config.ServerConfig;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const links = Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks.PeerLinks));
  const http = Option.getOrUndefined(yield* Effect.serviceOption(HttpClient.HttpClient));
  const signals = Option.getOrUndefined(yield* Effect.serviceOption(Signals.HistoryMirrorSignals));
  const control = makeHistoryMirrorControl(sql);
  const self = yield* environment.getEnvironmentId;
  const lock = yield* Semaphore.make(1);
  const replicas = new Map<string, Replica>();
  const wakeQueue = yield* Queue.sliding<EnvironmentId>(64);
  /** Held across one sync write or one whole purge; taken before `lock`, never inside it. */
  const writes = yield* Semaphore.make(1);
  const purges = new Map<string, number>();
  /** Held for one source's whole sync; taken before `writes`. A purge never waits for it. */
  const syncs = new Map<string, Semaphore.Semaphore>();
  const oneSyncAtATime = <A, E>(source: EnvironmentId, sync: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      let running = syncs.get(source);
      if (running === undefined) syncs.set(source, (running = Semaphore.makeUnsafe(1)));
      return running.withPermits(1)(sync);
    });
  /** Finished syncs by source, newest last. */
  const recentSyncs = new Map<string, ReadonlyArray<HistoryMirrorSyncReport>>();

  /**
   * How a sync that starts now writes its copy. A purge answers at once instead of waiting for
   * the source, so the writes left after it fail rather than put the copy back.
   */
  const copyWriter = (source: EnvironmentId) => {
    const started = purges.get(source);
    return <A, E>(write: Effect.Effect<A, E>): Effect.Effect<A, E | CopyPurged> =>
      writes.withPermits(1)(
        Effect.suspend((): Effect.Effect<A, E | CopyPurged> =>
          purges.get(source) === started ? write : Effect.fail(new CopyPurged()),
        ),
      );
  };

  /**
   * The replica is empty: the next sync copies everything, and until then there is no copy. If that
   * cannot be saved the file is closed again, so the next use finds it empty and retries; carrying
   * on would let the old cursor call an empty copy complete.
   */
  const resetCursor = (source: EnvironmentId, replica: Replica) =>
    control
      .patchSubscription(source, {
        cursorJson: null,
        sourceEpoch: null,
        lastSyncedAt: null,
        syncState: "idle",
      })
      .pipe(
        Effect.mapError((cause) => {
          replica.close();
          replicas.delete(source);
          return new ReplicaFailure({ corrupt: false, cause });
        }),
      );

  /** Whether the subscription is still on, read between pages so a disable stops a long round. */
  const stillEnabled = (source: EnvironmentId) =>
    control.getSubscription(source).pipe(
      backgroundRead,
      Effect.map((current) => current !== null && current.enabled === 1),
      Effect.orElseSucceed(() => false),
    );

  const openReplica = (source: EnvironmentId) =>
    Effect.try({
      try: () => {
        const { replica } = Replica.open(config.stateDir, source);
        replicas.set(source, replica);
        return replica;
      },
      catch: (cause) => new ReplicaFailure({ corrupt: false, cause }),
    });

  /** Runs inside `lock`. */
  const attempt = <A>(source: EnvironmentId, replica: Replica, run: () => A) =>
    Effect.try({
      try: run,
      catch: (error) =>
        new ReplicaFailure({ corrupt: error instanceof ReplicaCorruptError, cause: error }),
    }).pipe(
      Effect.catchIf(
        (error) => error.corrupt,
        (error) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("History mirror replica was corrupt; rebuilding it.");
            replicas.delete(source);
            yield* Effect.try({
              try: () => replica.destroy(),
              catch: (cause) => new ReplicaFailure({ corrupt: false, cause }),
            });
            yield* resetCursor(source, yield* openReplica(source));
            return yield* error;
          }),
      ),
    );

  /** Runs `use` against the source's replica; a corrupt file is replaced and its cursor reset. */
  const withReplica = <A>(
    source: EnvironmentId,
    use: (replica: Replica) => A,
    options?: { readonly create?: boolean },
  ): Effect.Effect<A | undefined, ReplicaFailure> =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        let replica = replicas.get(source);
        if (replica === undefined) {
          if (options?.create !== true && !Replica.exists(config.stateDir, source))
            return undefined;
          replica = yield* openReplica(source);
          // No page was ever applied to this file: it is new, or it replaced one that was lost,
          // corrupt or written by a newer server. The saved cursor describes that other file.
          const opened = replica;
          if (yield* attempt(source, opened, () => opened.meta().syncedAt === null))
            yield* resetCursor(source, opened);
        }
        const current = replica;
        return yield* attempt(source, current, () => use(current));
      }),
    );

  /**
   * Runs sliced work with the copy free between slices. Each slice is a write of its own, so a
   * purge ends the rest. One that finds another file than the first slice used fails too: a read
   * in between found that file corrupt and replaced it, and the cursor is reset.
   */
  const sliceRunner = (source: EnvironmentId, write: SyncSession["write"], meter: SyncMeter) => {
    let bound: Replica | undefined;
    const inSlices: SyncSession["inSlices"] = Effect.fnUntraced(function* <A>(
      make: (replica: Replica) => Slices<A>,
    ) {
      let slices: Slices<A> | undefined;
      while (true) {
        const step = yield* write(
          withReplica(
            source,
            (replica) => {
              bound ??= replica;
              if (replica !== bound) throw new Error("The history mirror copy was replaced.");
              const running = (slices ??= make(replica));
              return meter.block(() => running.next());
            },
            { create: true },
          ),
        );
        yield* nodeTurn;
        // `create` always finds or makes a copy.
        if (step!.done === true) return step!.value;
      }
    });
    /** Saves a cursor only while it still describes the file on disk; a reset waits for `lock`. */
    const saveCursor = (changes: SubscriptionPatch) =>
      write(
        lock.withPermits(1)(
          Effect.suspend((): Effect.Effect<void, SqlError.SqlError | ReplicaFailure> =>
            replicas.get(source) === bound
              ? control.patchSubscription(source, changes)
              : Effect.fail(
                  new ReplicaFailure({
                    corrupt: false,
                    cause: new Error("The history mirror copy was replaced."),
                  }),
                ),
          ),
        ),
      );
    return { inSlices, saveCursor };
  };

  const purge: HistoryMirror["Service"]["purge"] = Effect.fn("HistoryMirror.purge")(
    function* (source, reason) {
      purges.set(source, (purges.get(source) ?? 0) + 1);
      const deletion = yield* lock
        .withPermits(1)(
          Effect.try({
            try: () => {
              const open = replicas.get(source);
              replicas.delete(source);
              const present = open !== undefined || Replica.exists(config.stateDir, source);
              if (open !== undefined) open.destroy();
              else Replica.removeFiles(replicaPath(config.stateDir, source));
              return present;
            },
            catch: (cause) => new ReplicaFailure({ corrupt: false, cause }),
          }),
        )
        .pipe(Effect.result);
      yield* secrets.remove(mirrorKeyName(source)).pipe(Effect.ignore);
      yield* control
        .patchSubscription(source, {
          cursorJson: null,
          sourceEpoch: null,
          leaseExpiresAt: null,
          lastSyncedAt: null,
          evictedThreadCount: 0,
          lastError:
            deletion._tag === "Success"
              ? reason
              : "The copy could not be deleted from disk. It is no longer used.",
          syncState:
            reason === "grant_disabled" || reason === "session_revoked" ? "revoked" : "idle",
        })
        .pipe(Effect.ignore);
      if (deletion._tag === "Failure") {
        // The worker meets a file left behind again on its next pass; other sources still sync.
        yield* Effect.logWarning("History mirror copy could not be deleted").pipe(
          Effect.annotateLogs({ source, reason, error: String(deletion.failure.cause) }),
        );
        return false;
      }
      yield* Effect.logInfo("History mirror purged").pipe(Effect.annotateLogs({ source, reason }));
      return deletion.success;
    },
    (effect) => writes.withPermits(1)(effect),
  );

  const view = Effect.fn("HistoryMirror.view")(function* (stored: SubscriptionRow) {
    const source = stored.source_environment_id as EnvironmentId;
    const opened = yield* Effect.result(
      withReplica(source, (replica) => ({
        bytes: replica.fileBytes(),
        threads: replica.countThreads(),
      })),
    );
    const stats = opened._tag === "Success" ? opened.success : undefined;
    // Opening an empty or replaced file resets the row; a missing or unreadable one is no copy.
    const current =
      (yield* control.getSubscription(source).pipe(Effect.orElseSucceed(() => null))) ?? stored;
    const row =
      stats === undefined
        ? {
            ...current,
            sync_state: current.sync_state === "fresh" ? "idle" : current.sync_state,
            last_synced_at: null,
          }
        : current;
    const recent = recentSyncs.get(source) ?? [];
    const lastSync = recent.at(-1);
    return {
      sourceEnvironmentId: row.source_environment_id as EnvironmentId,
      enabled: row.enabled === 1,
      maxBytes: row.max_bytes,
      pollIntervalSeconds: row.poll_interval_seconds,
      lastSyncedAt: row.last_synced_at,
      lastAttemptAt: row.last_attempt_at,
      lastError: row.last_error,
      syncState: row.sync_state as HistoryMirrorSubscriptionState,
      grantRevision: row.grant_revision,
      leaseExpiresAt: row.lease_expires_at,
      evictedThreadCount: row.evicted_thread_count,
      storedBytes: stats?.bytes ?? 0,
      threadCount: stats?.threads ?? 0,
      ...(lastSync === undefined
        ? {}
        : {
            lastSync,
            slowestRecentSync: recent.reduce((slowest, sync) =>
              sync.durationMs > slowest.durationMs ? sync : slowest,
            ),
          }),
    } satisfies HistoryMirrorSubscription;
  });

  const listSubscriptions = control.listSubscriptions().pipe(
    Effect.flatMap((rows) => Effect.forEach(rows, view)),
    Effect.mapError(unavailable),
  );

  const setSubscription: HistoryMirror["Service"]["setSubscription"] = (input) =>
    control.setSubscription(input).pipe(
      Effect.tap((row) =>
        row.enabled === 1
          ? wake(input.sourceEnvironmentId)
          : purge(input.sourceEnvironmentId, "disabled"),
      ),
      Effect.flatMap(() => control.getSubscription(input.sourceEnvironmentId)),
      Effect.flatMap((row) => view(row!)),
      Effect.mapError(unavailable),
    );

  const storeKey = Effect.fn("HistoryMirror.storeKey")(function* (
    source: EnvironmentId,
    key: string,
  ) {
    const bytes = decodeKey(key);
    if (bytes === null) return;
    const current = yield* secrets
      .get(mirrorKeyName(source))
      .pipe(Effect.orElseSucceed(Option.none));
    if (current._tag === "Some" && Buffer.from(current.value).equals(Buffer.from(bytes))) return;
    yield* secrets.set(mirrorKeyName(source), bytes).pipe(Effect.ignore);
  });

  /** When the source's retention ends the copy here; null when there is none. */
  const copyExpiry = Effect.fn("HistoryMirror.copyExpiry")(function* (
    source: EnvironmentId,
    row: SubscriptionRow,
  ) {
    if (row.lease_expires_at !== null) return row.lease_expires_at;
    // The first round never finished, so no lease was written. Its last page counts instead.
    const meta = yield* withReplica(source, (replica) => replica.meta()).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    return meta === undefined || meta.syncedAt === null
      ? null
      : addMillis(meta.syncedAt, meta.offlineRetentionDays * DAY_MS);
  });

  const offline = Effect.fn("HistoryMirror.offline")(function* (
    source: EnvironmentId,
    row: SubscriptionRow,
    message: string,
  ) {
    const now = yield* nowIso;
    const expiresAt = yield* copyExpiry(source, row);
    if (expiresAt !== null && expiresAt <= now) {
      yield* purge(source, "lease_expired");
      return "purged" as const;
    }
    yield* control
      .patchSubscription(source, { lastError: message, syncState: "offline_source" })
      .pipe(Effect.ignore);
    return "offline_source" as const;
  });

  const refused = Effect.fn("HistoryMirror.refused")(function* (
    source: EnvironmentId,
    outcome: Extract<PeerPostOutcome<unknown>, { _tag: "refused" }>,
  ) {
    if (outcome.status === 401 || outcome.status === 403) {
      yield* purge(
        source,
        outcome.code === "grant_disabled" ? "grant_disabled" : "session_revoked",
      );
      return "revoked" as const;
    }
    yield* control
      .patchSubscription(source, { lastError: outcome.message, syncState: "error" })
      .pipe(Effect.ignore);
    return "error" as const;
  });

  const syncRound = Effect.fn("HistoryMirror.syncRound")(
    function* (source: EnvironmentId, meter: SyncMeter) {
      const write = copyWriter(source);
      const patch = (changes: SubscriptionPatch) =>
        write(control.patchSubscription(source, changes));
      const initial = yield* control.getSubscription(source).pipe(backgroundRead);
      if (initial === null || initial.enabled !== 1) return "disabled" as const;
      // Opening first: a corrupt replica is rebuilt here and its cursor reset before it is read.
      // The round stays with this file, so one replaced during a request ends it.
      const { inSlices, saveCursor } = sliceRunner(source, write, meter);
      const open = inSlices(function* () {});
      yield* open.pipe(
        Effect.catchIf(
          (error) => error instanceof ReplicaFailure && error.corrupt,
          () => open,
        ),
      );
      const row = (yield* control.getSubscription(source).pipe(backgroundRead)) ?? initial;
      const startedAt = yield* nowIso;
      yield* patch({ lastAttemptAt: startedAt });
      if (links === undefined || http === undefined)
        return yield* offline(source, row, "This environment cannot reach linked environments.");
      const stored = yield* links.get(source).pipe(Effect.orElseSucceed(Option.none));
      if (stored._tag === "None") {
        yield* purge(source, "unlinked");
        return "purged" as const;
      }
      const resolved = yield* Effect.result(links.resolve(source, { recordLinkMetadata: false }));
      if (resolved._tag === "Failure") {
        if (resolved.failure.reason === "unknown_link") {
          yield* purge(source, "unlinked");
          return "purged" as const;
        }
        if (resolved.failure.reason === "expired") {
          yield* purge(source, "session_revoked");
          return "revoked" as const;
        }
        return yield* offline(source, row, resolved.failure.message);
      }
      const link = resolved.success;
      if (link.capabilities.threadHistoryMirrorVersion !== THREAD_HISTORY_MIRROR_VERSION) {
        yield* patch({
          syncState: "unsupported",
          lastError: "The source does not support thread-history mirroring.",
        });
        return "unsupported" as const;
      }
      const options = {
        maxBytes: HISTORY_MIRROR_LIMITS.syncResponseBytes,
        timeout: Duration.toMillis(PEER_TIMEOUT),
        onWait: (ms: number) => meter.waited(ms),
        onAnswer: (bytes: number) => meter.answered(bytes),
      };
      const post: SyncSession["post"] = (route, body, schema) =>
        postPeer(http, links, link, route, body, schema, {
          ...options,
          decode: (text) =>
            Effect.sync(() =>
              meter.block(() =>
                meter.step("decode", () =>
                  Schema.decodeOption(Schema.fromJsonString(schema))(text),
                ),
              ),
            ),
        }).pipe(Effect.tap(() => write(Effect.void)));
      const postSync: SyncSession["postSync"] = (body) =>
        postPeer(
          http,
          links,
          link,
          HISTORY_MIRROR_SYNC_ROUTE,
          { mirrorEnvironmentId: self, acceptsThreadDeltas: true, pageBytes: PAGE_BYTES, ...body },
          HistoryMirrorSyncResponse,
          { ...options, decode: (text) => decodeSyncResponse(text, meter) },
        ).pipe(
          Effect.tap((outcome) => {
            if (outcome._tag === "ok") meter.sourceSpent(outcome.value.sourceTimings);
            return write(Effect.void);
          }),
        );
      const session: SyncSession = { source, row, meter, post, postSync, write, inSlices };

      let state: CursorState =
        row.cursor_json === null
          ? INITIAL_CURSOR
          : Option.getOrElse(decodeCursor(row.cursor_json), () => INITIAL_CURSOR);
      let epoch = row.source_epoch;
      let grantRevision = row.grant_revision;
      let retentionDays: number = HISTORY_MIRROR_LIMITS.defaultRetentionDays;
      let complete = false;
      meter.mode = state.mode;

      const applySync = (page: HistoryMirrorSyncResponse) =>
        inSlices((replica) => replica.applyPageSlices(page, startedAt, { meter }));

      for (let pages = 0; pages < MAX_PAGES_PER_BURST; pages++) {
        const outcome = yield* postSync({
          mode: state.mode,
          cursor: state.cursor,
          since: state.mode === "delta" ? state.since : null,
          limit:
            state.mode === "delta"
              ? HISTORY_MIRROR_LIMITS.threadsPerPage
              : SNAPSHOT_THREADS_PER_PAGE,
        });
        if (outcome._tag === "unreachable") return yield* offline(source, row, outcome.message);
        if (outcome._tag === "refused") return yield* refused(source, outcome);
        const page = outcome.value;
        if (page.sourceEnvironmentId !== source) {
          yield* patch({
            syncState: "error",
            lastError: "The linked peer answered as a different environment.",
          });
          return "error" as const;
        }
        if (
          (epoch !== null && page.sourceEpoch !== epoch) ||
          (row.cursor_json !== null && page.grantRevision !== grantRevision)
        ) {
          // A restored source or a changed grant: rescan everything, then reconcile deletions.
          // A null `lastInventoryAt` keeps that reconcile owed until the rescan completes, even
          // across bursts.
          epoch = page.sourceEpoch;
          grantRevision = page.grantRevision;
          if (state.mode !== "snapshot" || state.cursor !== null) {
            state = INITIAL_CURSOR;
            meter.mode = state.mode;
            // Apply the exclusion and policy change from this page, then restart.
            yield* applySync({ ...page, threads: [], threadDeltas: [], deletedThreadIds: [] });
            pages--;
            continue;
          }
          state = { ...state, lastInventoryAt: null };
        }
        epoch = page.sourceEpoch;
        grantRevision = page.grantRevision;
        retentionDays = page.offlineRetentionDays;
        const { refetch } = yield* applySync(page);
        yield* write(storeKey(source, page.mirrorKey));
        // The cursor may only pass threads the copy now holds, so what a delta could not bring up
        // to date is fetched whole before the cursor is saved.
        for (const { reason } of refetch) meter.refetch(reason);
        const fetched = yield* fetchThreads(
          session,
          refetch.map((thread) => thread.threadId),
        );
        if (fetched !== "ok") return fetched;
        const roundStartedAt = state.roundStartedAt ?? page.generatedAt;
        if (page.hasMore) {
          state = { ...state, cursor: page.nextCursor, roundStartedAt };
        } else {
          state = {
            mode: "delta",
            cursor: null,
            since: roundStartedAt,
            roundStartedAt: null,
            lastInventoryAt: state.lastInventoryAt,
          };
        }
        yield* saveCursor({
          cursorJson: encodeCursor(state),
          sourceEpoch: epoch,
          grantRevision,
        });
        complete = !page.hasMore;
        if (complete) break;
        yield* Effect.yieldNow;
        if (!(yield* stillEnabled(source))) return "disabled" as const;
      }

      if (!complete) {
        // The round has more pages. Reconciling or calling the replica fresh now would treat a
        // partial copy as whole (and an inventory would refetch the rest in one unbounded pass),
        // so the cursor is saved and the next burst carries on.
        yield* patch({ lastError: null, syncState: "syncing" });
        return "syncing" as const;
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const inventoryDue =
        state.lastInventoryAt === null ||
        nowMs - Date.parse(state.lastInventoryAt) >= INVENTORY_INTERVAL_MS;
      let leftOut: ReadonlyArray<string> | undefined;
      if (inventoryDue) {
        const reconciled = yield* reconcile(session);
        if (typeof reconciled === "string") return reconciled;
        leftOut = reconciled.leftOut;
        state = { ...state, lastInventoryAt: yield* nowIso };
      }

      const subscription = (yield* control.getSubscription(source).pipe(backgroundRead)) ?? row;
      const eviction = yield* inSlices((replica) =>
        replica.evictSlices(
          subscription.max_bytes,
          { leftOut, counted: subscription.evicted_thread_count },
          { meter },
        ),
      );
      const finishedAt = yield* nowIso;
      yield* saveCursor({
        cursorJson: encodeCursor(state),
        lastSyncedAt: finishedAt,
        lastError: null,
        syncState: eviction.withinBudget ? "fresh" : "error",
        leaseExpiresAt: addMillis(finishedAt, retentionDays * DAY_MS),
        ...(eviction.evictedThreadCount === undefined
          ? {}
          : { evictedThreadCount: eviction.evictedThreadCount }),
      });
      return "fresh" as const;
    },
    (effect, source) =>
      effect.pipe(
        Effect.catchTags({
          HistoryMirrorCopyPurged: () =>
            stillEnabled(source).pipe(
              Effect.map((enabled) => (enabled ? ("purged" as const) : ("disabled" as const))),
            ),
        }),
        // Any cause, so a sync that inherits an interrupt from shared work backs off like any other.
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause);
          return control
            .patchSubscription(source, {
              syncState: "error",
              lastError:
                error instanceof ReplicaFailure && error.corrupt
                  ? "The replica was corrupt and was rebuilt; the next sync starts over."
                  : "The history mirror sync failed.",
            })
            .pipe(
              Effect.ignore,
              Effect.andThen(
                Effect.logWarning("History mirror sync failed", { error: String(error) }),
              ),
              Effect.as("error" as const),
            );
        }),
      ),
  );

  const syncOnce: HistoryMirror["Service"]["syncOnce"] = Effect.fn("HistoryMirror.syncOnce")(
    function* (source) {
      const startedAt = yield* nowIso;
      const meter = new SyncMeter();
      const outcome = yield* syncRound(source, meter);
      // A subscription that was already off was no sync.
      if (outcome === "disabled" && meter.responses === 0) return outcome;
      const report = meter.report(startedAt, outcome);
      recentSyncs.set(source, [...(recentSyncs.get(source) ?? []), report].slice(-RECENT_SYNCS));
      yield* recordSyncLine(config.serverTracePath, { role: "mirror", source, ...report });
      return outcome;
    },
    // "Sync now" and the worker can meet. Interleaved, the older answer could land last and move
    // the cursor back.
    (effect, source) => oneSyncAtATime(source, effect),
  );

  /** Fetches the given threads whole, a batch at a time, and applies them. */
  const fetchThreads = Effect.fn("HistoryMirror.fetchThreads")(function* (
    { source, row, postSync, inSlices, meter }: SyncSession,
    threadIds: ReadonlyArray<string>,
  ) {
    for (let index = 0; index < threadIds.length; index += TARGETED_BATCH) {
      if (index > 0 && !(yield* stillEnabled(source))) return "disabled" as const;
      let batch = threadIds.slice(index, index + TARGETED_BATCH);
      // A source stops a targeted page at its byte or time budget and omits the rest, but
      // always admits one exportable thread. Ask again for what is missing while each answer
      // makes progress; an empty answer means the rest was deleted or excluded meanwhile.
      while (batch.length > 0) {
        const outcome = yield* postSync({
          mode: "delta",
          cursor: null,
          since: null,
          threadIds: batch,
        });
        if (outcome._tag === "unreachable") return yield* offline(source, row, outcome.message);
        if (outcome._tag === "refused") return yield* refused(source, outcome);
        const startedAt = yield* nowIso;
        yield* inSlices((replica) => replica.applyPageSlices(outcome.value, startedAt, { meter }));
        const returned = new Set<string>(outcome.value.threads.map((thread) => thread.threadId));
        const missing = batch.filter((threadId) => !returned.has(threadId));
        if (missing.length === batch.length) break;
        batch = missing;
      }
    }
    return "ok" as const;
  });

  /**
   * Purges what the source no longer lists and refetches what differs, even if older. `leftOut` is
   * what eviction took and there is still no room for.
   */
  const reconcile = Effect.fn("HistoryMirror.reconcile")(function* (session: SyncSession) {
    const { source, post, write, meter, inSlices } = session;
    const remote = new Map<string, string>();
    let after: string | null = null;
    const row = (yield* control.getSubscription(source).pipe(backgroundRead))!;
    while (true) {
      const outcome: PeerPostOutcome<HistoryMirrorInventoryResponse> = yield* post(
        HISTORY_MIRROR_INVENTORY_ROUTE,
        { mirrorEnvironmentId: self, after, limit: HISTORY_MIRROR_LIMITS.inventoryPerPage },
        HistoryMirrorInventoryResponse,
      );
      if (outcome._tag === "unreachable") return yield* offline(source, row, outcome.message);
      if (outcome._tag === "refused") return yield* refused(source, outcome);
      const digest = meter.block(() =>
        meter.step("reconcile", () => inventoryDigest(outcome.value.entries)),
      );
      if (digest !== outcome.value.digest) {
        yield* write(
          control.patchSubscription(source, {
            syncState: "error",
            lastError: "The source's inventory digest did not match.",
          }),
        );
        return "error" as const;
      }
      for (const entry of outcome.value.entries) remote.set(entry.threadId, entry.updatedAt);
      if (!outcome.value.hasMore) break;
      after = outcome.value.nextAfter;
      yield* Effect.yieldNow;
    }
    // One slice: comparing two inventories of thousands of threads takes a few milliseconds.
    // oxlint-disable-next-line require-yield -- it never needs to pause
    const plan = yield* inSlices(function* (replica) {
      return meter.step("reconcile", () => {
        const local = replica.inventory();
        const { leftOut, restore } = replica.planEvicted(remote, row.max_bytes);
        return {
          gone: [...local.keys()].filter((threadId) => !remote.has(threadId)),
          differ: [...remote].flatMap(([threadId, updatedAt]) =>
            (local.get(threadId) === updatedAt && !restore.has(threadId)) || leftOut.has(threadId)
              ? []
              : [threadId],
          ),
          leftOut: [...leftOut],
        };
      });
    });
    yield* inSlices((replica) => replica.deleteThreadsSlices(plan.gone, { meter }));
    const fetched = yield* fetchThreads(session, plan.differ);
    return fetched === "ok" ? { leftOut: plan.leftOut } : fetched;
  });

  const syncNow: HistoryMirror["Service"]["syncNow"] = (source) =>
    syncOnce(source).pipe(
      // A burst that left the round unfinished hands the rest to the worker.
      Effect.tap((outcome) => (outcome === "syncing" ? wake(source) : Effect.void)),
      Effect.andThen(control.getSubscription(source)),
      Effect.mapError(unavailable),
      Effect.flatMap((row) =>
        row === null
          ? Effect.fail(
              new HistoryMirrorError({
                reason: "invalid_request",
                detail: "No such subscription.",
              }),
            )
          : view(row).pipe(Effect.mapError(unavailable)),
      ),
    );

  const readTicket = (source: EnvironmentId) =>
    secrets.get(readerTicketName(source)).pipe(
      Effect.map((value) =>
        value._tag === "None"
          ? undefined
          : Option.getOrUndefined(decodeCachedTicket(Buffer.from(value.value).toString("utf8"))),
      ),
      Effect.orElseSucceed(() => undefined),
    );

  const routeView = Effect.fn("HistoryMirror.routeView")(function* (row: {
    readonly source_environment_id: string;
    readonly mirror_environment_id: string;
    readonly enabled: number;
    readonly updated_at: string;
  }) {
    const ticket = yield* readTicket(row.source_environment_id as EnvironmentId);
    return {
      sourceEnvironmentId: row.source_environment_id as EnvironmentId,
      mirrorEnvironmentId: row.mirror_environment_id as EnvironmentId,
      enabled: row.enabled === 1,
      ticketExpiresAt:
        ticket !== undefined && ticket.mirrorEnvironmentId === row.mirror_environment_id
          ? ticket.expiresAt
          : null,
      updatedAt: row.updated_at,
    } satisfies HistoryMirrorRoute;
  });

  const listRoutes = control.listRoutes().pipe(
    Effect.flatMap((rows) => Effect.forEach(rows, routeView)),
    Effect.mapError(unavailable),
  );

  const clearTicket = (source: EnvironmentId) =>
    secrets.remove(readerTicketName(source)).pipe(Effect.ignore);

  const setRoute: HistoryMirror["Service"]["setRoute"] = Effect.fn("HistoryMirror.setRoute")(
    function* (source, mirror, enabled) {
      if (mirror !== null && (mirror === source || mirror === self))
        return yield* new HistoryMirrorError({
          reason: "invalid_request",
          detail: "Route a source to a different linked mirror.",
        });
      yield* clearTicket(source);
      const row = yield* control
        .setRoute(source, mirror, enabled)
        .pipe(Effect.mapError(unavailable));
      if (row === null) return null;
      if (enabled) yield* wake(source);
      return yield* routeView(row);
    },
  );

  const refreshTicket: HistoryMirror["Service"]["refreshTicket"] = Effect.fn(
    "HistoryMirror.refreshTicket",
  )(
    function* (source) {
      const route = yield* control.getRoute(source).pipe(backgroundRead);
      if (route === null || route.enabled !== 1 || links === undefined || http === undefined)
        return false;
      const stored = yield* links.get(source).pipe(Effect.orElseSucceed(Option.none));
      if (stored._tag === "None") {
        yield* clearTicket(source);
        return false;
      }
      const resolved = yield* Effect.result(links.resolve(source, { recordLinkMetadata: false }));
      if (resolved._tag === "Failure") return false;
      const outcome = yield* postPeer(
        http,
        links,
        resolved.success,
        HISTORY_MIRROR_READER_TICKET_ROUTE,
        { mirrorEnvironmentId: route.mirror_environment_id },
        HistoryMirrorReaderTicketResponse,
        { maxBytes: 64 * 1024, timeout: Duration.toMillis(PEER_TIMEOUT) },
      );
      if (outcome._tag === "refused") {
        // The source said no while online: an old ticket must not outlive that answer.
        if (outcome.status === 401 || outcome.status === 403) yield* clearTicket(source);
        return false;
      }
      if (outcome._tag === "unreachable") return false;
      const fetchedAt = yield* nowIso;
      yield* secrets.set(
        readerTicketName(source),
        Buffer.from(
          encodeCachedTicket({
            ticket: outcome.value.ticket,
            mirrorEnvironmentId: outcome.value.mirrorEnvironmentId,
            expiresAt: outcome.value.expiresAt,
            fetchedAt,
          }),
          "utf8",
        ),
      );
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const mirrorContext = (
    source: EnvironmentId,
    row: SubscriptionRow,
    meta: ReplicaMeta,
    extra: ReadonlyArray<string>,
    nowMs: number,
  ): MirrorContext => {
    const excluded = [...new Set([...meta.excludedProjectIds, ...extra])];
    return {
      sourceEnvironmentId: source,
      mirrorEnvironmentId: self,
      syncedAt: row.last_synced_at ?? meta.syncedAt,
      leaseExpiresAt: row.lease_expires_at,
      pollIntervalSeconds: row.poll_interval_seconds,
      subscriptionState: row.sync_state,
      partial: row.sync_state === "error" && row.last_synced_at !== null,
      excluded,
      extraExclusions: extra.length > 0,
      nowMs,
    };
  };

  /**
   * The local replica's answer, or undefined when there is no usable replica for `source`. The
   * source's exclusions and the reader's are read in the same step as the answer: a sync applies
   * them first and removes the rows afterwards, with reads in between.
   */
  const readLocal = Effect.fn("HistoryMirror.readLocal")(function* (
    source: EnvironmentId,
    operation: MirrorOperation,
    readerExclusions: (replica: Replica) => ReadonlyArray<string>,
  ) {
    // Opening first, as a sync does: a replaced file resets the row before it is read.
    yield* withReplica(source, () => undefined).pipe(Effect.ignore);
    const row = yield* control.getSubscription(source).pipe(Effect.orElseSucceed(() => null));
    if (row === null || row.enabled !== 1 || row.last_synced_at === null) return undefined;
    const now = yield* nowIso;
    if (row.lease_expires_at === null || row.lease_expires_at <= now) {
      yield* purge(source, "lease_expired");
      return undefined;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const answer = yield* withReplica(source, (replica) => {
      const extra = readerExclusions(replica);
      const context = mirrorContext(source, row, replica.meta(), extra, nowMs);
      switch (operation.type) {
        case "list":
          return listFromReplica(replica, context, operation.input);
        case "search":
          return searchFromReplica(replica, context, operation.input);
        case "read":
          return readFromReplica(replica, context, operation.input);
      }
    }).pipe(Effect.orElseSucceed(() => undefined));
    return answer;
  });

  const queryRoute = Effect.fn("HistoryMirror.queryRoute")(function* (
    source: EnvironmentId,
    operation: MirrorOperation,
  ) {
    const route = yield* control.getRoute(source).pipe(Effect.orElseSucceed(() => null));
    if (route === null || route.enabled !== 1 || links === undefined || http === undefined)
      return undefined;
    const ticket = yield* readTicket(source);
    if (ticket === undefined || ticket.mirrorEnvironmentId !== route.mirror_environment_id)
      return failure(
        "capability_denied",
        "No reader ticket for the mirror yet; it is fetched while the source is reachable.",
      );
    const mirror = route.mirror_environment_id as EnvironmentId;
    const resolved = yield* Effect.result(links.resolve(mirror, { recordLinkMetadata: false }));
    if (resolved._tag === "Failure")
      return failure(
        "orchestration_error",
        "Neither the source nor its mirror is reachable. The call did not run.",
      );
    if (resolved.success.capabilities.threadHistoryMirrorVersion !== THREAD_HISTORY_MIRROR_VERSION)
      return failure("capability_denied", "The configured mirror does not serve thread history.");
    const schema =
      operation.type === "list"
        ? OrchestratorMcpThreadListResult
        : operation.type === "read"
          ? OrchestratorMcpThreadReadResult
          : Schema.Unknown;
    const outcome = yield* postPeer(
      http,
      links,
      resolved.success,
      HISTORY_MIRROR_QUERY_ROUTE,
      { sourceEnvironmentId: source, ticket: ticket.ticket, operation },
      schema as Schema.Decoder<unknown>,
      { maxBytes: 4 * 1024 * 1024, timeout: Duration.toMillis(PEER_TIMEOUT) },
    );
    if (outcome._tag === "ok") return outcome.value;
    if (outcome._tag === "unreachable")
      return failure(
        "orchestration_error",
        "Neither the source nor its mirror is reachable. The call did not run.",
      );
    return failure(
      outcome.status === 404
        ? "thread_not_found"
        : outcome.status === 400 || outcome.status === 422
          ? "invalid_request"
          : "capability_denied",
      outcome.message,
    );
  });

  const mirrorRead: HistoryMirror["Service"]["mirrorRead"] = Effect.fn("HistoryMirror.mirrorRead")(
    function* (source, operation) {
      const local = yield* readLocal(source, operation, () => []);
      const answer = local ?? (yield* queryRoute(source, operation));
      if (answer === undefined)
        return yield* failure(
          "orchestration_error",
          "The linked environment is unreachable and no read-only mirror of its history is available here.",
        );
      if (isMcpFailure(answer)) return yield* answer;
      return answer;
    },
  );

  const serveQuery: HistoryMirror["Service"]["serveQuery"] = Effect.fn("HistoryMirror.serveQuery")(
    function* (source, ticket, operation) {
      const deny = (code: QueryRefusal["code"], message: string, status = 403) =>
        Effect.fail({ status, code, message } satisfies QueryRefusal);
      const key = yield* secrets.get(mirrorKeyName(source)).pipe(Effect.orElseSucceed(Option.none));
      if (key._tag === "None")
        return yield* deny("mirror_unavailable", "No mirror of that source.", 404);
      const claims: HistoryMirrorTicketClaims | null = verifyTicket(key.value, ticket);
      const now = yield* nowIso;
      if (
        claims === null ||
        claims.sourceEnvironmentId !== source ||
        claims.mirrorEnvironmentId !== self ||
        claims.expiresAt <= now
      )
        return yield* deny("ticket_invalid", "The reader ticket is not valid for this mirror.");
      const policy = yield* withReplica(source, (replica) =>
        replica.readerPolicy(claims.readerSessionId),
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (
        policy === undefined ||
        policy === null ||
        policy.expiresAt <= now ||
        claims.grantRevision < policy.grantRevision
      )
        return yield* deny("ticket_invalid", "The source no longer allows this reader.");
      const row = yield* control.getSubscription(source).pipe(Effect.orElseSucceed(() => null));
      if (row === null || row.lease_expires_at === null || row.lease_expires_at <= now)
        return yield* deny("lease_expired", "The mirror's lease for that source has expired.");
      const answer = yield* readLocal(source, operation, (replica) => [
        ...claims.excludedProjectIds,
        // Withdrawn since the check above: this reader may see nothing.
        ...(replica.readerPolicy(claims.readerSessionId)?.excludedProjectIds ?? ["*"]),
      ]);
      if (answer === undefined)
        return yield* deny("mirror_unavailable", "No mirror of that source.", 404);
      if (isMcpFailure(answer))
        return yield* deny(
          answer.code === "thread_not_found" ? "thread_not_found" : "invalid_request",
          answer.message,
          answer.code === "thread_not_found" ? 404 : 422,
        );
      return answer;
    },
  );

  const wake: HistoryMirror["Service"]["wake"] = (source) =>
    Queue.offer(wakeQueue, source).pipe(Effect.asVoid);

  const jittered = (seconds: number) =>
    Random.nextBetween(0.85, 1.15).pipe(
      Effect.map((factor) => Math.round(seconds * factor * 1000)),
    );

  const syncWorker = Effect.gen(function* () {
    const due = new Map<string, number>();
    const failures = new Map<string, number>();
    while (true) {
      const nowMs = yield* Clock.currentTimeMillis;
      const rows = yield* control.listSubscriptions().pipe(
        backgroundRead,
        Effect.orElseSucceed(() => []),
      );
      // Turned off but still on disk: the server stopped before the purge, or an older one let a
      // sync write the copy back.
      for (const row of rows) {
        const source = row.source_environment_id as EnvironmentId;
        if (row.enabled !== 1 && Replica.exists(config.stateDir, source))
          yield* purge(source, "disabled");
      }
      for (const row of rows) {
        const source = row.source_environment_id as EnvironmentId;
        if (row.enabled !== 1) continue;
        // Expiry purges even while no attempt runs, or while the source answers but refuses.
        const expired = (current: SubscriptionRow) =>
          copyExpiry(source, current).pipe(
            Effect.map((expiresAt) => expiresAt !== null && expiresAt <= isoAt(nowMs)),
          );
        if (yield* expired(row)) {
          // "Sync now" may have renewed it while this pass was busy with another source.
          const latest = yield* control.getSubscription(source).pipe(
            backgroundRead,
            Effect.orElseSucceed(() => null),
          );
          if (latest !== null && (yield* expired(latest))) yield* purge(source, "lease_expired");
        }
        if ((due.get(source) ?? 0) > nowMs) continue;
        const outcome = yield* syncOnce(source);
        const after = yield* Clock.currentTimeMillis;
        if (outcome === "offline_source" || outcome === "error") {
          const count = (failures.get(source) ?? 0) + 1;
          failures.set(source, count);
          const backoff =
            OFFLINE_BACKOFF_SECONDS[Math.min(count - 1, OFFLINE_BACKOFF_SECONDS.length - 1)]!;
          due.set(source, after + backoff * 1000);
        } else if (outcome === "syncing") {
          // An unfinished round continues on the next pass, after the other sources' turns.
          failures.delete(source);
          due.set(source, after);
        } else {
          failures.delete(source);
          due.set(source, after + (yield* jittered(row.poll_interval_seconds)));
        }
      }
      // Forget sources that were disabled or removed, so they never hold the loop awake.
      const enabled = new Set<string>(
        rows.filter((row) => row.enabled === 1).map((row) => row.source_environment_id),
      );
      for (const source of due.keys()) if (!enabled.has(source)) due.delete(source);
      const idleFrom = yield* Clock.currentTimeMillis;
      const next = Math.min(
        ...[...due.values()].map((at) => Math.max(0, at - idleFrom)),
        Duration.toMillis(MAX_IDLE),
      );
      if (next <= 0) {
        yield* Effect.yieldNow;
        continue;
      }
      const woke = yield* Effect.raceFirst(
        Queue.take(wakeQueue).pipe(Effect.asSome),
        Effect.sleep(Duration.millis(next)).pipe(Effect.as(Option.none<EnvironmentId>())),
      );
      if (woke._tag === "Some") {
        // Debounce: a reconnect often reports several outcomes at once.
        yield* Effect.sleep(WAKE_DEBOUNCE);
        const batch = [woke.value, ...(yield* Queue.clear(wakeQueue))];
        for (const source of batch) {
          due.set(source, 0);
          failures.delete(source);
        }
      }
    }
  });

  const signalWorker =
    signals === undefined
      ? Effect.never
      : Effect.forever(
          Queue.take(signals.queue).pipe(
            Effect.flatMap((signal) =>
              signal._tag === "reachable"
                ? Effect.gen(function* () {
                    const row = yield* control.getSubscription(signal.environmentId).pipe(
                      backgroundRead,
                      Effect.orElseSucceed(() => null),
                    );
                    // A reconnect: only a source the worker is backing off from needs waking.
                    if (
                      row?.enabled === 1 &&
                      (row.sync_state === "offline_source" || row.sync_state === "error")
                    )
                      yield* wake(signal.environmentId);
                    yield* refreshTicketIfStale(signal.environmentId);
                  })
                : Effect.gen(function* () {
                    yield* purge(signal.environmentId, "unlinked");
                    yield* clearTicket(signal.environmentId);
                  }),
            ),
          ),
        );

  const refreshTicketIfStale = Effect.fn("HistoryMirror.refreshTicketIfStale")(function* (
    source: EnvironmentId,
  ) {
    const ticket = yield* readTicket(source);
    const nowMs = yield* Clock.currentTimeMillis;
    if (
      ticket !== undefined &&
      nowMs - Date.parse(ticket.fetchedAt) < TICKET_REFRESH_MS &&
      Date.parse(ticket.expiresAt) - nowMs > TICKET_MIN_REMAINING_MS
    )
      return;
    yield* refreshTicket(source);
  });

  const ticketWorker = Effect.forever(
    Effect.gen(function* () {
      const routes = yield* control.listRoutes().pipe(
        backgroundRead,
        Effect.orElseSucceed(() => []),
      );
      for (const route of routes)
        if (route.enabled === 1)
          yield* refreshTicketIfStale(route.source_environment_id as EnvironmentId);
      yield* Effect.sleep(Duration.millis(TICKET_RETRY_MS));
    }),
  );

  // Each restarts alone, so one that ends takes neither of the others with it.
  const run = Effect.scoped(
    keepRunning("history-mirror.sync", syncWorker).pipe(
      Effect.andThen(keepRunning("history-mirror.signals", signalWorker)),
      Effect.andThen(keepRunning("history-mirror.tickets", ticketWorker)),
      Effect.andThen(Effect.never),
    ),
  );

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const replica of replicas.values()) replica.close();
      replicas.clear();
    }),
  );

  return HistoryMirror.of({
    listSubscriptions,
    setSubscription,
    syncNow,
    syncOnce,
    purge,
    listRoutes,
    setRoute,
    refreshTicket,
    mirrorRead,
    serveQuery,
    wake,
    run,
  });
});

export const layer = Layer.effect(HistoryMirror, make);

/** Runs the workers for the server's lifetime. */
export const workerLayer = Layer.effectDiscard(
  HistoryMirror.pipe(
    Effect.tap(() => bootWorkerStarted("history-mirror")),
    Effect.flatMap((mirror) => Effect.forkScoped(mirror.run)),
  ),
);
