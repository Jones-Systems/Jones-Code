// oxlint-disable-next-line effecttsgo/node-builtin-import -- Checkpoint admission observes WAL size synchronously with the writer WAL snapshot.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem has no statfs, and its layer is not a dependency of this client.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Function from "effect/Function";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Client from "effect/sql/SqlClient";
import type * as SqlConnection from "effect/sql/SqlConnection";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

import * as HostProcess from "./HostProcess.ts";
import {
  beginReaderWorkerRetirement,
  retireReaderWorker,
} from "./jones/sqliteReaders/lifecycle.ts";
import { ReadPriority } from "./jones/sqliteReadPriority.ts";
import type { SqliteReaderPoolOptions } from "./jones/sqliteReaderContracts.ts";
import {
  makeCheckpointReaderAdmission,
  makeReaderPool,
  type CheckpointReaderAdmission,
} from "./jones/sqliteReaders/admission.ts";
import { makeCheckpointAge } from "./jones/sqliteReaders/checkpointAge.ts";
import {
  makeOutsideReaderMonitor,
  watchWalSpace,
  type WalSpaceOptions,
} from "./jones/sqliteReaders/outsideReader.ts";

const ATTR_DB_SYSTEM_NAME = "db.system.name";

export interface SqliteClientConfig {
  readonly filename: string;
  readonly readonly?: boolean | undefined;
  readonly spanAttributes?: Record<string, unknown> | undefined;
  /** Ignored for in-memory databases, which cannot share a second connection. */
  readonly readerWorker?: boolean | undefined;
  readonly readerPool?: SqliteReaderPoolOptions | undefined;
  readonly readerStartupTimeout?: Duration.Input | undefined;
  /** How long a pooled reader's termination may take before its slot is quarantined. Default 10 s. */
  readonly readerRetirementTimeout?: Duration.Input | undefined;
  /**
   * Fail marked reads when an enabled reader is unavailable instead of running
   * them on the synchronous writer. Ignored when readerWorker is disabled or
   * the database is in memory; existing writer transactions retain affinity.
   */
  readonly readerFailureMode?: "fallback" | "fail" | undefined;
  /**
   * Ignored for in-memory databases.
   */
  readonly checkpointWorker?: boolean | undefined;
  readonly writerWorker?: boolean | undefined;
  /** Jones: when a coordinated writer worker warns about WAL growth and free disk space. */
  readonly walSpace?: WalSpaceOptions | undefined;
}

// SqlClient masks transaction acquisition, so readOnly carries the caller's interruption policy.
const ReadOnly = Context.Reference<typeof Effect.interruptible | undefined>(
  "@t3tools/shared/nodeSqliteClient/ReadOnly",
  { defaultValue: () => undefined },
);

/** Wrap the whole transaction; existing write transactions retain the writer, and writes on the reader fail as readonly. */
export const readOnly = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    restore(Effect.provideService(effect, ReadOnly, restore)),
  );

interface Acquired {
  readonly connection: "writer" | "reader";
  readonly lockWaitMs: number;
}

interface ConnectionOwner {
  readonly fiberId: number;
  readonly name: string;
  readonly traceId?: string;
  readonly spanId?: string;
}

const connectionOwner = (fiber: Fiber.Fiber<unknown, unknown>): ConnectionOwner => {
  const current = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  if (current?._tag !== "Span") return { fiberId: fiber.id, name: "untraced" };
  let span: Tracer.Span = current;
  while (span.name === "sqlite" || span.name === "sql.transaction") {
    const parent: Tracer.AnySpan | undefined = Option.getOrUndefined(span.parent);
    if (parent?._tag !== "Span") break;
    span = parent;
  }
  return { fiberId: fiber.id, name: span.name, traceId: span.traceId, spanId: span.spanId };
};

const annotateAcquired = (
  fiber: Fiber.Fiber<unknown, unknown>,
  acquired: Acquired | undefined,
  ownerAtWaitStart?: ConnectionOwner,
) => {
  const span = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  if (span?._tag !== "Span" || acquired === undefined) return;
  span.attribute("db.connection", acquired.connection);
  span.attribute("db.lock_wait_ms", acquired.lockWaitMs);
  if (ownerAtWaitStart !== undefined) {
    span.attribute("db.lock_owner_at_start.fiber_id", ownerAtWaitStart.fiberId);
    span.attribute("db.lock_owner_at_start.name", ownerAtWaitStart.name);
    if (ownerAtWaitStart.traceId !== undefined) {
      span.attribute("db.lock_owner_at_start.trace_id", ownerAtWaitStart.traceId);
    }
    if (ownerAtWaitStart.spanId !== undefined) {
      span.attribute("db.lock_owner_at_start.span_id", ownerAtWaitStart.spanId);
    }
  }
};

const TransactionAcquire = Context.Reference<
  | {
      acquired?: Acquired;
      ownerAtWaitStart: ConnectionOwner | undefined;
      restore: typeof Effect.interruptible | undefined;
    }
  | undefined
>("@t3tools/shared/nodeSqliteClient/TransactionAcquire", { defaultValue: () => undefined });

export class UnsupportedNodeSqliteVersionError extends Schema.TaggedError<UnsupportedNodeSqliteVersionError>()(
  "UnsupportedNodeSqliteVersionError",
  {
    nodeVersion: Schema.String,
    requirement: Schema.String,
  },
) {
  override get message(): string {
    return `Node.js ${this.nodeVersion} is missing required node:sqlite APIs. Upgrade to ${this.requirement}.`;
  }
}

export class UnsupportedNodeSqliteOperationError extends Schema.TaggedError<UnsupportedNodeSqliteOperationError>()(
  "UnsupportedNodeSqliteOperationError",
  {},
) {
  override get message(): string {
    return "Node SQLite does not support executeStream.";
  }
}

const checkNodeSqliteCompat = Effect.fn("checkNodeSqliteCompat")(function () {
  const parts = process.versions.node.split(".").map(Number);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const supported = (major === 22 && minor >= 16) || (major === 23 && minor >= 11) || major >= 24;

  if (!supported) {
    return Effect.die(
      new UnsupportedNodeSqliteVersionError({
        nodeVersion: process.versions.node,
        requirement: "Node.js >=22.16, >=23.11, or >=24",
      }),
    );
  }
  return Effect.void;
});

// node:sqlite supplies errcode; classifySqliteError expects errno.
const classifyError = (cause: unknown, message: string, operation: string) => {
  if (
    Predicate.hasProperty(cause, "errcode") &&
    typeof cause.errcode === "number" &&
    !Predicate.hasProperty(cause, "errno")
  ) {
    Object.assign(cause, { errno: cause.errcode });
  }
  return SqlError.classifySqliteError(cause, { message, operation });
};

// SQLite retains text/blob bindings until rebind or finalization; node:sqlite cannot clear them.
const LARGE_BINDING_SIZE = 64 * 1024;

const isBlob = (value: unknown): value is ArrayBufferView | ArrayBufferLike =>
  ArrayBuffer.isView(value) || NodeUtil.types.isAnyArrayBuffer(value);

const bindingSize = (value: unknown): number => {
  if (typeof value === "string") {
    return value.length;
  }
  return isBlob(value) ? value.byteLength : 0;
};

const hasLargeBinding = (params: ReadonlyArray<unknown>): boolean => {
  try {
    let size = 0;
    for (const param of params) {
      if (
        (typeof param === "object" || typeof param === "function") &&
        param !== null &&
        !isBlob(param)
      ) {
        // Named parameters may be callable objects; read data properties only to avoid invoking getters twice.
        for (const property of Object.values(Object.getOwnPropertyDescriptors(param))) {
          if (!property.enumerable) continue;
          if (!("value" in property)) return true;
          size += bindingSize(property.value);
        }
      } else {
        size += bindingSize(param);
      }
    }
    return size > LARGE_BINDING_SIZE;
  } catch {
    return true;
  }
};

// A reader refuses a database outside WAL mode with this code; retrying cannot change that.
const NOT_WAL = "ERR_SQLITE_NOT_WAL";
const RETIREMENT_UNPROVED = "ERR_SQLITE_READER_RETIREMENT_UNPROVED";

// The worker's outer lease finalizer owns full rollback, including a failed BEGIN.
const LEASE_ROLLBACK = "ROLLBACK /* outer writer lease */";

// incremental_vacuum yields one zero-column row per freed page. run() stops at the first.
// Only drain small batches: zero and overflowing counts can vacuum the entire free list.
const incrementalVacuum = /^\s*PRAGMA\s+incremental_vacuum\s*\(\s*[1-9]\d{0,3}\s*\)/i;

const plainRollback = /^\s*ROLLBACK\s*$/i;

/** Jones: whether a statement ends the whole transaction, so a worker may accept work again. */
const isCleanup = (sql: string) => sql === LEASE_ROLLBACK || plainRollback.test(sql);

// One thread history page can read more than SQLite's default 2 MiB cache holds.
// Every pooled reader can fill its own cache, and 64 MiB measured no faster than this.
const READER_CACHE_KIB = 16 * 1024;

// Inline worker source also runs in bundles and single-executable builds without module files.
const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const describe = (error) => ({
  message: String(error && error.message ? error.message : error),
  code: error && error.code,
  errcode: error && error.errcode,
  errstr: error && error.errstr,
});
let db;
let fenced = false;
// Jones: the error with which SQLite ended a transaction its owner has not cleaned up yet.
let lost;
const statements = new Map();
let walNoop;
let walSizeLimit;
let canObserveWal = false;
const close = () => {
  statements.clear();
  walNoop = undefined;
  walSizeLimit = undefined;
  canObserveWal = false;
  if (db === undefined) return;
  db.close();
  if (db.isOpen !== false) throw new Error("SQLite handle closure could not be verified");
  db = undefined;
};
const open = () => {
  // A read-only open cannot be undone by SQL, unlike PRAGMA query_only.
  db = new DatabaseSync(workerData.filename, {
    readOnly: workerData.readOnly,
    allowExtension: workerData.allowExtension,
  });
  db.exec("PRAGMA busy_timeout = 5000;");
  if (workerData.readOnly) db.exec("PRAGMA cache_size = -${READER_CACHE_KIB};");
  // Reads the header, so a file that is not a database fails here rather than on first use.
  const mode = String(db.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase();
  // Without WAL a reader's shared lock blocks the writer's commits, so refuse.
  if (workerData.requireWal && mode !== "wal") {
    throw Object.assign(new Error("database uses journal_mode " + mode + ", not wal"), { code: ${JSON.stringify(NOT_WAL)} });
  }
  if (workerData.observeWal) {
    const version = String(db.prepare("SELECT sqlite_version() AS version").get()?.version);
    const [major = 0, minor = 0] = version.split(".").map(Number);
    // Older SQLite treats NOOP as PASSIVE, so never piggyback NOOP there.
    canObserveWal = major > 3 || (major === 3 && minor >= 51);
  }
};
const readSafeInt = (value) => {
  const number = typeof value === "bigint" ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) ? number : undefined;
};
// Jones: piggyback WAL observation onto non-transaction writer replies so coordinated checkpoint
// admission needs no extra IPC round-trips or main-thread statSync. Only the prepared StatementSync
// handles are cached (cleared on close/reopen); pragma values are always read live.
const observeWal = () => {
  if (!canObserveWal || db === undefined || fenced) return undefined;
  let journalSizeLimit;
  try {
    walSizeLimit ??= db.prepare("PRAGMA journal_size_limit");
    journalSizeLimit = readSafeInt(walSizeLimit.get()?.journal_size_limit);
    if (journalSizeLimit === undefined) return { ok: false };
    walNoop ??= db.prepare("PRAGMA wal_checkpoint(NOOP)");
    const state = walNoop.get();
    const log = readSafeInt(state?.log);
    const checkpointed = readSafeInt(state?.checkpointed);
    if (log === undefined || checkpointed === undefined) {
      return { ok: false, journalSizeLimit };
    }
    let oversized = null;
    if (journalSizeLimit >= 0) {
      try {
        const size = fs.statSync(workerData.filename + "-wal").size;
        if (typeof size !== "number" || !Number.isFinite(size)) return { ok: false, journalSizeLimit };
        oversized = size > journalSizeLimit;
      } catch (cause) {
        if (cause && cause.code === "ENOENT") oversized = false;
        else return { ok: false, journalSizeLimit };
      }
    }
    return { ok: true, log, checkpointed, journalSizeLimit, oversized };
  } catch {
    walNoop = undefined;
    walSizeLimit = undefined;
    return { ok: false, journalSizeLimit };
  }
};
try {
  open();
  parentPort.postMessage({ type: "ready", isTransaction: db.isTransaction, workerTimeMs: Number(process.hrtime.bigint()) / 1e6 });
} catch (error) {
  try { close(); } catch {}
  parentPort.postMessage({ type: "unavailable", ...describe(error) });
}

// File settings (WAL and auto_vacuum) survive a reopen. Preserve the effective
// per-handle settings from persistence setup and the current checkpoint policy.
const writerPragmas = [
  "busy_timeout", "foreign_keys", "synchronous", "checkpoint_fullfsync",
  "temp_store", "journal_size_limit", "wal_autocheckpoint", "query_only",
];
const readPragma = (name) => db.prepare("PRAGMA " + name).get()?.[name === "busy_timeout" ? "timeout" : name];
const reopen = () => {
  let settings;
  try {
    settings = writerPragmas.map((name) => {
      const value = readPragma(name);
      if (!Number.isSafeInteger(value)) throw new Error("Cannot read SQLite setting " + name);
      return [name, value];
    });
  } finally {
    // In particular, never open a replacement while the original can still own a write lock.
    close();
  }
  try {
    open();
    for (const [name, value] of settings) {
      db.exec("PRAGMA " + name + " = " + value);
      if (readPragma(name) !== value) throw new Error("Cannot restore SQLite setting " + name);
    }
    if (db.isTransaction !== false) throw new Error("Reopened SQLite handle is not in autocommit");
  } catch (error) {
    close();
    throw error;
  }
};
const resetWriter = () => {
  if (db === undefined || fenced) throw new Error("SQLite writer is unavailable");
  try {
    if (db.isTransaction) db.exec("ROLLBACK");
    if (db.isTransaction !== false) throw new Error("SQLite writer did not return to autocommit");
  } catch {
    fenced = true;
    reopen();
    fenced = false;
  }
  lost = undefined;
};
const prepare = (sql, cached) => {
  if (!cached) return { statement: db.prepare(sql) };
  const entry = statements.get(sql) ?? { statement: db.prepare(sql) };
  statements.delete(sql);
  if (statements.size >= workerData.prepareCacheSize) statements.delete(statements.keys().next().value);
  statements.set(sql, entry);
  return entry;
};
parentPort.on("message", (request) => {
  if (request.type === "close") {
    // Closing lets SQLite checkpoint and remove the WAL, which terminating would skip.
    try {
      close();
    } catch {}
    parentPort.close();
    return;
  }
  if (request.type === "reset-writer") {
    try {
      resetWriter();
      parentPort.postMessage({ id: request.id, rows: [], isTransaction: false });
    } catch (error) {
      parentPort.postMessage({ id: request.id, error: { operation: "open", ...describe(error) } });
    }
    return;
  }
  const { id, values, raw, safeIntegers, received, savepoints, batch } = request;
  let sql = request.sql;
  let operation = "open";
  const started = process.hrtime.bigint();
  const timing = () => ({ durationMs: Number(process.hrtime.bigint() - started) / 1e6, sentAtMs: Number(process.hrtime.bigint()) / 1e6 });
  // A new reader lease owes nothing to the transaction an earlier one lost.
  if (request.newLease) lost = undefined;
  if (lost !== undefined && !request.connectionSetting) {
    if (request.cleanup) {
      lost = undefined;
      const isTransaction = db?.isTransaction;
      const wal = isTransaction === false ? observeWal() : undefined;
      parentPort.postMessage({
        id,
        rows: [],
        isTransaction,
        ...(wal === undefined ? {} : { wal }),
        ...timing(),
      });
    } else {
      // Outside its transaction this would commit by itself. Reported as open until cleanup.
      parentPort.postMessage({ id, error: lost, isTransaction: true, ...timing() });
    }
    return;
  }
  let iterator;
  let atomic = false;
  let owned = false;
  try {
    if (db === undefined || fenced) throw new Error("database connection is unavailable");
    operation = "execute";
    // An earlier reader lease let go of its snapshot without ending it.
    if (request.newLease && db.isTransaction) db.exec("ROLLBACK");
    if (request.atomic) {
      db.exec("BEGIN IMMEDIATE");
      atomic = true;
    }
    owned = !atomic && db.isTransaction === true;
    for (const savepoint of savepoints) db.exec(savepoint);
    const canceled = () => workerData.readOnly && Atomics.load(received, 1);
    let rows = [];
    let bytes = 0;
    let pendingBatch = false;
    const counts = batch ? [] : undefined;
    for (const query of batch ?? [request]) {
      sql = query.sql;
      operation = "prepare";
      const entry = prepare(sql, query.cached);
      const { statement } = entry;
      operation = "execute";
      entry.hasRows ??= statement.columns().length > 0 || ${incrementalVacuum}.test(sql);
      if (!entry.hasRows) {
        // A discarded result is read as BigInt: see the same line in the in-process client.
        statement.setReadBigInts(!raw || safeIntegers);
        const result = statement.run(...query.params);
        if (raw) rows = result;
        counts?.push(0);
        continue;
      }
      // A sort or aggregate can scan the entire table before yielding its first row.
      if (canceled()) break;
      statement.setReadBigInts(safeIntegers);
      let count = 0;
      // Node 23.11 returns objects and has no array mode. Atomic batches use objects.
      if (values || statement.setReturnArrays) statement.setReturnArrays(values ?? false);
      iterator = statement.iterate(...query.params);
      for (const row of iterator) {
        let rowBytes = 0;
        for (const key in row) {
          const value = row[key];
          rowBytes += typeof value === "string" ? value.length * 2
            : ArrayBuffer.isView(value) ? value.byteLength : 8;
        }
        if (rows.length > 0 && (rows.length >= 16384 || bytes + rowBytes > 8 * 1024 * 1024)) {
          // Build the next batch during receipt, but allow only one unacknowledged message.
          if (pendingBatch) Atomics.wait(received, 0, 0);
          if (canceled()) break;
          Atomics.store(received, 0, 0);
          parentPort.postMessage({ id, rows, more: true });
          rows = [];
          bytes = 0;
          pendingBatch = true;
        }
        rows.push(row);
        count++;
        bytes += rowBytes;
      }
      counts?.push(count);
    }
    if (pendingBatch) Atomics.wait(received, 0, 0);
    if (atomic) {
      db.exec("COMMIT");
      atomic = false;
    }
    const isTransaction = lost !== undefined || db.isTransaction;
    const wal = !request.connectionSetting && isTransaction === false ? observeWal() : undefined;
    if (counts) parentPort.postMessage({ id, rows, counts, isTransaction, ...(wal === undefined ? {} : { wal }), ...timing() });
    else parentPort.postMessage({ id, rows: canceled() ? [] : rows, isTransaction, ...(wal === undefined ? {} : { wal }), ...timing() });
  } catch (error) {
    // A step that throws leaves its statement active; an active write blocks every later COMMIT.
    try {
      iterator?.return();
    } catch {}
    if (atomic && db.isTransaction !== false) {
      // Never lend a connection with a failed rollback to another writer.
      try {
        db.exec("ROLLBACK");
      } catch (rollback) {
        // Older node:sqlite versions lack isTransaction, and SQLite can roll back on its own.
        if (!/no transaction is active/i.test(rollback.message)) {
          try { db.close(); } catch {}
          db = undefined;
          parentPort.close();
        }
      }
    }
    // A failed iterator can report its previous SQLite error when the statement is reused.
    statements.delete(sql);
    const failure = { operation, ...describe(error) };
    if (owned && db?.isTransaction === false) lost = failure;
    const isTransaction = fenced ? undefined : lost !== undefined || db?.isTransaction;
    const wal = !request.connectionSetting && isTransaction === false ? observeWal() : undefined;
    parentPort.postMessage({ id, error: failure, isTransaction, ...(wal === undefined ? {} : { wal }), ...timing() });
  }
});
`;

const workerClients = new WeakSet<Client.SqlClient>();
const AtomicWrite = Context.Reference<boolean>("@t3tools/shared/nodeSqliteClient/AtomicWrite", {
  defaultValue: () => false,
});

/** Jones: a setting of the connection itself, which no transaction's failure may refuse. */
const ConnectionSetting = Context.Reference<boolean>(
  "@t3tools/shared/nodeSqliteClient/ConnectionSetting",
  { defaultValue: () => false },
);

/** Hold one writer reservation across a failed batch and any ordered retries. */
export const withAtomicBatches = Effect.fn("SqliteClient.withAtomicBatches")(function* <A, E, R>(
  sql: Client.SqlClient,
  use: (batch: Client.SqlClient["batch"]) => Effect.Effect<A, E, R>,
) {
  if (
    !workerClients.has(sql) ||
    (yield* ReadOnly) ||
    Option.isSome(yield* Effect.serviceOption(sql.transactionService))
  ) {
    return yield* sql.withTransaction(
      Effect.suspend(() => use((statements) => sql.withTransaction(sql.batch(statements)))),
    );
  }
  // The worker owns BEGIN/COMMIT. Bind only the submitted batches to the
  // reservation so the caller cannot run other SQL outside their transactions.
  return yield* Effect.scoped(
    Effect.flatMap(sql.reserve, (connection) =>
      use((statements) =>
        sql
          .batch(statements)
          .pipe(
            Effect.provideService(sql.transactionService, [connection, 0]),
            Effect.provideService(AtomicWrite, true),
          ),
      ),
    ),
  );
});

interface WorkerStatement {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
  readonly cached: boolean;
}

type WorkerQuery = WorkerStatement & { readonly values: boolean; readonly raw: boolean };

type WorkerInput =
  | WorkerQuery
  | { readonly batch: ReadonlyArray<WorkerStatement>; readonly atomic?: boolean };

type WorkerRequest = WorkerInput & {
  readonly id: number;
  readonly safeIntegers: boolean;
  readonly received: Int32Array;
  readonly savepoints: ReadonlyArray<string>;
  /** Ends the transaction, even one SQLite already ended. */
  readonly cleanup?: boolean;
  /** First statement of a reader lease: an earlier lease's failure no longer applies. */
  readonly newLease?: boolean;
  /** Runs even while a lost transaction awaits its cleanup. */
  readonly connectionSetting?: boolean;
};

const postWorkerRequest = (worker: NodeWorkerThreads.Worker, request: WorkerRequest) => {
  // Batched statements carry their own cache decision.
  const message =
    "sql" in request
      ? { ...request, cached: request.cached && !hasLargeBinding(request.params) }
      : request;
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
  worker.postMessage(message);
};

interface WorkerFailure {
  readonly message: string;
  readonly code?: unknown;
  readonly errcode?: unknown;
  readonly errstr?: unknown;
}

type WorkerStartup =
  | { readonly type: "ready"; readonly isTransaction?: boolean; readonly workerTimeMs?: number }
  | ({ readonly type: "unavailable" } & WorkerFailure);

type WorkerWalObservation =
  | {
      readonly ok: true;
      readonly log: number;
      readonly checkpointed: number;
      readonly journalSizeLimit: number;
      readonly oversized: boolean | null;
    }
  | {
      readonly ok: false;
      readonly journalSizeLimit?: number | undefined;
    };

interface WalObservationCarrier {
  wal: WorkerWalObservation | undefined;
  seq: number | undefined;
  inTransaction: boolean | undefined;
}

/** Jones: per-operation carrier for a piggybacked writer WAL observation. */
const WalObservation = Context.Reference<WalObservationCarrier | undefined>(
  "@t3tools/shared/nodeSqliteClient/WalObservation",
  { defaultValue: () => undefined },
);

type WorkerReply =
  | {
      readonly id: number;
      readonly isTransaction?: boolean;
      readonly wal?: WorkerWalObservation;
      readonly rows: ReadonlyArray<any>;
      readonly more?: boolean;
      readonly counts?: ReadonlyArray<number>;
      readonly durationMs?: number;
      readonly sentAtMs?: number;
    }
  | {
      readonly id: number;
      readonly isTransaction?: boolean;
      readonly wal?: WorkerWalObservation;
      readonly durationMs?: number;
      readonly sentAtMs?: number;
      readonly error: WorkerFailure & { readonly operation: "open" | "prepare" | "execute" };
    };

const workerFailureMessages = {
  open: "Failed to open database",
  prepare: "Failed to prepare statement",
  execute: "Failed to execute statement",
} as const;

const failed = (cause: unknown, message: string, operation: string) =>
  new SqlError.SqlError({ reason: classifyError(cause, message, operation) });

const failedWith = (
  { message, code, errcode, errstr }: WorkerFailure,
  operation: keyof typeof workerFailureMessages,
) =>
  failed(
    Object.assign(new Error(message), { code, errcode, errstr }),
    workerFailureMessages[operation],
    operation,
  );

const isNoTransactionError = (error: SqlError.SqlError): boolean => {
  const cause = error.reason.cause;
  const message =
    typeof cause === "string"
      ? cause
      : Predicate.hasProperty(cause, "message") && typeof cause.message === "string"
        ? cause.message
        : "";
  return /no transaction is active/i.test(message);
};

// SQLite ends a transaction itself on errors like SQLITE_FULL or SQLITE_IOERR, leaving its ROLLBACK moot.
// A savepoint rollback still fails then, so an enclosing transaction cannot go on writing outside one.
const quietRollback = (
  sql: string,
  effect: Effect.Effect<ReadonlyArray<any>, SqlError.SqlError>,
): Effect.Effect<ReadonlyArray<any>, SqlError.SqlError> =>
  plainRollback.test(sql)
    ? Effect.catchIf(effect, isNoTransactionError, () => Effect.succeed([]))
    : effect;

// Read-transaction cleanup succeeds after worker exit because it can no longer change anything.
const endsReadTransaction = (sql: string) => /^\s*ROLLBACK\b|^\s*COMMIT\b/i.test(sql);

// WAL readers run concurrently; one worker serialized every read behind the slowest transaction.
const READER_POOL_SIZE = 4;
const READER_STARTUP_TIMEOUT = Duration.seconds(10);
const READER_RETRY_DELAY = Duration.seconds(1);
const READER_RETRY_MAX_DELAY = Duration.minutes(1);

/** Cancel a read and release its worker if it is parked waiting to acknowledge a batch. */
const wakeCanceledRead = (received: Int32Array) => {
  Atomics.store(received, 1, 1);
  Atomics.store(received, 0, 1);
  Atomics.notify(received, 0);
};

type WhileWaiting = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

const NFS_SUPER_MAGIC = 0x6969;
const NFS_FLUSH_INTERVAL = Duration.millis(10);

// On Linux NFS, releasing a file lock waits until the process's writes to that file reach the server.
// A page another connection dirties meanwhile, often in the mmapped -shm, stays until the kernel's 5 s
// writeback, and the lock with it. Flush the files while a worker request waits.
const makeNfsFlusher = Effect.fnUntraced(function* (filename: string) {
  const passThrough: WhileWaiting = (effect) => effect;
  if ((yield* HostProcess.Platform) !== "linux") return passThrough;

  const requested = yield* Latch.make(false);
  const files = new Map<string, NodeFSP.FileHandle>();
  let onNfs = true;
  let waiting = 0;

  // Closing any descriptor of a file drops all of the process's locks on it, so these stay open
  // until every connection has closed. Create the flusher before the connections.
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      files.values(),
      (file) => Effect.promise(() => file.close().catch(() => undefined)),
      { discard: true },
    ),
  );

  const flush = async (path: string) => {
    try {
      let file = files.get(path);
      if (file === undefined) {
        file = await NodeFSP.open(path, "r");
        files.set(path, file);
      }
      await file.sync();
    } catch {
      // The -wal and -shm files appear with the first WAL access; the next pass retries.
    }
  };

  yield* Effect.gen(function* () {
    yield* requested.await;
    const type = yield* Effect.promise(() =>
      NodeFSP.statfs(filename).then(
        (stats) => stats.type,
        () => undefined,
      ),
    );
    if (type !== NFS_SUPER_MAGIC) {
      onNfs = false;
      return;
    }
    while (true) {
      yield* requested.await;
      yield* Effect.sleep(NFS_FLUSH_INTERVAL);
      if (waiting === 0) {
        requested.closeUnsafe();
        continue;
      }
      for (const suffix of ["-shm", "-wal", ""]) {
        yield* Effect.uninterruptible(Effect.promise(() => flush(filename + suffix)));
      }
    }
  }).pipe(Effect.forkScoped);

  const whileWaiting: WhileWaiting = (effect) =>
    onNfs
      ? Effect.acquireUseRelease(
          Effect.sync(() => {
            waiting++;
            requested.openUnsafe();
          }),
          () => effect,
          () =>
            Effect.sync(() => {
              waiting--;
            }),
        )
      : effect;
  return whileWaiting;
});

// Bind transactions to one worker; fail after its exit instead of resuming outside the transaction on a replacement.
const makeWorkerConnection = Effect.fnUntraced(function* (options: {
  readonly filename: string;
  readonly role: "reader" | "writer";
  readonly readOnly: boolean;
  readonly observeWal?: boolean;
  readonly whileWaiting: WhileWaiting;
  readonly onReply?: (inTransaction: boolean | undefined) => void;
  readonly canClose?: () => boolean;
  readonly onUnprovedRetirement?: () => void;
  /** Jones: runs once an abandoned transaction is confirmed rolled back. */
  readonly onReset?: () => void;
}) {
  const label = options.role === "reader" ? "Database reader" : "Database writer";
  const readOnly = options.readOnly;
  let current:
    | {
        readonly worker: NodeWorkerThreads.Worker;
        readonly connection: SqlConnection.Connection;
        readonly started: Promise<WorkerStartup>;
        readonly resetWriter: Effect.Effect<void, SqlError.SqlError>;
      }
    | undefined;
  let nextRequestId = 0;
  let nextWalReplySeq = 0;
  let newLease = false;
  // Materialize nested savepoints with the next statement; empty jobs need no worker round trip.
  const pendingSavepoints: string[] = [];
  // A worker exit is terminal. Only a live worker can recover its native handle.
  let writerFailure: SqlError.SqlError | undefined;
  // Retired generations remain owned until termination completes, even after current is cleared.
  const ownedReaders = new Map<NodeWorkerThreads.Worker, Promise<boolean> | undefined>();
  let readerRetirementUnproved = false;
  const retire = (worker: NodeWorkerThreads.Worker): Promise<boolean> => {
    if (current?.worker === worker) current = undefined;
    const pending = ownedReaders.get(worker);
    if (pending !== undefined) return pending;
    const cleanup = retireReaderWorker(worker).then((proved) => {
      if (proved) ownedReaders.delete(worker);
      else {
        readerRetirementUnproved = true;
        options.onUnprovedRetirement?.();
      }
      return proved;
    });
    ownedReaders.set(worker, cleanup);
    return cleanup;
  };

  const start = () => {
    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: {
        filename: options.filename,
        readOnly,
        requireWal: options.role === "reader",
        observeWal: options.observeWal === true,
        allowExtension: false,
        prepareCacheSize: 200,
      },
    });
    if (options.role === "reader") ownedReaders.set(worker, undefined);
    let announce: (startup: WorkerStartup) => void = () => {};
    const started = new Promise<WorkerStartup>((resolve) => {
      announce = resolve;
    });
    let stoppedMessage: string | undefined;
    let transactionState: boolean | undefined;
    const pending = new Map<
      number,
      {
        readonly endsTransaction: boolean;
        readonly connectionSetting: boolean;
        readonly walObservation: WalObservationCarrier | undefined;
        readonly received: Int32Array;
        readonly rows: Array<unknown>;
        readonly resume: (reply: WorkerReply) => void;
      }
    >();
    const recordTransactionState = (state: boolean | undefined) => {
      transactionState = state;
      options.onReply?.(state);
    };
    const stop = (message: string) => {
      if (stoppedMessage !== undefined) return;
      stoppedMessage = message;
      if (options.role === "writer") {
        writerFailure ??= failedWith({ message }, "execute");
        transactionState = undefined;
      }
      announce({ type: "unavailable", message });
      if (current?.worker === worker) current = undefined;
      if (options.role === "reader") void retire(worker);
      for (const [id, request] of pending) {
        if (options.role === "reader") wakeCanceledRead(request.received);
        request.resume(
          request.endsTransaction
            ? { id, rows: [] }
            : { id, error: { operation: "execute", message } },
        );
      }
      pending.clear();
    };
    worker.on("message", (reply: WorkerReply | WorkerStartup) => {
      if ("type" in reply) {
        if (reply.type === "ready" && pending.size === 0)
          recordTransactionState(reply.isTransaction);
        announce(reply);
        if (pending.size === 0) worker.unref();
        return;
      }
      const request = pending.get(reply.id);
      if (request === undefined) return;
      if ("rows" in reply && reply.more) {
        for (const row of reply.rows) request.rows.push(row);
        Atomics.store(request.received, 0, 1);
        Atomics.notify(request.received, 0);
        return;
      }
      pending.delete(reply.id);
      if (pending.size === 0) worker.unref();
      if (options.role === "writer" && !request.connectionSetting) {
        const seq = ++nextWalReplySeq;
        if (request.walObservation !== undefined) {
          request.walObservation.wal = reply.wal;
          request.walObservation.seq = seq;
          request.walObservation.inTransaction = reply.isTransaction;
        }
      }
      recordTransactionState(
        pending.size === 0 && typeof reply.isTransaction === "boolean"
          ? reply.isTransaction
          : undefined,
      );
      if ("rows" in reply && request.rows.length > 0) {
        for (const row of reply.rows) request.rows.push(row);
        request.resume({ ...reply, rows: request.rows });
      } else {
        request.resume(reply);
      }
    });
    worker.on("error", (cause) => stop(`${label} failed: ${cause.message}`));
    worker.on("exit", (code) => stop(`${label} exited with code ${code}`));

    const request = (input: WorkerInput | "reset-writer") =>
      Effect.withFiber<ReadonlyArray<any>, SqlError.SqlError>((fiber) => {
        const reset = input === "reset-writer";
        const connectionSetting = reset || fiber.getRef(ConnectionSetting);
        const walObservation =
          options.role === "writer" && !connectionSetting
            ? fiber.getRef(WalObservation)
            : undefined;
        // Clear any earlier observation on this carrier before attempting a new send,
        // so an early failure or postWorkerRequest throw cannot reuse a previous group's WAL.
        if (walObservation !== undefined) {
          walObservation.wal = undefined;
          walObservation.seq = undefined;
          walObservation.inTransaction = undefined;
        }
        if (writerFailure !== undefined) return Effect.fail(writerFailure);
        // A COMMIT that never reached a writer must fail; only its ROLLBACK is moot.
        const endsTransaction =
          !reset &&
          "sql" in input &&
          (readOnly ? endsReadTransaction(input.sql) : /^\s*ROLLBACK\b/i.test(input.sql));
        if (stoppedMessage !== undefined) {
          return endsTransaction
            ? Effect.succeed([])
            : Effect.fail(failedWith({ message: stoppedMessage }, "execute"));
        }
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        const reply = Effect.callback<ReadonlyArray<any>, SqlError.SqlError>((resume) => {
          const id = nextRequestId++;
          // A late batch acknowledgment in slot 0 must not clear the cancellation flag in slot 1.
          const received = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
          pending.set(id, {
            endsTransaction,
            connectionSetting,
            walObservation,
            received,
            rows: [],
            resume: (reply) => {
              if ("error" in reply)
                return resume(Effect.fail(failedWith(reply.error, reply.error.operation)));
              if (reset && reply.isTransaction !== false) {
                return resume(
                  Effect.fail(
                    failedWith({ message: "SQLite writer did not confirm autocommit" }, "open"),
                  ),
                );
              }
              if (!reply.counts) return resume(Effect.succeed(reply.rows));
              let offset = 0;
              return resume(
                Effect.succeed(
                  reply.counts.map((count) => {
                    const rows = reply.rows.slice(offset, offset + count);
                    offset += count;
                    return rows;
                  }),
                ),
              );
            },
          });
          if (pending.size === 1) worker.ref();
          // Internal settings cannot change transaction state or require a lease reset.
          if (options.role === "writer" && (reset || !connectionSetting))
            transactionState = undefined;
          try {
            if (reset) {
              // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers have no target origin.
              worker.postMessage({ type: "reset-writer", id });
            } else {
              postWorkerRequest(worker, {
                ...input,
                id,
                safeIntegers,
                received,
                // A setting is no part of the caller's transaction, so it must not open its savepoint.
                savepoints: connectionSetting ? [] : [...pendingSavepoints],
                cleanup: "sql" in input && isCleanup(input.sql),
                newLease,
                connectionSetting,
              });
              newLease = false;
              // An unsent savepoint must stay queued, or its rollback would target an older sibling's.
              if (!connectionSetting) pendingSavepoints.length = 0;
            }
          } catch (cause) {
            pending.delete(id);
            if (pending.size === 0) worker.unref();
            resume(Effect.die(cause));
          }
          // Writes run to the end; a read's cancellation flag lets the worker stop early.
          if (options.role === "writer") return;
          return Effect.sync(() => {
            Atomics.store(received, 1, 1);
          });
        });
        // A posted write runs to the end, as it did on the event loop; the caller and its lock
        // must not move on while the worker is still applying it. Reads stay cancellable.
        return options.whileWaiting(
          options.role === "writer" ? Effect.uninterruptible(reply) : reply,
        );
      });

    const resetWriter = Effect.uninterruptible(
      Effect.suspend(() => {
        if (writerFailure !== undefined) return Effect.fail(writerFailure);
        if (transactionState === false) return Effect.void;
        return request("reset-writer").pipe(
          Effect.andThen(Effect.sync(() => options.onReset?.())),
          Effect.catchCause((cause) => {
            writerFailure ??= new SqlError.SqlError({
              reason: new SqlError.ConnectionError({
                cause,
                operation: "open",
                message: "SQLite writer recovery failed",
              }),
            });
            return Effect.fail(writerFailure);
          }),
        );
      }),
    );

    const connection = Function.identity<SqlConnection.Connection>({
      execute(sql, params, rowTransform) {
        const effect = request({ sql, params, cached: true, values: false, raw: false });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      ...(options.role === "writer" && {
        // SqlClient.batch already owns a span for the group.
        executeBatch: Effect.fnUntraced(function* (statements) {
          if (yield* AtomicWrite) {
            const batch = statements.map(([sql, params]) => ({
              sql,
              params,
              cached: !hasLargeBinding(params),
            }));
            return yield* request({ batch, atomic: true });
          }
          let batch: WorkerStatement[] = [];
          const groups = [batch];
          let hasLarge = false;
          for (const [sql, params] of statements) {
            const large = hasLargeBinding(params);
            // Avoid cloning multiple large snapshots in one synchronous postMessage.
            if (large && hasLarge) {
              batch = [];
              groups.push(batch);
            }
            batch.push({ sql, params, cached: !large });
            hasLarge ||= large;
          }
          if (groups.length === 1) return yield* request({ batch });
          const results = yield* Effect.forEach(groups, (group) => request({ batch: group }));
          return results.flat();
        }),
      }),
      executeRaw(sql, params) {
        return request({ sql, params, cached: true, values: false, raw: true });
      },
      executeValues(sql, params) {
        return request({ sql, params, cached: true, values: true, raw: false });
      },
      executeValuesUnprepared(sql, params) {
        return request({ sql, params: params ?? [], cached: false, values: true, raw: false });
      },
      executeUnprepared(sql, params, rowTransform) {
        // Read snapshots need deferred BEGIN; readonly connections reject IMMEDIATE and EXCLUSIVE.
        const statement = readOnly && /^\s*BEGIN\b/i.test(sql) ? "BEGIN" : sql;
        const effect = Effect.suspend(() => {
          if (options.role === "writer" && statement === LEASE_ROLLBACK) return Effect.succeed([]);
          if (!readOnly && /^SAVEPOINT effect_sql_\d+$/.test(statement)) {
            pendingSavepoints.push(statement);
            return Effect.succeed([]);
          }
          const rollback = /^ROLLBACK TO SAVEPOINT (effect_sql_\d+)$/.exec(statement);
          if (rollback !== null) {
            const pending = pendingSavepoints.lastIndexOf(`SAVEPOINT ${rollback[1]}`);
            if (pending !== -1) {
              pendingSavepoints.splice(pending);
              return Effect.succeed([]);
            }
          }
          if (statement === "COMMIT" || statement === "ROLLBACK") pendingSavepoints.length = 0;
          return quietRollback(
            statement,
            request({
              sql: statement,
              params: params ?? [],
              cached: false,
              values: false,
              raw: false,
            }),
          );
        });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
    current = { worker, connection, started, resetWriter };
    return current;
  };

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      if (options.role === "reader") {
        // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- The finalizer retires every owned reader together; the configured pool size bounds the set.
        const results = await Promise.all([...ownedReaders.keys()].map(retire));
        if (readerRetirementUnproved || results.some((proved) => !proved)) {
          options.onUnprovedRetirement?.();
          throw new Error("SQLite reader termination remains unproved");
        }
        return;
      }
      const open = current;
      if (open === undefined) return;
      if (options.role === "writer") {
        if (options.canClose?.() === false)
          throw new Error("SQLite writer retained because reader termination is unproved");
        await new Promise<void>((resolve) => {
          open.worker.once("exit", () => resolve());
          open.worker.ref();
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
          open.worker.postMessage({ type: "close" });
        });
      }
      await open.worker.terminate();
    }),
  );

  const acquire: Effect.Effect<SqlConnection.Connection, SqlError.SqlError> = Effect.suspend(() => {
    if (options.role === "reader") {
      if (readerRetirementUnproved)
        return Effect.fail(
          failedWith(
            {
              message: "Database reader termination remains unproved",
              code: RETIREMENT_UNPROVED,
            },
            "open",
          ),
        );
      const pending = [...ownedReaders.values()].filter((entry) => entry !== undefined);
      if (pending.length > 0)
        return Effect.withFiber((fiber) =>
          (Context.get(fiber.context, ReadOnly) ?? Function.identity)(
            // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- Awaits retirements that are already running; nothing new starts here.
            Effect.promise(() => Promise.all(pending)),
          ),
        ).pipe(Effect.andThen(acquire));
    }
    if (writerFailure !== undefined) return Effect.fail(writerFailure);
    let entry: NonNullable<typeof current>;
    try {
      entry = current ?? start();
    } catch (cause) {
      return Effect.fail(failed(cause, workerFailureMessages.open, "open"));
    }
    const started = Effect.promise(() => entry.started);
    return Effect.flatMap(
      Effect.withFiber((fiber) => {
        const restore = Context.get(fiber.context, ReadOnly) ?? Function.identity;
        // Readers fall back to the writer; the writer has no fallback, so a slow disk only delays it.
        return restore(
          options.role === "reader"
            ? Effect.timeoutOption(started, READER_STARTUP_TIMEOUT)
            : Effect.asSome(started),
        );
      }),
      (startup): Effect.Effect<SqlConnection.Connection, SqlError.SqlError> => {
        const outcome = Option.getOrUndefined(startup);
        if (outcome?.type === "ready") {
          // A late ready event must not hand out a worker retired by another acquire timeout.
          newLease = options.role === "reader";
          return current === entry
            ? Effect.succeed(entry.connection)
            : Effect.fail(failedWith({ message: `${label} stopped while starting` }, "open"));
        }
        retire(entry.worker);
        return Effect.fail(
          failedWith(
            outcome ?? {
              message: `${label} did not open the database within ${Duration.toMillis(READER_STARTUP_TIMEOUT)} ms`,
            },
            "open",
          ),
        );
      },
    );
  });
  return {
    acquire,
    latestWalReplySeq: () => nextWalReplySeq,
    resetWriter: Effect.suspend(() => {
      pendingSavepoints.length = 0;
      return writerFailure !== undefined
        ? Effect.fail(writerFailure)
        : (current?.resetWriter ?? Effect.void);
    }),
  };
});

const startFailure = (error: SqlError.SqlError) => {
  const cause = error.reason.cause;
  return {
    reason: cause instanceof Error ? cause.message : error.message,
    permanent:
      Predicate.hasProperty(cause, "code") &&
      (cause.code === NOT_WAL || cause.code === RETIREMENT_UNPROVED),
  };
};

// A reader that cannot start turns off the whole pool, so routing never picks a dead slot, until
// one background retry starts it again.
const makeReader = Effect.fnUntraced(function* (
  filename: string,
  pool: { unavailable: boolean },
  onUnprovedRetirement: () => void,
  whileWaiting: WhileWaiting,
) {
  const { acquire } = yield* makeWorkerConnection({
    filename,
    role: "reader",
    readOnly: true,
    whileWaiting,
    onUnprovedRetirement,
  });
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<never>();

  const recover = (delay: Duration.Duration): Effect.Effect<void> =>
    Effect.sleep(delay).pipe(
      Effect.andThen(acquire),
      Effect.matchEffect({
        onSuccess: () =>
          Effect.suspend(() => {
            pool.unavailable = false;
            return Effect.logInfo(
              "SQLite reader worker available again; reads use the reader workers",
            );
          }),
        onFailure: (error) => {
          const { reason, permanent } = startFailure(error);
          return permanent
            ? Effect.logInfo(
                "SQLite reader worker retries stopped permanently; reads use the writer",
                { reason },
              )
            : recover(Duration.min(Duration.times(delay, 2), READER_RETRY_MAX_DELAY));
        },
      }),
    );

  return Effect.suspend((): Effect.Effect<SqlConnection.Connection | undefined> =>
    pool.unavailable
      ? Effect.undefined
      : acquire.pipe(
          Effect.map((connection) => (pool.unavailable ? undefined : connection)),
          Effect.catch((error) => {
            if (pool.unavailable) return Effect.undefined;
            pool.unavailable = true;
            const { reason, permanent } = startFailure(error);
            // Pool state belongs to the client: never log or retry with the failed read's services.
            return Effect.logWarning("SQLite reader worker unavailable; reads use the writer", {
              reason,
            }).pipe(
              Effect.andThen(
                permanent ? Effect.void : Effect.forkIn(recover(READER_RETRY_DELAY), scope),
              ),
              Effect.updateContext((_: Context.Context<never>) => context),
              Effect.as(undefined),
            );
          }),
        ),
  );
});

// A checkpoint copies WAL pages into the database and syncs it. On the writer's thread every
// write would wait for that sync, so a second connection checkpoints beside the writes.
const makeJonesReader = Effect.fnUntraced(function* (
  options: SqliteClientConfig,
  slotId = 0,
  management?: Semaphore.Semaphore,
  onUnprovedRetirement: (worker: NodeWorkerThreads.Worker) => void = () => {},
  onProvedRetirement: (worker: NodeWorkerThreads.Worker) => void = () => {},
  onUnavailable: () => void = () => {},
  whileWaiting: WhileWaiting = (effect) => effect,
) {
  let current:
    | {
        readonly worker: NodeWorkerThreads.Worker;
        readonly connection: SqlConnection.Connection;
        readonly started: Promise<WorkerStartup>;
        readonly stop: (message: string) => void;
        readonly settled: () => Promise<void> | undefined;
        readonly ready: () => boolean;
        readonly stopped: () => boolean;
        readonly exited: () => boolean;
      }
    | undefined;
  const clock = yield* Clock.Clock;
  let unavailable = false;
  let closed = false;
  let retiring: Promise<void> | undefined;
  let retryAt = 0n;
  let retryDelayMs = 1000;
  let nextRequestId = 0;
  let newLease = false;
  let generation = 0;
  let retirementProved = true;
  // Workers whose bounded termination failed; each stays owned until its termination completes.
  const unprovedWorkers = new Set<NodeWorkerThreads.Worker>();
  const recoveryListeners = new Set<() => void>();
  const retirementTimeoutMs = Duration.toMillis(
    Duration.fromInputUnsafe(options.readerRetirementTimeout ?? Duration.seconds(10)),
  );
  /** Resolves with bounded proof; late completion still returns a quarantined slot to service. */
  const retireWorker = (worker: NodeWorkerThreads.Worker): Promise<boolean> => {
    const retirement = beginReaderWorkerRetirement(worker, retirementTimeoutMs);
    let settledAsUnproved = false;
    let completedAsProved = false;
    void retirement.completion.then((proved) => {
      // A rejected termination is not an exit: the slot stays quarantined for this scope.
      if (!proved) return;
      completedAsProved = true;
      const wasUnproved = unprovedWorkers.delete(worker);
      if (wasUnproved) onProvedRetirement(worker);
      if (!wasUnproved && !settledAsUnproved) return;
      retirementProved = unprovedWorkers.size === 0;
      // Permanent failures of an unpooled reader keep their own policy.
      if (closed || !retirementProved || options.readerPool === undefined) return;
      unavailable = false;
      retryAt = clock.monotonicTimeNanosUnsafe() + BigInt(retryDelayMs) * 1000000n;
      retryDelayMs = Math.min(retryDelayMs * 2, 30000);
      for (const listener of recoveryListeners) {
        try {
          listener();
        } catch {}
      }
    });
    return retirement.bounded.then((proved) => {
      if (proved || completedAsProved) {
        retirementProved = unprovedWorkers.size === 0;
        return true;
      }
      settledAsUnproved = true;
      unprovedWorkers.add(worker);
      retirementProved = false;
      unavailable = true;
      onUnprovedRetirement(worker);
      return false;
    });
  };

  const start = () => {
    const startupSentAt = Number(clock.monotonicTimeNanosUnsafe()) / 1e6;
    let offsetMs: number | undefined;
    let uncertaintyMs: number | undefined;
    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: {
        filename: options.filename,
        readOnly: true,
        requireWal: true,
        allowExtension: false,
        prepareCacheSize: 200,
      },
    });
    generation++;
    let exited = false;
    const settledWaiters = new Set<() => void>();
    const notifySettled = () => {
      if (pending.size !== 0) return;
      for (const resume of settledWaiters) resume();
      settledWaiters.clear();
    };
    let announce: (startup: WorkerStartup) => void = () => {};
    const started = new Promise<WorkerStartup>((resolve) => {
      announce = resolve;
    });
    let ready = false;
    let stoppedMessage: string | undefined;
    const pending = new Map<
      number,
      {
        readonly endsTransaction: boolean;
        readonly received: Int32Array;
        readonly rows: Array<unknown>;
        readonly resume: (reply: WorkerReply) => void;
      }
    >();
    const stop = (message: string) => {
      if (stoppedMessage !== undefined) return;
      stoppedMessage = message;
      ready = false;
      announce({ type: "unavailable", message });
      for (const [id, request] of pending) {
        // Replies are ignored from here on; release a worker parked on batch acknowledgment.
        wakeCanceledRead(request.received);
        request.resume(
          request.endsTransaction
            ? { id, rows: [] }
            : { id, error: { operation: "execute", message } },
        );
      }
      pending.clear();
      notifySettled();
    };
    worker.on("message", (reply: WorkerReply | WorkerStartup) => {
      if (stoppedMessage !== undefined) return;
      if ("type" in reply) {
        ready = reply.type === "ready";
        if (reply.type === "ready" && reply.workerTimeMs !== undefined) {
          const receivedAt = Number(clock.monotonicTimeNanosUnsafe()) / 1e6;
          offsetMs = (startupSentAt + receivedAt) / 2 - reply.workerTimeMs;
          uncertaintyMs = (receivedAt - startupSentAt) / 2;
        }
        announce(reply);
        if (pending.size === 0) worker.unref();
        return;
      }
      const request = pending.get(reply.id);
      if (request === undefined) return;
      if ("rows" in reply && reply.more) {
        for (const row of reply.rows) request.rows.push(row);
        Atomics.store(request.received, 0, 1);
        Atomics.notify(request.received, 0);
        return;
      }
      pending.delete(reply.id);
      notifySettled();
      if (pending.size === 0) worker.unref();
      if ("rows" in reply && request.rows.length > 0) {
        for (const row of reply.rows) request.rows.push(row);
        request.resume({ ...reply, rows: request.rows });
      } else request.resume(reply);
    });
    worker.on("error", (cause) => stop(`Database reader failed: ${cause.message}`));
    worker.on("exit", (code) => {
      exited = true;
      stop(`Database reader exited with code ${code}`);
      if (current?.worker === worker) {
        current = undefined;
        if (options.readerPool && !closed) {
          retryAt = clock.monotonicTimeNanosUnsafe() + BigInt(retryDelayMs) * 1000000n;
          retryDelayMs = Math.min(retryDelayMs * 2, 30000);
        }
      }
    });

    const request = (input: WorkerQuery) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError.SqlError>((fiber) => {
        const endsTransaction = endsReadTransaction(input.sql);
        if (stoppedMessage !== undefined) {
          return endsTransaction
            ? Effect.succeed([])
            : Effect.fail(
                failed(new Error(stoppedMessage), workerFailureMessages.execute, "execute"),
              );
        }
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        const requestedAt = clock.monotonicTimeNanosUnsafe();
        const priority = fiber.getRef(ReadPriority);
        const observe = (
          phase: "execute" | "reply",
          durationMs: number,
          outcome: "ok" | "failed",
          uncertainty?: number,
        ) => {
          try {
            options.readerPool?.observe?.({
              phase,
              priority,
              slotId,
              generation,
              durationMs,
              outcome,
              queueDepth: 0,
              ...(phase === "reply" ? { estimated: true } : {}),
              ...(uncertainty === undefined ? {} : { uncertaintyMs: uncertainty }),
            });
          } catch {}
        };
        return whileWaiting(
          Effect.uninterruptible(
            Effect.callback<ReadonlyArray<any>, SqlError.SqlError>((resume) => {
              const id = nextRequestId++;
              // The worker reads its cancellation flag from slot 1; these reads never set it.
              const received = new Int32Array(
                new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT),
              );
              pending.set(id, {
                received,
                rows: [],
                endsTransaction,
                resume: (reply) => {
                  const elapsed = Number(clock.monotonicTimeNanosUnsafe() - requestedAt) / 1e6;
                  const execution = reply.durationMs;
                  if (execution !== undefined) {
                    observe("execute", execution, "rows" in reply ? "ok" : "failed");
                    // Startup bounds the clock offset; transfer estimates retain that uncertainty.
                    const transfer =
                      reply.sentAtMs !== undefined && offsetMs !== undefined
                        ? Number(clock.monotonicTimeNanosUnsafe()) / 1e6 -
                          (reply.sentAtMs + offsetMs)
                        : elapsed - execution;
                    observe(
                      "reply",
                      Math.max(0, transfer),
                      "rows" in reply ? "ok" : "failed",
                      uncertaintyMs ?? elapsed,
                    );
                  }
                  if ("rows" in reply) {
                    resume(Effect.succeed(reply.rows));
                    return;
                  }
                  const { operation, message, ...codes } = reply.error;
                  resume(
                    Effect.fail(
                      failed(
                        Object.assign(new Error(message), codes),
                        workerFailureMessages[operation],
                        operation,
                      ),
                    ),
                  );
                },
              });
              if (pending.size === 1) worker.ref();
              try {
                // Read transactions send their savepoint controls directly on the leased connection.
                postWorkerRequest(worker, {
                  ...input,
                  id,
                  safeIntegers,
                  received,
                  savepoints: [],
                  cleanup: isCleanup(input.sql),
                  newLease,
                });
                newLease = false;
              } catch (cause) {
                pending.delete(id);
                notifySettled();
                resume(Effect.fail(failed(cause, workerFailureMessages.execute, "execute")));
              }
            }),
          ),
        );
      });

    const connection = Function.identity<SqlConnection.Connection>({
      execute(sql, params, rowTransform) {
        const effect = request({ sql, params, cached: true, values: false, raw: false });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeRaw(sql, params) {
        return request({ sql, params, cached: true, values: false, raw: true });
      },
      executeValues(sql, params) {
        return request({ sql, params, cached: true, values: true, raw: false });
      },
      executeValuesUnprepared(sql, params) {
        return request({ sql, params: params ?? [], cached: false, values: true, raw: false });
      },
      executeUnprepared(sql, params, rowTransform) {
        // Read snapshots need deferred BEGIN; readonly connections reject IMMEDIATE and EXCLUSIVE.
        const statement = /^\s*BEGIN\b/i.test(sql) ? "BEGIN" : sql;
        const effect = request({
          sql: statement,
          params: params ?? [],
          cached: false,
          values: false,
          raw: false,
        });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
    current = {
      worker,
      connection,
      started,
      stop,
      ready: () => ready,
      stopped: () => stoppedMessage !== undefined,
      exited: () => exited,
      // Already received replies need no asynchronous barrier. A live request still
      // registers a waiter before its slot can be reused or retired.
      settled: () =>
        pending.size === 0
          ? undefined
          : new Promise<void>((resolve) => settledWaiters.add(resolve)),
    };
    return current;
  };

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      const reader = current;
      current = undefined;
      reader?.stop("Database reader scope closed");
      if (reader !== undefined) await retireWorker(reader.worker);
      await retiring;
      if (unprovedWorkers.size > 0) throw new Error("SQLite reader termination remains unproved");
    }),
  );

  const startupTimeout = Duration.fromInputUnsafe(
    options.readerStartupTimeout ?? Duration.seconds(10),
  );

  const turnOff = (reader: typeof current, reason: string, permanent = true) =>
    Effect.suspend(() => {
      if (reader !== undefined) {
        if (current !== reader) return Effect.undefined;
        current = undefined;
        retirementProved = false;
        // Retire before terminating: a queued ready/reply cannot revive this connection.
        reader.stop(reason);
        // Failed or timed-out cleanup quarantines the slot until termination completes.
        const cleanup = retireWorker(reader.worker).then(() => {});
        retiring = cleanup;
        void cleanup.then(() => {
          if (retiring === cleanup) retiring = undefined;
        });
      }
      if (unavailable) return Effect.undefined;
      unavailable = permanent;
      if (permanent) onUnavailable();
      if (!permanent) {
        // Retry on later demand only, after cleanup and a capped exponential cooldown.
        retryAt = clock.monotonicTimeNanosUnsafe() + BigInt(retryDelayMs) * 1000000n;
        retryDelayMs = Math.min(retryDelayMs * 2, 30000);
      }
      return Effect.logWarning("SQLite reader worker unavailable", {
        reason,
        readerFailureMode: options.readerFailureMode ?? "fallback",
      }).pipe(Effect.as(undefined));
    });

  const acquire = Effect.suspend((): Effect.Effect<SqlConnection.Connection | undefined> => {
    if (closed || unavailable || retiring !== undefined) return Effect.undefined;
    if (clock.monotonicTimeNanosUnsafe() < retryAt) return Effect.undefined;
    let reader: NonNullable<typeof current>;
    try {
      reader = current ?? start();
    } catch (cause) {
      return turnOff(undefined, String(cause), options.readerPool === undefined);
    }
    return Effect.flatMap(
      Effect.withFiber((fiber) => {
        const restore = Context.get(fiber.context, ReadOnly) ?? Function.identity;
        return restore(
          Effect.timeoutOption(
            Effect.promise(() => reader.started),
            startupTimeout,
          ),
        );
      }),
      (startup): Effect.Effect<SqlConnection.Connection | undefined> =>
        // A late ready event must not hand out a worker retired by another acquire timeout.
        closed || unavailable || current !== reader
          ? Effect.undefined
          : Option.isSome(startup) && startup.value.type === "ready"
            ? Effect.sync(() => {
                retryDelayMs = 1000;
                newLease = true;
                return reader.connection;
              })
            : turnOff(
                reader,
                Option.isSome(startup) && startup.value.type === "unavailable"
                  ? startup.value.message
                  : `worker did not open the database within ${Duration.toMillis(startupTimeout)} ms`,
                options.readerPool === undefined && Option.isSome(startup),
              ),
    );
  });
  const awaitRetirement = Effect.suspend(() => {
    const pending = retiring;
    return pending === undefined ? Effect.void : Effect.promise(() => pending);
  });
  const managed = <A>(effect: Effect.Effect<A>) =>
    management === undefined ? effect : management.withPermits(1)(effect);
  const interruptibleAcquire = acquire.pipe(
    Effect.onInterrupt(() => turnOff(current, "SQLite reader startup interrupted", false)),
  );
  const coldAcquire = managed(
    options.readerPool
      ? interruptibleAcquire.pipe(Effect.ensuring(awaitRetirement))
      : interruptibleAcquire,
  );
  // Every lease takes its connection here or from `acquire`, and leases of one reader never overlap.
  const readyConnection = () => {
    if (!current?.ready() || closed || unavailable || retiring !== undefined) return undefined;
    newLease = true;
    return current.connection;
  };
  return {
    readyConnection,
    acquire: Effect.suspend(() => {
      const connection = readyConnection();
      return connection === undefined ? coldAcquire : Effect.succeed(connection);
    }),
    generation: () => generation,
    available: () =>
      !closed &&
      !unavailable &&
      retiring === undefined &&
      clock.monotonicTimeNanosUnsafe() >= retryAt,
    retire: (reason: string) =>
      managed(turnOff(current, reason, false).pipe(Effect.andThen(awaitRetirement))),
    settled: Effect.gen(function* () {
      const reader = current;
      const pending = reader?.settled();
      if (pending !== undefined) yield* Effect.promise(() => pending);
      if (reader !== undefined && reader.stopped() && !reader.exited()) {
        yield* managed(
          turnOff(reader, "SQLite reader stopped without exit proof", false).pipe(
            Effect.andThen(awaitRetirement),
          ),
        );
      }
      yield* awaitRetirement;
      return retirementProved;
    }),
    onRecovered: (listener: () => void) => {
      recoveryListeners.add(listener);
      return () => {
        recoveryListeners.delete(listener);
      };
    },
    isRetirementProved: () =>
      retiring === undefined && unprovedWorkers.size === 0 && retirementProved,
  };
});

const CHECKPOINT_FRAMES = 4_000;
// Under synchronous=NORMAL, app crashes lose nothing (WAL stays in the OS page cache), while
// power loss or a kernel panic can roll back commits since the last completed checkpoint without
// corruption. This targets a 30 s sync attempt; a pinned reader can delay sync indefinitely.
const CHECKPOINT_MAX_AGE_MS = 30_000;
const CHECKPOINT_NOTIFY_MS = 50;
// If checkpoints fall behind constant writes, the writer checkpoints itself, delaying writes only.
// Sized well above CHECKPOINT_FRAMES because PASSIVE runs during active writes leave a tail that
// grows the WAL across passes until a quiet gap lets it reset.
const WRITER_BACKSTOP_FRAMES = 20_000;

const checkpointWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let db;
let frames;
let passive;
let deadline;
let lastAttempt = 0;
const check = (force) => {
  if (db === undefined) {
    db = new DatabaseSync(workerData.filename);
    db.exec("PRAGMA busy_timeout = 5000;");
    // macOS requires F_FULLFSYNC to flush the drive cache.
    db.exec("PRAGMA checkpoint_fullfsync = ON;");
    frames = db.prepare("PRAGMA wal_checkpoint(NOOP)");
    passive = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
  }
  let state = frames.get();
  // While a reader pins the WAL, count new frames instead of retrying on every writer reply.
  if (state.log >= 0 && state.log < lastAttempt) lastAttempt = 0;
  const added = state.log - Math.max(state.checkpointed, lastAttempt);
  const attempted = added >= workerData.frames || (force && state.log > state.checkpointed);
  if (attempted) {
    lastAttempt = state.log;
    passive.get();
    state = frames.get();
    if (state.log >= 0 && state.log < lastAttempt) lastAttempt = 0;
  }
  const pending = state.busy || state.log > state.checkpointed;
  if (force || attempted || !pending) {
    clearTimeout(deadline);
    deadline = undefined;
  }
  // Retry even if a reader pinned frame zero and writes have stopped.
  if (pending) deadline ??= setTimeout(() => run(true), workerData.maxAgeMs);
  else lastAttempt = 0;
  parentPort.postMessage({ type: "checked", log: state.log, checkpointed: state.checkpointed });
};
const run = (force) => {
  try {
    check(force);
  } catch (error) {
    parentPort.postMessage({ type: "failed", message: String(error && error.message ? error.message : error) });
  }
};
parentPort.on("message", () => run(false));
`;

// Returns the writer's per-statement notification, or undefined when the writer checkpoints alone.
const startCheckpointWorker = Effect.fnUntraced(function* (
  filename: string,
  writer: SqlConnection.Connection,
) {
  const warn = (reason: string) =>
    Effect.logWarning("SQLite checkpoint worker unavailable; the writer checkpoints its own WAL", {
      reason,
    });
  const [row] = yield* writer.executeUnprepared(
    "SELECT sqlite_version() AS version",
    [],
    undefined,
  );
  const version = String(row?.version);
  const [major = 0, minor = 0] = version.split(".").map(Number);
  // Older SQLite treats NOOP as PASSIVE, so counting frames would checkpoint on every write.
  if (major < 3 || (major === 3 && minor < 51)) {
    yield* warn(`SQLite ${version} has no NOOP checkpoint`);
    return undefined;
  }
  const started = Result.try(
    () =>
      new NodeWorkerThreads.Worker(checkpointWorkerSource, {
        eval: true,
        workerData: {
          filename,
          frames: CHECKPOINT_FRAMES,
          maxAgeMs: CHECKPOINT_MAX_AGE_MS,
        },
      }),
  );
  if (Result.isFailure(started)) {
    yield* warn(String(started.failure));
    return undefined;
  }
  const worker = started.success;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let stopped = false;
  const stop = (reason: string) => {
    if (stopped) return;
    stopped = true;
    void worker.terminate();
    runFork(warn(reason));
  };
  worker.on("message", (message: { readonly type?: unknown; readonly message?: unknown }) => {
    if (message?.type === "failed") stop(String(message.message));
  });
  worker.on("error", (cause) => stop(cause.message));
  worker.on("exit", (code) => stop(`exited with code ${code}`));
  // Attaching the "message" listener starts and re-refs the worker port, so unref after listeners are registered.
  worker.unref();
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      stopped = true;
      return worker.terminate();
    }),
  );
  let scheduled = false;
  return () => {
    if (stopped || scheduled) return;
    scheduled = true;
    // Writes in the window share one check, which also runs after the last write.
    // oxlint-disable-next-line effecttsgo/global-timers -- Called from the writer's reply callback, outside a fiber.
    setTimeout(() => {
      scheduled = false;
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      if (!stopped) worker.postMessage(0);
    }, CHECKPOINT_NOTIFY_MS);
  };
});

// Jones's coordinated checkpoint worker keeps its own cadence: its admission and backpressure
// accounting were qualified at 1000 frames with an idle catch-up, not upstream's 4000 frames for
// uncoordinated writers. It shares upstream's 30 s maximum age for frames below that threshold.
const JONES_CHECKPOINT_FRAMES = 1000;
const CHECKPOINT_IDLE_MS = 100;
const CHECKPOINT_BUSY_TIMEOUT_MS = 1000;
const CHECKPOINT_BACKPRESSURE_FRAMES = 32_768;
const WAL_LIMIT_RETRY_MAX_MS = 5_000;

const readSafeSqliteInteger = (value: unknown) => {
  const number = typeof value === "bigint" ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) ? number : undefined;
};

// A missing WAL is within every limit; any other stat failure reaches the caller.
const walExceedsLimit = (filename: string, limit: number): boolean => {
  try {
    return NodeFS.statSync(filename + "-wal").size > limit;
  } catch (cause) {
    if (Predicate.hasProperty(cause, "code") && cause.code === "ENOENT") return false;
    throw cause;
  }
};

// Evaluated source also works in bundles and single-executable builds.
const jonesCheckpointWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const { statSync } = require("node:fs");
let db;
let frames;
let checkpoint;
let truncate;
let journalSizeLimit = -1;
let generation = 0;
let nextTruncateId = 0;
let pendingTruncate;
let pendingBarriers = 0;
let idle;
const initialize = () => {
  if (db !== undefined) return;
  // The writer switches to WAL after constructing the client.
  db = new DatabaseSync(workerData.filename);
  // Bound startup contention before the first lock-taking prepare.
  db.exec("PRAGMA busy_timeout = " + workerData.busyTimeoutMs + ";");
  const mode = String(db.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase();
  if (mode !== "wal") throw new Error("database uses journal_mode " + mode + ", not wal");
  // macOS requires F_FULLFSYNC to flush the drive cache.
  db.exec("PRAGMA checkpoint_fullfsync = ON;");
  frames = db.prepare("PRAGMA wal_checkpoint(NOOP)");
  checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
  truncate = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)");
  db.exec("PRAGMA busy_timeout = 5000;");
};
const atCeiling = (state) => state.log >= workerData.backpressureFrames;
const exceedsSizeLimit = () =>
  journalSizeLimit >= 0 && statSync(workerData.filename + "-wal").size > journalSizeLimit;
const schedule = (state, blocked) => {
  if (blocked || state.log - state.checkpointed >= workerData.frames) {
    idle = setTimeout(() => check(undefined, undefined, true), workerData.idleMs);
  }
};
const check = (id, nextJournalSizeLimit, force, nextGeneration = generation) => {
  initialize();
  if (Number.isSafeInteger(nextGeneration)) generation = Math.max(generation, nextGeneration);
  if (Number.isSafeInteger(nextJournalSizeLimit)) journalSizeLimit = nextJournalSizeLimit;
  let state = frames.get();
  let attempted = false;
  const oversized = exceedsSizeLimit();
  if (force || state.log - state.checkpointed >= workerData.frames || oversized) {
    attempted = checkpoint.get().busy === 0;
    state = frames.get();
  }
  if (state.checkpointed === state.log && (atCeiling(state) || oversized)) {
    pendingTruncate = { truncateId: ++nextTruncateId, checkId: id, generation, state, attempted };
    parentPort.postMessage({
      type: "truncate-request",
      truncateId: pendingTruncate.truncateId,
      checkId: id,
      generation,
      ...state,
    });
    return;
  }
  const blocked = (atCeiling(state) || oversized) && state.checkpointed < state.log;
  parentPort.postMessage({ type: "checkpoint", id, generation, ...state, blocked, attempted });
  schedule(state, blocked);
};
const finishTruncate = (truncateId) => {
  if (pendingTruncate === undefined || pendingTruncate.truncateId !== truncateId) return;
  const pending = pendingTruncate;
  parentPort.postMessage({ type: "truncate-start", truncateId });
  let busy;
  // Admission is paused here; a pinned reader must not make truncation wait.
  db.exec("PRAGMA busy_timeout = 0;");
  try {
    busy = truncate.get().busy !== 0;
  } finally {
    db.exec("PRAGMA busy_timeout = 5000;");
  }
  const state = frames.get();
  const blocked = (atCeiling(state) && (busy || state.checkpointed < state.log)) || exceedsSizeLimit();
  pendingTruncate = undefined;
  parentPort.postMessage({
    type: "checkpoint",
    id: pending.checkId,
    generation: pending.generation,
    truncateId,
    ...state,
    blocked,
    attempted: pending.attempted,
  });
  while (pendingBarriers > 0) {
    pendingBarriers--;
    parentPort.postMessage("barrier");
  }
  schedule(state, blocked);
};
parentPort.on("message", (request) => {
  clearTimeout(idle);
  if (request && request.type === "truncate") {
    finishTruncate(request.truncateId);
    return;
  }
  const isBarrier = request === "barrier";
  if (pendingTruncate !== undefined) {
    if (isBarrier) pendingBarriers++;
    else if (request && request.type === "check") {
      // Retire the request without labeling the pending snapshot with a newer generation.
      parentPort.postMessage({
        type: "checkpoint",
        id: request.id,
        generation: pendingTruncate.generation,
        ...pendingTruncate.state,
        blocked: true,
      });
    }
    return;
  }
  const input = request && typeof request === "object" ? request : {};
  check(input.id, input.journalSizeLimit, input.force, input.generation);
  if (isBarrier) {
    if (pendingTruncate !== undefined) pendingBarriers++;
    else parentPort.postMessage("barrier");
  }
});
`;

const startJonesCheckpointWorker = Effect.fnUntraced(function* (
  filename: string,
  writer: NodeSqlite.DatabaseSync,
  readers: CheckpointReaderAdmission,
) {
  const warn = (reason: string) =>
    Effect.logWarning(
      "SQLite checkpoint worker unavailable; checkpoints run on the main connection",
      { reason },
    );
  if (typeof writer.isTransaction !== "boolean" || typeof writer.setAuthorizer !== "function") {
    yield* warn("Node SQLite lacks transaction-state or statement-authorizer support");
    return undefined;
  }
  // These are the writer's first statements, before callers set their own wait.
  writer.exec("PRAGMA busy_timeout = 5000;");
  const version = String(writer.prepare("SELECT sqlite_version() AS version").get()?.version);
  const [major = 0, minor = 0] = version.split(".").map(Number);
  // Older SQLite treats NOOP as PASSIVE, which would checkpoint on the writer.
  if (major < 3 || (major === 3 && minor < 51)) {
    yield* warn(`SQLite ${version} has no NOOP checkpoint`);
    return undefined;
  }
  const frames = writer.prepare("PRAGMA wal_checkpoint(NOOP)");
  const sizeLimit = writer.prepare("PRAGMA journal_size_limit");
  const started = Result.try(
    () =>
      new NodeWorkerThreads.Worker(jonesCheckpointWorkerSource, {
        eval: true,
        workerData: {
          filename,
          frames: JONES_CHECKPOINT_FRAMES,
          backpressureFrames: CHECKPOINT_BACKPRESSURE_FRAMES,
          busyTimeoutMs: CHECKPOINT_BUSY_TIMEOUT_MS,
          idleMs: CHECKPOINT_IDLE_MS,
        },
      }),
  );
  if (Result.isFailure(started)) {
    yield* warn(String(started.failure));
    return undefined;
  }
  const worker = started.success;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let stopped = false;
  let generation = 0;
  let nextId = 0;
  let inFlight: number | undefined;
  let checkAgain = false;
  let blocked = false;
  let log = 0;
  let checkpointed = 0;
  let unknown = false;
  let truncate: { id: number; acknowledged: boolean } | undefined;
  let lastWriterSizeLimitExceeded: boolean | null = null;
  readers.onSnapshot(() => ({
    logFrames: unknown || stopped ? null : log,
    checkpointedFrames: unknown || stopped ? null : checkpointed,
    frameLimitReached: unknown || stopped ? null : log >= CHECKPOINT_BACKPRESSURE_FRAMES,
    lastWriterSizeLimitExceeded,
    checkPending: !stopped && inFlight !== undefined,
    truncatePending: !stopped && truncate !== undefined,
    truncateAcknowledged: !stopped && truncate?.acknowledged === true,
  }));
  type Waiter = { resume: () => void; cancelled: boolean };
  const waiters: Array<Waiter> = [];
  let elected: Waiter | undefined;
  const publishReaders = () => {
    if (stopped) return;
    readers.updateUnsafe({
      generation,
      state: unknown
        ? "uncertain"
        : truncate !== undefined
          ? "truncate"
          : blocked || log >= CHECKPOINT_BACKPRESSURE_FRAMES
            ? "pressure"
            : "open",
    });
  };
  const gated = () =>
    !stopped &&
    !writer.isTransaction &&
    (unknown || blocked || truncate !== undefined || log >= CHECKPOINT_BACKPRESSURE_FRAMES);
  const wake = () => {
    if (!gated() && elected === undefined) {
      elected = waiters.shift();
      elected?.resume();
    }
    if (waiters.length === 0 && elected === undefined) worker.unref();
  };
  const release = (waiter: Waiter) => {
    waiter.cancelled = true;
    const index = waiters.indexOf(waiter);
    if (index !== -1) waiters.splice(index, 1);
    if (elected === waiter) elected = undefined;
    wake();
  };
  let restored = false;
  const restoreFallback = () => {
    if (restored) return;
    try {
      writer.exec(`PRAGMA wal_autocheckpoint = ${JONES_CHECKPOINT_FRAMES};`);
      const frames = readSafeSqliteInteger(
        writer.prepare("PRAGMA wal_autocheckpoint").get()?.wal_autocheckpoint,
      );
      restored = frames === JONES_CHECKPOINT_FRAMES;
      if (restored) readers.updateUnsafe({ generation, state: "restored" });
    } catch {
      // Reads stay held; the next write tries again.
    }
  };
  const handBack = (reason: string) => {
    if (stopped) return;
    stopped = true;
    truncate = undefined;
    generation++;
    readers.updateUnsafe({ generation, state: "uncertain" });
    restoreFallback();
    wake();
    runFork(warn(reason));
  };
  const send = (message: unknown) => {
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      worker.postMessage(message);
    } catch (cause) {
      handBack(String(cause));
    }
  };
  const acknowledge = () => {
    if (truncate === undefined || truncate.acknowledged || stopped || writer.isTransaction) return;
    truncate.acknowledged = true;
    send({ type: "truncate", truncateId: truncate.id });
  };
  const observe = () => {
    try {
      const state = frames.get();
      const nextLog = readSafeSqliteInteger(state?.log);
      const nextCheckpointed = readSafeSqliteInteger(state?.checkpointed);
      if (nextLog === undefined || nextCheckpointed === undefined)
        throw new Error("Invalid WAL frame counts");
      log = nextLog;
      checkpointed = nextCheckpointed;
      unknown = false;
      const limit = readSafeSqliteInteger(sizeLimit.get()?.journal_size_limit);
      lastWriterSizeLimitExceeded =
        limit !== undefined && limit >= 0 ? walExceedsLimit(filename, limit) : null;
      if (lastWriterSizeLimitExceeded) blocked = true;
    } catch {
      lastWriterSizeLimitExceeded = null;
      unknown = true;
    }
  };
  const request = (force = false) => {
    if (stopped || writer.isTransaction) return;
    if (truncate !== undefined) {
      acknowledge();
      return;
    }
    if (inFlight !== undefined) {
      checkAgain = true;
      return;
    }
    if (!force && !gated() && log - checkpointed < JONES_CHECKPOINT_FRAMES) return;
    inFlight = ++nextId;
    try {
      send({
        type: "check",
        id: inFlight,
        generation,
        journalSizeLimit: readSafeSqliteInteger(sizeLimit.get()?.journal_size_limit),
        force: force || gated(),
      });
    } catch (cause) {
      handBack(String(cause));
    }
  };
  const check = () => {
    if (stopped) restoreFallback();
    if (stopped || writer.isTransaction) return;
    generation++;
    observe();
    request();
    publishReaders();
    wake();
  };
  worker.on("error", (cause) => handBack(cause.message));
  worker.on("exit", (code) => handBack(`exited with code ${code}`));
  worker.on("message", (message: unknown) => {
    if (stopped || typeof message !== "object" || message === null || !("type" in message)) return;
    if (
      message.type === "truncate-request" &&
      "truncateId" in message &&
      typeof message.truncateId === "number"
    ) {
      truncate = { id: message.truncateId, acknowledged: false };
      blocked = true;
      publishReaders();
      acknowledge();
      return;
    }
    if (message.type !== "checkpoint") return;
    const completedTruncate =
      truncate !== undefined && "truncateId" in message && message.truncateId === truncate.id;
    if (completedTruncate) truncate = undefined;
    // An acknowledged truncate excludes new writer mutations, so its result is current.
    if (
      (completedTruncate || ("generation" in message && message.generation === generation)) &&
      "log" in message &&
      typeof message.log === "number" &&
      "checkpointed" in message &&
      typeof message.checkpointed === "number" &&
      "blocked" in message &&
      typeof message.blocked === "boolean"
    ) {
      log = message.log;
      checkpointed = message.checkpointed;
      blocked = message.blocked;
      unknown = false;
    }
    // Even a stale snapshot must retire its request so a newer check can run.
    if ("id" in message && message.id === inFlight) inFlight = undefined;
    if (checkAgain && inFlight === undefined) {
      checkAgain = false;
      request(true);
    }
    publishReaders();
    wake();
  });
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      stopped = true;
      restored = true;
      truncate = undefined;
      wake();
      return worker.terminate();
    }),
  );
  writer.exec("PRAGMA wal_autocheckpoint = 0;");
  observe();
  publishReaders();
  let releaseCheck: ReturnType<typeof setImmediate> | undefined;
  readers.onReaderReleased(() => {
    if (releaseCheck !== undefined || stopped) return;
    releaseCheck = setImmediate(() => {
      releaseCheck = undefined;
      if (!stopped) check();
    });
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (releaseCheck !== undefined) clearImmediate(releaseCheck);
      readers.onReaderReleased(() => {});
    }),
  );
  worker.unref();

  const runWithAdmission = <A, E>(
    execute: () => Exit.Exit<A, E>,
    admitted?: Waiter,
  ): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      if (!gated()) {
        // Release the election after executing; its successor must see the new WAL state.
        try {
          return execute();
        } finally {
          if (admitted !== undefined) release(admitted);
        }
      }
      if (admitted !== undefined) release(admitted);
      const waiter: Waiter = { resume: () => {}, cancelled: false };
      const wait = Effect.uninterruptibleMask((restore) =>
        Effect.withFiber((fiber) =>
          (fiber.getRef(TransactionAcquire)?.restore ?? restore)(
            Effect.callback<void>(function (this: Scheduler.Scheduler, resume) {
              const dispatcher = this.makeDispatcher();
              waiter.resume = () => {
                dispatcher.scheduleTask(() => {
                  if (!waiter.cancelled) resume(Effect.void);
                }, 0);
              };
              waiters.push(waiter);
              worker.ref();
              request(true);
              wake();
              return Effect.sync(() => release(waiter));
            }),
          ),
        ),
      );
      return wait.pipe(
        Effect.flatMap(() => runWithAdmission(execute, waiter)),
        Effect.onInterrupt(() => Effect.sync(() => release(waiter))),
      );
    });
  return { check, runWithAdmission };
});

// Worker replies carry transaction state and piggybacked WAL observations from the actual writer connection.
const startJonesAsyncCheckpointWorker = Effect.fnUntraced(function* (
  filename: string,
  writer: SqlConnection.Connection,
  readers: CheckpointReaderAdmission,
  inTransaction: () => boolean,
  transactionStateAvailable: () => boolean,
  latestWalReplySeq?: () => number,
) {
  const query = (sql: string) =>
    Effect.provideService(writer.executeUnprepared(sql, [], undefined), ConnectionSetting, true);
  const [versionRow] = yield* query("SELECT sqlite_version() AS version");
  const [major = 0, minor = 0] = String(versionRow?.version).split(".").map(Number);
  // NOOP on older SQLite is PASSIVE: keep SQLite's own bounded fallback there.
  if (!transactionStateAvailable() || major < 3 || (major === 3 && minor < 51)) {
    yield* query(`PRAGMA wal_autocheckpoint = ${JONES_CHECKPOINT_FRAMES}`);
    return undefined;
  }
  const worker = yield* Effect.try({
    try: () =>
      new NodeWorkerThreads.Worker(jonesCheckpointWorkerSource, {
        eval: true,
        workerData: {
          filename,
          frames: JONES_CHECKPOINT_FRAMES,
          backpressureFrames: CHECKPOINT_BACKPRESSURE_FRAMES,
          busyTimeoutMs: CHECKPOINT_BUSY_TIMEOUT_MS,
          idleMs: CHECKPOINT_IDLE_MS,
        },
      }),
    catch: (cause) => failed(cause, "Failed to start checkpoint worker", "open"),
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (worker === undefined) {
    yield* query(`PRAGMA wal_autocheckpoint = ${JONES_CHECKPOINT_FRAMES}`);
    return undefined;
  }
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let generation = 0;
  let nextId = 0;
  let inFlight: number | undefined;
  let truncate: number | undefined;
  let acknowledged = false;
  let active = 0;
  let lastObservedWalSeq = 0;
  let readerReleasePending = false;
  let stopped = false;
  let closed = false;
  let fallbackReady = false;
  let fallbackFailure: SqlError.SqlError | undefined;
  let pressure = false;
  let uncertain = false;
  let log = 0;
  let checkpointed = 0;
  let sizeLimit: number | undefined;
  let refreshingSizeLimit = false;
  let sizeLimitRetry: ReturnType<typeof setTimeout> | undefined;
  let sizeLimitRetryMs = CHECKPOINT_IDLE_MS;
  let retryFailure: SqlError.SqlError | undefined;
  let lastWriterSizeLimitExceeded: boolean | null = null;
  let sampled = false;
  readers.onSnapshot(() => ({
    logFrames: !sampled || uncertain || stopped ? null : log,
    checkpointedFrames: !sampled || uncertain || stopped ? null : checkpointed,
    frameLimitReached:
      !sampled || uncertain || stopped ? null : log >= CHECKPOINT_BACKPRESSURE_FRAMES,
    lastWriterSizeLimitExceeded,
    checkPending: !stopped && inFlight !== undefined,
    truncatePending: !stopped && truncate !== undefined,
    truncateAcknowledged: !stopped && truncate !== undefined && acknowledged,
  }));
  const listeners = new Set<(sizeLimitFailure?: SqlError.SqlError) => void>();
  const age = makeCheckpointAge(CHECKPOINT_MAX_AGE_MS, () => request());
  // Writes during a copy leave a tail. Past the threshold, copying it lets the log restart.
  const restartable = () => log >= JONES_CHECKPOINT_FRAMES && log > checkpointed;
  const publish = (sizeLimitFailure?: SqlError.SqlError) => {
    age.waiting(!stopped && log > checkpointed);
    readers.updateUnsafe({
      generation,
      state: stopped
        ? fallbackReady
          ? "restored"
          : "uncertain"
        : uncertain
          ? "uncertain"
          : truncate !== undefined
            ? "truncate"
            : pressure
              ? "pressure"
              : "open",
    });
    for (const listener of listeners) listener(sizeLimitFailure);
  };
  let restoring = false;
  const restoreFallback = () => {
    if (restoring || fallbackReady || closed) return;
    restoring = true;
    fallbackFailure = undefined;
    // Retirement proof precedes reopening admission: an errored worker may still be truncating.
    runFork(
      Effect.tryPromise({
        try: () => worker.terminate(),
        catch: (cause) => failed(cause, "Checkpoint retirement is unproved", "close"),
      }).pipe(
        Effect.andThen(query(`PRAGMA wal_autocheckpoint = ${JONES_CHECKPOINT_FRAMES}`)),
        Effect.andThen(query("PRAGMA wal_autocheckpoint")),
        Effect.tap((rows) =>
          Effect.sync(() => {
            fallbackReady = Number(rows[0]?.wal_autocheckpoint) === JONES_CHECKPOINT_FRAMES;
            if (!fallbackReady)
              fallbackFailure = failed(
                new Error("Checkpoint fallback was not restored"),
                "Checkpoint fallback was not restored",
                "execute",
              );
            publish();
          }),
        ),
        Effect.catch((cause) =>
          Effect.sync(() => {
            fallbackFailure = cause;
            publish();
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            restoring = false;
          }),
        ),
      ),
    );
  };
  const handBack = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(sizeLimitRetry);
    retryFailure = undefined;
    generation++;
    publish();
    restoreFallback();
  };
  const send = (message: unknown) => {
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers have no target origin.
      worker.postMessage(message);
    } catch {
      handBack();
    }
  };
  const acknowledge = () => {
    if (stopped || active > 0 || inTransaction() || truncate === undefined || acknowledged) return;
    acknowledged = true;
    send({ type: "truncate", truncateId: truncate });
  };
  const refreshSizeLimit = () => {
    // The limit is connection-local. Recover it on the writer while admission is closed.
    const refreshGeneration = generation;
    refreshingSizeLimit = true;
    runFork(
      query("PRAGMA journal_size_limit").pipe(
        Effect.exit,
        Effect.flatMap((reply) =>
          Effect.sync(() => {
            refreshingSizeLimit = false;
            if (stopped) return;
            if (generation !== refreshGeneration) {
              request();
              return;
            }
            const limit = Exit.isSuccess(reply)
              ? readSafeSqliteInteger(reply.value[0]?.journal_size_limit)
              : undefined;
            if (limit === undefined) {
              const failure = failed(
                Exit.isFailure(reply) ? reply.cause : new Error("SQLite returned an invalid limit"),
                "Failed to read the SQLite writer journal size limit",
                "execute",
              );
              // Let a transient fault recover on the first retry. If that retry fails,
              // writers queued behind the current lease must not each wait another backoff.
              if (sizeLimitRetryMs > CHECKPOINT_IDLE_MS) retryFailure = failure;
              // Readers may be the only callers left. Retry at a bounded rate even without writes.
              // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- Checkpoint admission owns this timer and clears it on retirement.
              sizeLimitRetry = setTimeout(() => {
                sizeLimitRetry = undefined;
                retryFailure = undefined;
                request();
              }, sizeLimitRetryMs);
              sizeLimitRetry.unref();
              sizeLimitRetryMs = Math.min(sizeLimitRetryMs * 2, WAL_LIMIT_RETRY_MAX_MS);
              publish(failure);
              return;
            }
            sizeLimitRetryMs = CHECKPOINT_IDLE_MS;
            sizeLimit = limit;
            request();
          }),
        ),
      ),
    );
  };
  const request = (force = false) => {
    if (stopped || active > 0 || inTransaction()) return;
    if (truncate !== undefined) {
      acknowledge();
      return;
    }
    if (inFlight !== undefined || refreshingSizeLimit) return;
    const urgent =
      force || uncertain || pressure || age.due() || (readerReleasePending && restartable());
    readerReleasePending = false;
    if (!urgent && log - checkpointed < JONES_CHECKPOINT_FRAMES) return;
    if (uncertain && sizeLimit === undefined) {
      if (sizeLimitRetry === undefined) refreshSizeLimit();
      return;
    }
    age.requested();
    inFlight = ++nextId;
    send({ type: "check", id: inFlight, generation, journalSizeLimit: sizeLimit, force: urgent });
  };
  const applyWalObservation = (wal: WorkerWalObservation | undefined) => {
    // A file size error can leave the limit known. A missing limit disqualifies older checks.
    const walLimit = readSafeSqliteInteger(wal?.journalSizeLimit);
    sizeLimit = walLimit;
    if (wal?.ok !== true) {
      lastWriterSizeLimitExceeded = null;
      uncertain = true;
      return;
    }
    const nextLog = readSafeSqliteInteger(wal.log);
    const nextCheckpointed = readSafeSqliteInteger(wal.checkpointed);
    const oversizedValid =
      walLimit !== undefined &&
      (walLimit >= 0 ? typeof wal.oversized === "boolean" : wal.oversized === null);
    if (
      nextLog === undefined ||
      nextCheckpointed === undefined ||
      walLimit === undefined ||
      !oversizedValid
    ) {
      lastWriterSizeLimitExceeded = null;
      uncertain = true;
      return;
    }
    log = Math.max(0, nextLog);
    checkpointed = Math.max(0, nextCheckpointed);
    lastWriterSizeLimitExceeded = walLimit >= 0 ? wal.oversized : null;
    sampled = true;
    pressure = log >= CHECKPOINT_BACKPRESSURE_FRAMES || wal.oversized === true;
    uncertain = false;
  };
  const observeFallback = Effect.gen(function* () {
    if (stopped || inTransaction()) return;
    sizeLimit = undefined;
    const [state] = yield* query("PRAGMA wal_checkpoint(NOOP)");
    const [limit] = yield* query("PRAGMA journal_size_limit");
    const nextLog = readSafeSqliteInteger(state?.log);
    const nextCheckpointed = readSafeSqliteInteger(state?.checkpointed);
    const walLimit = readSafeSqliteInteger(limit?.journal_size_limit);
    sizeLimit = walLimit;
    if (nextLog === undefined || nextCheckpointed === undefined || walLimit === undefined) {
      lastWriterSizeLimitExceeded = null;
      uncertain = true;
    } else {
      log = Math.max(0, nextLog);
      checkpointed = Math.max(0, nextCheckpointed);
      // A failed size observation stays uncertain through the catchCause below.
      const oversized =
        walLimit >= 0
          ? yield* Effect.try({
              try: () => walExceedsLimit(filename, walLimit),
              catch: (cause) =>
                failed(cause, "Failed to observe checkpoint journal size", "execute"),
            })
          : false;
      lastWriterSizeLimitExceeded = walLimit >= 0 ? oversized : null;
      sampled = true;
      pressure = log >= CHECKPOINT_BACKPRESSURE_FRAMES || oversized;
      uncertain = false;
    }
  }).pipe(
    Effect.catchCause(() =>
      Effect.sync(() => {
        lastWriterSizeLimitExceeded = null;
        uncertain = true;
      }),
    ),
  );
  const observe = (carrier: WalObservationCarrier | undefined) =>
    latestWalReplySeq !== undefined
      ? Effect.sync(() => {
          if (stopped || inTransaction() || carrier?.inTransaction === true) return;
          if (carrier?.seq === undefined) {
            // Advance past replies already received so an older sibling's late observe cannot clear uncertainty.
            lastObservedWalSeq = Math.max(lastObservedWalSeq, latestWalReplySeq());
            applyWalObservation(undefined);
            return;
          }
          if (carrier.seq <= lastObservedWalSeq) return;
          lastObservedWalSeq = carrier.seq;
          applyWalObservation(carrier.wal);
        })
      : observeFallback;
  worker.on("error", handBack);
  worker.on("exit", handBack);
  worker.on("message", (message: unknown) => {
    if (stopped || message === null || typeof message !== "object" || !("type" in message)) return;
    const state = message as Record<string, unknown>;
    if (message.type === "truncate-request") {
      if (typeof state.truncateId !== "number" || !Number.isSafeInteger(state.truncateId)) return;
      truncate = state.truncateId;
      acknowledged = false;
      publish();
      acknowledge();
    } else if (message.type === "checkpoint") {
      const completed = truncate !== undefined && state.truncateId === truncate;
      const current = state.generation === generation;
      const answersCheck = inFlight !== undefined && state.id === inFlight;
      if (completed) {
        truncate = undefined;
        acknowledged = false;
      }
      // After an observation failure, only a check sent for the current limit can reopen admission.
      const writerIdle =
        (completed || current) &&
        active === 0 &&
        !inTransaction() &&
        (!uncertain || (current && answersCheck && sizeLimit !== undefined));
      if (writerIdle) {
        const nextLog = readSafeSqliteInteger(state.log);
        const nextCheckpointed = readSafeSqliteInteger(state.checkpointed);
        if (
          nextLog !== undefined &&
          nextCheckpointed !== undefined &&
          typeof state.blocked === "boolean"
        ) {
          log = Math.max(0, nextLog);
          checkpointed = Math.max(0, nextCheckpointed);
          sampled = true;
          pressure = state.blocked;
          uncertain = false;
        }
      }
      if (answersCheck) inFlight = undefined;
      // A reply sent while a reset is pending repeats an older attempt.
      if (truncate === undefined) {
        readers.outside.sample({
          logFrames: Number(state.log),
          checkpointedFrames: Number(state.checkpointed),
          blocked: state.blocked === true,
          attempted: state.attempted === true,
          writerIdle,
        });
      }
      publish();
      const stale = !completed && (!current || age.due());
      if (stale || readerReleasePending || (completed && uncertain))
        request(stale && restartable());
    }
  });
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      stopped = true;
      closed = true;
      clearTimeout(sizeLimitRetry);
      age.waiting(false);
      fallbackReady = false;
      readers.onReaderReleased(() => {});
      await worker.terminate();
    }),
  );
  yield* query("PRAGMA wal_autocheckpoint = 0");
  worker.unref();
  readers.onReaderReleased(() => {
    // A release can arrive after a checkpoint copied only part of the log and before its reply.
    // Keep the release pending until an idle writer can act on the latest frame counts.
    readerReleasePending = true;
    request();
  });
  const wait = Effect.callback<void, SqlError.SqlError>((resume) => {
    const ready = (sizeLimitFailure?: SqlError.SqlError) => {
      const failure = fallbackFailure ?? sizeLimitFailure;
      if (failure !== undefined) {
        listeners.delete(ready);
        worker.unref();
        resume(Effect.fail(failure));
        return;
      }
      if (
        inTransaction() ||
        (stopped
          ? fallbackReady
          : !uncertain && truncate === undefined && (!pressure || readers.outside.active()))
      ) {
        listeners.delete(ready);
        worker.unref();
        resume(Effect.void);
      }
    };
    // An earlier failure to restore answered the writes waiting then; this one tries again.
    if (fallbackFailure !== undefined) restoreFallback();
    listeners.add(ready);
    worker.ref();
    if (pressure || uncertain || truncate !== undefined) request(true);
    ready(retryFailure);
    return Effect.sync(() => {
      listeners.delete(ready);
      if (listeners.size === 0) worker.unref();
    });
  });
  const run = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E | SqlError.SqlError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Cancellation is restored only while waiting; a posted write and its observation drain.
        yield* Effect.withFiber((fiber) =>
          (fiber.getRef(TransactionAcquire)?.restore ?? restore)(wait),
        );
        active++;
        generation++;
        const carrier: WalObservationCarrier | undefined =
          latestWalReplySeq !== undefined
            ? { wal: undefined, seq: undefined, inTransaction: undefined }
            : undefined;
        const body =
          carrier !== undefined ? Effect.provideService(effect, WalObservation, carrier) : effect;
        return yield* body.pipe(
          Effect.ensuring(
            observe(carrier).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  active--;
                  publish();
                  request();
                  acknowledge();
                }),
              ),
            ),
          ),
        );
      }),
    );
  // A lease rollback bypasses `run`. The connection's journal size limit survives the rollback.
  const writerReset = () => {
    if (stopped) return;
    generation++;
    applyWalObservation(undefined);
    publish();
    request();
  };
  return { run, writerReset };
});

const make = Effect.fn("makeWithDatabase")(function* (
  options: SqliteClientConfig,
): Effect.fn.Return<Client.SqlClient, SqlError.SqlError, Scope.Scope | Reactivity.Reactivity> {
  yield* checkNodeSqliteCompat();

  const compiler = Statement.makeCompilerSqlite();
  const isFileDatabase = options.filename !== ":memory:" && options.filename !== "";

  const readerAdmission = makeCheckpointReaderAdmission(yield* makeOutsideReaderMonitor);
  // Pooled workers leave this set when late termination proves their exit; legacy readers stay sticky.
  const unprovedReaderWorkers = new Set<NodeWorkerThreads.Worker>();
  let legacyReaderRetirementUncertain = false;
  const isReaderRetirementUncertain = () =>
    legacyReaderRetirementUncertain || unprovedReaderWorkers.size > 0;
  // Jones: as `lost` in the writer worker, for the connection on this thread.
  let lostTransaction: Exit.Exit<never, SqlError.SqlError> | undefined;
  const makeConnection = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const db = yield* Effect.try({
      try: () =>
        new NodeSqlite.DatabaseSync(options.filename, {
          readOnly: options.readonly ?? false,
          allowExtension: false,
        }),
      catch: (cause) =>
        new SqlError.SqlError({
          reason: classifyError(cause, "Failed to open database", "open"),
        }),
    });
    yield* Scope.addFinalizer(
      scope,
      Effect.try({
        try: () => {
          if (isReaderRetirementUncertain())
            throw new Error("SQLite writer retained because reader termination is unproved");
          db.close();
        },
        catch: (cause) =>
          new SqlError.SqlError({
            reason: classifyError(cause, "Failed to close database", "close"),
          }),
      }).pipe(Effect.orDie),
    );
    // Started after the close finalizer, so the worker stops before the writer closes.
    const checkpoint =
      options.checkpointWorker && isFileDatabase
        ? yield* startJonesCheckpointWorker(options.filename, db, readerAdmission)
        : undefined;

    const statementReaderCache = new WeakMap<NodeSqlite.StatementSync, boolean>();
    interface CheckpointClassification {
      backpressure: boolean;
      check: boolean;
    }
    const checkpointClassifications = new WeakMap<
      NodeSqlite.StatementSync,
      CheckpointClassification
    >();
    const mutatingPragmasWithValues = new Set([
      "application_id",
      "auto_vacuum",
      "journal_mode",
      "schema_version",
      "user_version",
    ]);
    const mutatesPragma = (name: string | null, value: string | null) => {
      const pragma = name?.toLowerCase();
      if (pragma === undefined) return false;
      if (pragma === "incremental_vacuum" || pragma === "optimize") return true;
      if (pragma === "wal_checkpoint") return value?.toLowerCase() !== "noop";
      return value !== null && mutatingPragmasWithValues.has(pragma);
    };
    let activeClassification: CheckpointClassification | undefined;
    const withClassification = <A>(
      classification: CheckpointClassification | undefined,
      f: () => A,
    ): A => {
      if (classification === undefined) return f();
      const previous = activeClassification;
      activeClassification = classification;
      try {
        return f();
      } finally {
        activeClassification = previous;
      }
    };
    if (checkpoint !== undefined) {
      // SQLite may reprepare an expired statement while it executes. Keep this
      // callback installed and collect only around that statement's prepare/run.
      db.setAuthorizer((actionCode, action, argument) => {
        const classification = activeClassification;
        if (classification === undefined) return NodeSqlite.constants.SQLITE_OK;
        const constants = NodeSqlite.constants;
        if (actionCode === constants.SQLITE_TRANSACTION) {
          classification.backpressure ||= action === "BEGIN";
          classification.check ||= action === "COMMIT" || action === "ROLLBACK";
        } else if (actionCode === constants.SQLITE_SAVEPOINT) {
          classification.backpressure ||= action === "BEGIN";
          classification.check = true;
        } else if (actionCode === constants.SQLITE_PRAGMA && mutatesPragma(action, argument)) {
          classification.backpressure = true;
          classification.check = true;
        } else if (
          actionCode !== constants.SQLITE_READ &&
          actionCode !== constants.SQLITE_SELECT &&
          actionCode !== constants.SQLITE_FUNCTION &&
          actionCode !== constants.SQLITE_RECURSIVE &&
          actionCode !== constants.SQLITE_PRAGMA
        ) {
          classification.backpressure = true;
          classification.check = true;
        }
        return constants.SQLITE_OK;
      });
    }
    const hasRows = (statement: NodeSqlite.StatementSync): boolean => {
      const cached = statementReaderCache.get(statement);
      if (cached !== undefined) {
        return cached;
      }
      const value = statement.columns().length > 0 || incrementalVacuum.test(statement.sourceSQL);
      statementReaderCache.set(statement, value);
      return value;
    };

    const prepare = (sql: string) =>
      Effect.try({
        try: () => {
          const classification = { backpressure: false, check: false };
          const statement = withClassification(classification, () => db.prepare(sql));
          if (checkpoint !== undefined) checkpointClassifications.set(statement, classification);
          return statement;
        },
        catch: (cause) =>
          new SqlError.SqlError({
            reason: classifyError(cause, "Failed to prepare statement", "prepare"),
          }),
      });

    const prepareCache = yield* Cache.makeWith(prepare, {
      capacity: 200,
      // A transient prepare failure must not outlive the lock or missing schema.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(10) : Duration.zero),
    });

    const statementFor = (sql: string, params: ReadonlyArray<unknown>) =>
      hasLargeBinding(params) ? prepare(sql) : Cache.get(prepareCache, sql);

    const runStatement = (
      statement: NodeSqlite.StatementSync,
      params: ReadonlyArray<unknown>,
      mode: "rows" | "raw" | "values" = "rows",
    ) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError.SqlError>((fiber) => {
        const classification = checkpointClassifications.get(statement);
        const execute = () => {
          if (lostTransaction !== undefined) {
            if (!plainRollback.test(statement.sourceSQL)) return lostTransaction;
            lostTransaction = undefined;
          }
          const owned = db.isTransaction;
          let arrays = false;
          let result: Exit.Exit<ReadonlyArray<unknown>, SqlError.SqlError>;
          try {
            const value = withClassification(classification, () => {
              statement.setReadBigInts(Boolean(Context.get(fiber.context, Client.SafeIntegers)));
              if (hasRows(statement)) {
                arrays = mode === "values";
                if (arrays) statement.setReturnArrays(true);
                return statement.all(...(params as any));
              }
              // run() reports the connection's last insert rowid even for BEGIN. Converting
              // an unsafe rowid to a number can throw after the statement has taken effect.
              if (mode !== "raw") statement.setReadBigInts(true);
              const result = statement.run(...(params as any));
              return mode === "raw" ? (result as unknown as ReadonlyArray<unknown>) : [];
            });
            result = Exit.succeed(value);
          } catch (cause) {
            const failure = Exit.fail(
              new SqlError.SqlError({
                reason: classifyError(cause, "Failed to execute statement", "execute"),
              }),
            );
            if (owned && !db.isTransaction) lostTransaction = failure;
            result = failure;
          } finally {
            // OR FAIL may have committed earlier rows even when execution throws.
            if (classification?.check) checkpoint?.check();
          }
          if (arrays) {
            try {
              statement.setReturnArrays(false);
            } catch (cause) {
              return Exit.die(
                new SqlError.SqlError({
                  reason: classifyError(
                    cause,
                    "Failed to reset statement result mode",
                    "resetResultMode",
                  ),
                }),
              );
            }
          }
          return result;
        };
        return checkpoint !== undefined && classification?.backpressure
          ? checkpoint.runWithAdmission(execute)
          : execute();
      });

    const run = (sql: string, params: ReadonlyArray<unknown>, raw = false) =>
      Effect.flatMap(statementFor(sql, params), (statement) =>
        runStatement(statement, params, raw ? "raw" : "rows"),
      );
    const runValues = (sql: string, params: ReadonlyArray<unknown>) =>
      Effect.flatMap(statementFor(sql, params), (statement) =>
        runStatement(statement, params, "values"),
      );

    return Function.identity<SqlConnection.Connection>({
      execute(sql, params, rowTransform) {
        return rowTransform ? Effect.map(run(sql, params), rowTransform) : run(sql, params);
      },
      executeRaw(sql, params) {
        return run(sql, params, true);
      },
      executeValues(sql, params) {
        return runValues(sql, params);
      },
      executeValuesUnprepared(sql, params) {
        return Effect.flatMap(prepare(sql), (statement) =>
          runStatement(statement, params ?? [], "values"),
        );
      },
      executeUnprepared(sql, params, rowTransform) {
        const effect = quietRollback(
          sql,
          prepare(sql).pipe(Effect.flatMap((statement) => runStatement(statement, params ?? []))),
        );
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
  });

  const semaphore = yield* Semaphore.make(1);
  const writerWorker = options.writerWorker === true && isFileDatabase;
  const whileWaiting: WhileWaiting =
    isFileDatabase &&
    options.readonly !== true &&
    (writerWorker || options.readerWorker === true || options.readerPool !== undefined)
      ? yield* makeNfsFlusher(options.filename)
      : (effect) => effect;
  let checkpointAfterWrite: (() => void) | undefined;
  let checkpointAfterReset: (() => void) | undefined;
  let writerInTransaction = false;
  let writerTransactionStateAvailable = false;
  // The server opts into coordinated admission. Other worker writers keep moving when an external reader pins the WAL.
  const coordinatedCheckpoint = options.checkpointWorker ?? options.readerPool !== undefined;
  const observeWal = options.readonly !== true && coordinatedCheckpoint;
  const workerWriter = writerWorker
    ? yield* makeWorkerConnection({
        filename: options.filename,
        role: "writer",
        readOnly: options.readonly ?? false,
        observeWal,
        whileWaiting,
        onReply: (transaction) => {
          writerTransactionStateAvailable = transaction !== undefined;
          // Unknown while a sibling statement is pending, which cannot end an open transaction unseen.
          if (transaction !== undefined) writerInTransaction = transaction;
          checkpointAfterWrite?.();
        },
        canClose: () => !isReaderRetirementUncertain(),
        onReset: () => checkpointAfterReset?.(),
      })
    : undefined;
  const rollback = writerWorker ? LEASE_ROLLBACK : "ROLLBACK";
  const writerConnection: Effect.Effect<SqlConnection.Connection, SqlError.SqlError> =
    workerWriter?.acquire ?? Effect.succeed(yield* makeConnection);
  const ensureCleanWriter =
    workerWriter?.resetWriter ??
    Effect.sync(() => {
      lostTransaction = undefined;
    });
  const finishWriterLease = ensureCleanWriter.pipe(
    // Keep the original transaction exit. A recovery failure is reported here and fences new work.
    Effect.catch((error) => Effect.logWarning("SQLite writer lease cleanup failed", { error })),
  );
  // Opening now fails the layer for a file that is not a database, not its first query.
  const opened = yield* writerConnection;
  if (
    writerWorker &&
    options.readonly !== true &&
    options.checkpointWorker !== false &&
    !coordinatedCheckpoint
  ) {
    checkpointAfterWrite = yield* startCheckpointWorker(options.filename, opened);
    if (checkpointAfterWrite !== undefined) {
      yield* opened.executeUnprepared(
        `PRAGMA wal_autocheckpoint = ${WRITER_BACKSTOP_FRAMES}`,
        [],
        undefined,
      );
    }
  }
  // Separate from the checkpoint worker, so it also covers a worker that died or never started.
  if (writerWorker && options.readonly !== true && coordinatedCheckpoint) {
    yield* watchWalSpace(options.filename, readerAdmission.outside.active, options.walSpace);
  }
  const asyncCheckpoint =
    writerWorker && options.readonly !== true && coordinatedCheckpoint
      ? yield* startJonesAsyncCheckpointWorker(
          options.filename,
          opened,
          readerAdmission,
          () => writerInTransaction,
          () => writerTransactionStateAvailable,
          workerWriter?.latestWalReplySeq,
        )
      : undefined;
  checkpointAfterReset = asyncCheckpoint?.writerReset;
  const admittedWriter: Effect.Effect<SqlConnection.Connection, SqlError.SqlError> =
    asyncCheckpoint === undefined
      ? writerConnection
      : Effect.map(
          writerConnection,
          (connection) =>
            ({
              execute: (sql, params, transform) =>
                asyncCheckpoint.run(connection.execute(sql, params, transform)),
              executeRaw: (sql, params) => asyncCheckpoint.run(connection.executeRaw(sql, params)),
              executeValues: (sql, params) =>
                asyncCheckpoint.run(connection.executeValues(sql, params)),
              executeUnprepared: (sql, params, transform) =>
                sql === LEASE_ROLLBACK
                  ? connection.executeUnprepared(sql, params, transform)
                  : asyncCheckpoint.run(connection.executeUnprepared(sql, params, transform)),
              executeValuesUnprepared: (sql, params) =>
                asyncCheckpoint.run(connection.executeValuesUnprepared(sql, params)),
              executeStream: (sql, params, transform) =>
                connection.executeStream(sql, params, transform),
              // Jones: keep the worker batch. Without it an atomic batch would run
              // statement by statement outside the transaction its worker owns.
              ...(connection.executeBatch !== undefined && {
                executeBatch: (
                  statements: Parameters<NonNullable<SqlConnection.Connection["executeBatch"]>>[0],
                ) => asyncCheckpoint.run(connection.executeBatch!(statements)),
              }),
            }) satisfies SqlConnection.Connection,
        );
  const readersEnabled =
    options.readerWorker !== false &&
    isFileDatabase &&
    (options.readerWorker === true || options.readerPool !== undefined);
  const pool =
    readersEnabled && options.readerPool !== undefined
      ? // oxlint-disable-next-line effecttsgo/nested-effect-gen-yield -- The reader pool is built only when enabled; the conditional keeps a single const binding.
        yield* Effect.gen(function* () {
          const slots = [];
          for (let slotId = 0; slotId < options.readerPool!.size; slotId++) {
            // One semaphore per slot: a slot stuck in retirement must not delay another's startup.
            const management = yield* Semaphore.make(1);
            slots.push(
              yield* makeJonesReader(
                options,
                slotId,
                management,
                (worker) => {
                  unprovedReaderWorkers.add(worker);
                },
                (worker) => {
                  unprovedReaderWorkers.delete(worker);
                },
                undefined,
                whileWaiting,
              ),
            );
          }
          return yield* makeReaderPool(options.readerPool!, slots, readerAdmission);
        })
      : undefined;
  const readerPool = { unavailable: false };
  const configuredReader =
    options.readerStartupTimeout !== undefined || options.readerFailureMode !== undefined;
  const readers =
    options.readerWorker && isFileDatabase && pool === undefined
      ? yield* Effect.forEach(Array.from({ length: configuredReader ? 1 : READER_POOL_SIZE }), () =>
          Effect.map(
            Effect.all([
              configuredReader
                ? Effect.map(
                    makeJonesReader(
                      options,
                      0,
                      undefined,
                      (worker) => {
                        unprovedReaderWorkers.add(worker);
                      },
                      (worker) => {
                        unprovedReaderWorkers.delete(worker);
                      },
                      undefined,
                      whileWaiting,
                    ),
                    (slot) => slot.acquire,
                  )
                : makeReader(
                    options.filename,
                    readerPool,
                    () => {
                      legacyReaderRetirementUncertain = true;
                    },
                    whileWaiting,
                  ),
              Semaphore.make(1),
            ]),
            ([acquire, lock]) => ({
              acquire,
              lock,
              claimed: false,
              claim: 0,
            }),
          ),
        )
      : [];
  let legacyClaims = 0;
  readerAdmission.outside.trackOwnReaders(() => {
    const open = readers.filter((reader) => reader.claimed).map((reader) => reader.claim);
    if (isReaderRetirementUncertain()) open.push(0);
    return {
      active: open.length,
      granted: legacyClaims,
      oldest: open.length === 0 ? undefined : Math.min(...open),
    };
  });
  // One permit per slot, so a queued read waits for any reader, not one it picked while all were busy.
  const legacyReaderAdmission = yield* Semaphore.make(readers.length);

  interface Target {
    readonly name: Acquired["connection"];
    readonly lock: Semaphore.Semaphore;
    readonly connection: SqlConnection.Connection;
  }
  const writer = Effect.map(admittedWriter, (connection): Target => ({
    name: "writer",
    lock: semaphore,
    connection,
  }));
  let activeWriter: ConnectionOwner | undefined;
  const releaseWriterLease = (owner: ConnectionOwner | undefined) =>
    finishWriterLease.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (activeWriter === owner) activeWriter = undefined;
        }),
      ),
    );
  // Callers must run route uninterruptibly and pass `claimed` a finalizer that runs `release` once.
  // Waits use the caller's `restore`, not readOnly's, which may have been captured outside a mask.
  const route = (
    claimed: (release: Effect.Effect<void>) => Effect.Effect<void>,
    restore: typeof Effect.interruptible,
  ) =>
    Effect.withFiber((fiber): Effect.Effect<Target, SqlError.SqlError> => {
      if (
        readers.length === 0 ||
        (readerPool.unavailable && options.readerFailureMode !== "fail") ||
        !Context.get(fiber.context, ReadOnly)
      ) {
        return writer;
      }
      const claim = Effect.andThen(
        restore(legacyReaderAdmission.take(1)),
        Effect.suspend(() => {
          // Holding a permit leaves a slot idle; the lowest wins, so idle slots never start a worker.
          const reader = readers.find((slot) => !slot.claimed)!;
          reader.claimed = true;
          reader.claim = ++legacyClaims;
          const release = Effect.andThen(
            Effect.sync(() => {
              reader.claimed = false;
            }),
            legacyReaderAdmission.release(1),
          );
          return Effect.as(claimed(release), reader);
        }),
      );
      return Effect.flatMap(
        // A scheduler yield after taking the permit must not precede its release finalizer.
        Effect.provideService(claim, Scheduler.PreventSchedulerYield, true),
        (reader) =>
          Effect.flatMap(
            Effect.provideService(reader.acquire, ReadOnly, restore),
            (readerConnection) =>
              readerConnection === undefined
                ? options.readerFailureMode === "fail"
                  ? Effect.fail(
                      failed(
                        new Error("Database reader is unavailable"),
                        workerFailureMessages.open,
                        "open",
                      ),
                    )
                  : writer
                : Effect.succeed<Target>({
                    name: "reader",
                    lock: reader.lock,
                    connection: readerConnection,
                  }),
          ),
      );
    });

  const acquired = (
    target: { readonly name: Acquired["connection"] },
    clock: Clock.Clock,
    start: bigint,
  ): Acquired => ({
    connection: target.name,
    lockWaitMs: Number((clock.monotonicTimeNanosUnsafe() - start) / 1000n) / 1000,
  });

  const legacyBorrower: SqlConnection.Borrower = (use) =>
    Effect.uninterruptibleMask((restore) => {
      let release: Effect.Effect<void> = Effect.void;
      const claimed = (next: Effect.Effect<void>) =>
        Effect.sync(() => {
          release = next;
        });
      // Started before routing, so lock wait includes waiting for reader admission.
      return Effect.withFiber((fiber) => {
        const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
        return Effect.flatMap(route(claimed, restore), (target) =>
          restore(borrowTarget(target, use, start)),
        );
      }).pipe(Effect.ensuring(Effect.suspend(() => release)));
    });
  const borrowTarget = <A, E, R>(
    target: Target,
    use: (connection: SqlConnection.Connection) => Effect.Effect<A, E, R>,
    start: bigint,
  ): Effect.Effect<A, E | SqlError.SqlError, R> =>
    Effect.withFiber((fiber) => {
      const clock = fiber.getRef(Clock.Clock);
      const ownerAtWaitStart = target.name === "writer" ? activeWriter : undefined;
      const owner = target.name === "writer" ? connectionOwner(fiber) : undefined;
      const useConnection = Effect.suspend(() => {
        if (target.name === "writer") activeWriter = owner;
        if (
          fiber.getRef(References.TracerEnabled) &&
          fiber.getRef(Statement.SpanPropagationEnabled)
        ) {
          annotateAcquired(fiber, acquired(target, clock, start), ownerAtWaitStart);
        }
        return target.name === "writer"
          ? Effect.andThen(ensureCleanWriter, () => use(target.connection))
          : use(target.connection);
      });
      const useOwnedConnection =
        target.name === "writer"
          ? Effect.ensuring(useConnection, releaseWriterLease(owner))
          : useConnection;
      return target.lock.withPermits(1)(useOwnedConnection);
    });
  const claimedUntilScopeCloses = (release: Effect.Effect<void>) =>
    Effect.withFiber((fiber) =>
      Scope.addFinalizer(Context.getUnsafe(fiber.context, Scope.Scope), release),
    );
  // Started before routing, so lock wait includes waiting for reader admission.
  const legacyTransactionAcquirer = Effect.uninterruptibleMask((maskRestore) =>
    Effect.withFiber((fiber) => {
      const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
      const pending = fiber.getRef(TransactionAcquire);
      const restore = pending?.restore ?? maskRestore;
      return Effect.flatMap(route(claimedUntilScopeCloses, restore), (target) => {
        const scope = Context.getUnsafe(fiber.context, Scope.Scope);
        const clock = fiber.getRef(Clock.Clock);
        const ownerAtWaitStart = target.name === "writer" ? activeWriter : undefined;
        const owner = target.name === "writer" ? connectionOwner(fiber) : undefined;
        const acquire = Effect.tap(restore(target.lock.take(1)), () => {
          if (target.name === "writer") activeWriter = owner;
          if (pending !== undefined) {
            pending.acquired = acquired(target, clock, start);
            pending.ownerAtWaitStart = ownerAtWaitStart;
          }
          return Scope.addFinalizer(
            scope,
            (target.name === "writer" ? releaseWriterLease(owner) : Effect.void).pipe(
              Effect.ensuring(target.lock.release(1)),
            ),
          );
        });
        return Effect.as(
          // A scheduler yield after taking the permit must not precede its release finalizer.
          Effect.provideService(acquire, Scheduler.PreventSchedulerYield, true).pipe(
            Effect.andThen(target.name === "writer" ? ensureCleanWriter : Effect.void),
          ),
          target.connection,
        );
      });
    }),
  );

  const wantsPool = Effect.withFiber((fiber) =>
    Effect.succeed(pool !== undefined && fiber.getRef(ReadOnly) !== undefined),
  );
  const poolAcquire = Effect.uninterruptibleMask((restore) =>
    Effect.withFiber((fiber) => {
      const pending = fiber.getRef(TransactionAcquire);
      const clock = fiber.getRef(Clock.Clock);
      const start = clock.monotonicTimeNanosUnsafe();
      const acquire = pool!.acquire(fiber.getRef(ReadPriority), fiber);
      return (pending?.restore ?? fiber.getRef(ReadOnly) ?? restore)(acquire).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const acquisition: Acquired = {
              connection: "reader",
              lockWaitMs: Number(clock.monotonicTimeNanosUnsafe() - start) / 1e6,
            };
            if (pending !== undefined) pending.acquired = acquisition;
            else if (
              fiber.getRef(References.TracerEnabled) &&
              fiber.getRef(Statement.SpanPropagationEnabled)
            ) {
              annotateAcquired(fiber, acquisition);
            }
          }),
        ),
        Effect.map((lease) => lease.connection),
      );
    }),
  );
  const borrower: SqlConnection.Borrower = (use) =>
    Effect.flatMap(wantsPool, (enabled) =>
      enabled ? Effect.scoped(Effect.flatMap(poolAcquire, use)) : legacyBorrower(use),
    );
  const transactionAcquirer: Effect.Effect<
    SqlConnection.Connection,
    SqlError.SqlError,
    Scope.Scope
  > = Effect.suspend(() =>
    Effect.flatMap(Effect.serviceOption(client.transactionService), (transaction) =>
      Option.isSome(transaction)
        ? Effect.succeed(transaction.value[0])
        : Effect.flatMap(wantsPool, (enabled) =>
            enabled ? poolAcquire : legacyTransactionAcquirer,
          ),
    ),
  );

  const client: Client.SqlClient = yield* Client.make({
    driver: "node:sqlite",
    acquirer: transactionAcquirer,
    borrower,
    compiler,
    transactionAcquirer,
    // BEGIN IMMEDIATE avoids read-then-write SQLITE_BUSY_SNAPSHOT, which busy_timeout cannot resolve.
    beginTransaction: options.readonly === true ? "BEGIN" : "BEGIN IMMEDIATE",
    rollback,
    // SQLite can leave the transaction open after a deferred constraint rejects COMMIT.
    onCommitFailure: (connection) =>
      Effect.asVoid(connection.executeUnprepared(rollback, [], undefined)),
    spanAttributes: [
      ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
      [ATTR_DB_SYSTEM_NAME, "sqlite"],
    ],
  });
  if (writerWorker && !options.readonly) workerClients.add(client);
  const withTransaction = client.withTransaction;
  return Object.assign(client, {
    withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) => {
        // SqlClient masks setup; acquisition must preserve the caller's interruptibility.
        const pending: {
          acquired?: Acquired;
          ownerAtWaitStart: ConnectionOwner | undefined;
          restore: typeof Effect.interruptible | undefined;
        } = {
          ownerAtWaitStart: undefined,
          restore,
        };
        const body = Effect.withFiber<A, E, R>((fiber) => {
          annotateAcquired(fiber, pending.acquired, pending.ownerAtWaitStart);
          pending.restore = undefined;
          return effect;
        });
        return restore(
          withTransaction(body).pipe(Effect.provideService(TransactionAcquire, pending)),
        );
      }),
  });
});

export const layer = (
  config: SqliteClientConfig,
): Layer.Layer<Client.SqlClient, SqlError.SqlError> =>
  Layer.effect(Client.SqlClient, make(config)).pipe(Layer.provide(Reactivity.layer));
