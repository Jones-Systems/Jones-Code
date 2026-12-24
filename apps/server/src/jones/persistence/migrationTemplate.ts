import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as LogLevel from "effect/LogLevel";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import {
  makeDirectoryStore,
  publishedStoreLocation,
  sha256,
  type MigrationTemplateStore,
} from "./migrationTemplateStore.ts";

// Each fresh database spends ~0.5 s of SQLite DDL on migrations. In server test processes, later
// empty databases copy the first migrated one's schema and seed rows and replay its logs; one
// Vitest run's processes share it through a store. Only the server's Vitest setup enables this;
// production and spawned processes always migrate.
const ENABLED = Symbol.for("jones.server.testMigrationTemplate");

/** Set by src/testUtils/sqliteMigrationTemplate.setup.ts for the server's own Vitest runs. */
export const isTestMigrationTemplateEnabled = () =>
  (globalThis as Record<symbol, unknown>)[ENABLED] === true;

/**
 * Seed columns whose migrated value is the time the migration ran. A restore evaluates the same
 * SQL instead of copying the captured value; `null` means the column default supplies it.
 */
export const REGENERATED_SEED_COLUMNS: Readonly<
  Record<string, Readonly<Record<string, string | null>>>
> = {
  effect_sql_migrations: { created_at: null },
  jones_sql_migrations: { created_at: null },
  orchestration_v2_projection_metadata: {
    updated_at: "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
  },
};

interface SchemaObject {
  readonly type: string;
  readonly name: string;
  readonly tbl_name: string;
  readonly sql: string | null;
}

interface TableInfo {
  readonly name: string;
  readonly type: string;
  readonly wr: number;
}

interface ColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly pk: number;
  readonly hidden: number;
}

interface SeedTable {
  readonly name: string;
  /** Copied columns, with `rowid` first when the table has a rowid that no column aliases. */
  readonly columns: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<unknown>>;
}

/** Logical database content: schema entries in creation order and every row of every table. */
export interface DatabaseFingerprint {
  readonly objects: ReadonlyArray<SchemaObject>;
  readonly pragmas: Readonly<Record<string, unknown>>;
  readonly tables: Readonly<Record<string, ReadonlyArray<Readonly<Record<string, unknown>>>>>;
}

interface RecordedLog {
  readonly level: LogLevel.Severity;
  readonly message: ReadonlyArray<unknown>;
  readonly annotations: Readonly<Record<string, unknown>>;
}

export interface Template {
  readonly objects: ReadonlyArray<SchemaObject>;
  readonly shadow: ReadonlySet<string>;
  readonly seeds: ReadonlyMap<string, SeedTable>;
  readonly fingerprint: string;
  readonly logs: ReadonlyArray<RecordedLog>;
}

// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- legacy Jones error class predates schema tagged errors
class RestoreMismatch extends Data.TaggedError("RestoreMismatch")<{}> {}

// Compared as one canonical string, since the content has a fixed key order.
const encodeFingerprint = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

const encode = (value: unknown): unknown =>
  value instanceof Uint8Array ? { blob: Buffer.from(value).toString("hex") } : value;

const mask = (table: string, row: Readonly<Record<string, unknown>>) => {
  const regenerated = REGENERATED_SEED_COLUMNS[table];
  if (regenerated === undefined) return row;
  const next: Record<string, unknown> = { ...row };
  for (const column of Object.keys(regenerated)) {
    if (next[column] !== undefined && next[column] !== null) next[column] = "<regenerated>";
  }
  return next;
};

const contentTables = (sql: SqlClient.SqlClient) =>
  sql<TableInfo>`PRAGMA main.table_list`.pipe(
    Effect.map((tables) =>
      tables
        .filter(
          (table) =>
            (table.type === "table" || table.type === "shadow") &&
            table.name !== "sqlite_schema" &&
            table.name !== "sqlite_master",
        )
        .toSorted((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)),
    ),
  );

// SQLite limits compound SELECTs (500 terms by default), so probe tables in bounded chunks.
const nonEmptyTables = Effect.fn("JonesMigrationTemplate.nonEmptyTables")(function* (
  sql: SqlClient.SqlClient,
  tables: ReadonlyArray<TableInfo>,
) {
  const nonEmpty = new Set<string>();
  for (let start = 0; start < tables.length; start += 100) {
    const rows = yield* sql.unsafe<{ readonly name: string }>(
      tables
        .slice(start, start + 100)
        .map(
          ({ name }) =>
            `SELECT ${literal(name)} AS name WHERE EXISTS (SELECT 1 FROM ${identifier(name)})`,
        )
        .join(" UNION ALL "),
    );
    for (const row of rows) nonEmpty.add(row.name);
  }
  return nonEmpty;
});

/** Reads the logical content that migrations produce, with regenerated seed columns masked. */
export const fingerprintDatabase = Effect.fn("JonesMigrationTemplate.fingerprint")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const objects = yield* sql<SchemaObject>`
    SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY rowid
  `;
  const tables = yield* contentTables(sql);
  const nonEmpty = yield* nonEmptyTables(sql, tables);
  const content: Record<string, ReadonlyArray<Readonly<Record<string, unknown>>>> = {};
  for (const table of tables) {
    if (!nonEmpty.has(table.name)) {
      content[table.name] = [];
      continue;
    }
    const rows = yield* sql.unsafe<Record<string, unknown>>(
      table.wr === 1
        ? `SELECT * FROM ${identifier(table.name)}`
        : `SELECT rowid AS "__rowid", * FROM ${identifier(table.name)} ORDER BY rowid`,
    );
    content[table.name] = rows.map((row) =>
      mask(
        table.name,
        Object.fromEntries(Object.entries(row).map(([key, value]) => [key, encode(value)])),
      ),
    );
  }
  const pragmas: Record<string, unknown> = {};
  for (const pragma of ["user_version", "application_id"]) {
    pragmas[pragma] = (yield* sql.unsafe<Record<string, unknown>>(`PRAGMA ${pragma}`))[0]?.[pragma];
  }
  return { objects, pragmas, tables: content } satisfies DatabaseFingerprint;
});

const isEmptyDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM sqlite_schema`;
  return row?.count === 0;
});

// The single INTEGER PRIMARY KEY column of a rowid table is the rowid itself.
const hasRowidAlias = (columns: ReadonlyArray<ColumnInfo>) => {
  const keys = columns.filter((column) => column.pk > 0);
  return keys.length === 1 && keys[0]!.type.toUpperCase() === "INTEGER";
};

// Returns undefined when the migrated database has content this restore does not reproduce.
const captureTemplate = Effect.fn("JonesMigrationTemplate.capture")(function* (
  logs: ReadonlyArray<RecordedLog>,
) {
  const sql = yield* SqlClient.SqlClient;
  const fingerprint = yield* fingerprintDatabase();
  // Internal tables other than AUTOINCREMENT's sequence table cannot be created by name.
  if (
    fingerprint.objects.some(
      (object) =>
        object.name.startsWith("sqlite_") &&
        object.sql !== null &&
        object.name !== "sqlite_sequence",
    )
  )
    return undefined;
  const tables = yield* contentTables(sql);
  const shadow = new Set(tables.filter((table) => table.type === "shadow").map(({ name }) => name));
  const seeds = new Map<string, SeedTable>();
  for (const table of tables) {
    if (shadow.has(table.name) || (fingerprint.tables[table.name]?.length ?? 0) === 0) continue;
    // sqlite_sequence follows inserts into AUTOINCREMENT tables, so it cannot be copied as is.
    if (table.name.startsWith("sqlite_")) return undefined;
    const regenerated = REGENERATED_SEED_COLUMNS[table.name] ?? {};
    const info = yield* sql.unsafe<ColumnInfo>(`PRAGMA table_xinfo(${identifier(table.name)})`);
    const copied = info
      .filter((column) => column.hidden === 0 && !(column.name in regenerated))
      .map((column) => identifier(column.name));
    const columns = table.wr === 1 || hasRowidAlias(info) ? copied : ["rowid", ...copied];
    const rows = yield* sql.unsafe<ReadonlyArray<unknown>>(
      `SELECT ${columns.join(", ")} FROM ${identifier(table.name)}${table.wr === 1 ? "" : " ORDER BY rowid"}`,
    ).values;
    seeds.set(table.name, { name: table.name, columns, rows });
  }
  return {
    objects: fingerprint.objects,
    shadow,
    seeds,
    fingerprint: encodeFingerprint(fingerprint),
    logs,
  } satisfies Template;
});

const insertSeeds = (sql: SqlClient.SqlClient, seed: SeedTable) => {
  const computed = Object.entries(REGENERATED_SEED_COLUMNS[seed.name] ?? {}).filter(
    (entry): entry is [string, string] => entry[1] !== null,
  );
  const columns = [...seed.columns, ...computed.map(([column]) => identifier(column))];
  const values = [...seed.columns.map(() => "?"), ...computed.map(([, expression]) => expression)];
  const statement = `INSERT INTO ${identifier(seed.name)} (${columns.join(", ")}) VALUES (${values.join(", ")})`;
  return Effect.forEach(seed.rows, (row) => sql.unsafe(statement, row), { discard: true });
};

const restoreTemplate = Effect.fn("JonesMigrationTemplate.restore")(function* (
  template: Template,
  verify: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`PRAGMA defer_foreign_keys = ON`;
      for (const object of template.objects) {
        // Autoindexes, shadow tables and sqlite_sequence are created along with their owners.
        if (object.sql === null || template.shadow.has(object.name)) continue;
        if (object.name === "sqlite_sequence") continue;
        yield* sql.unsafe(object.sql);
        // Seed a table before any later trigger exists, so no trigger fires a second time.
        const seed = object.type === "table" ? template.seeds.get(object.name) : undefined;
        if (seed !== undefined) yield* insertSeeds(sql, seed);
      }
      if (verify && encodeFingerprint(yield* fingerprintDatabase()) !== template.fingerprint)
        return yield* new RestoreMismatch();
    }),
  );
});

// Records every log entry of the real migration run regardless of the minimum level, so a replay
// in another context emits what that context would have. Existing loggers still receive exactly
// the entries the current minimum level admits.
const recordLogs = Effect.fn("JonesMigrationTemplate.recordLogs")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const loggers = yield* Logger.CurrentLoggers;
  const minimum = yield* References.MinimumLogLevel;
  const baseAnnotations = yield* References.CurrentLogAnnotations;
  const baseSpans = yield* References.CurrentLogSpans;
  const logs: Array<RecordedLog> = [];
  let replayable = true;
  const recorder = Logger.make((options) => {
    const annotations = options.fiber.getRef(References.CurrentLogAnnotations);
    if (
      options.cause.reasons.length > 0 ||
      options.fiber.getRef(References.CurrentLogSpans) !== baseSpans ||
      options.logLevel === "All" ||
      options.logLevel === "None" ||
      Object.keys(baseAnnotations).some((key) => annotations[key] !== baseAnnotations[key])
    ) {
      replayable = false;
      return;
    }
    logs.push({
      level: options.logLevel,
      message: Array.isArray(options.message) ? [...options.message] : [options.message],
      annotations: Object.fromEntries(
        Object.entries(annotations).filter(([key]) => !(key in baseAnnotations)),
      ),
    });
  });
  const admitted = [...loggers].map((logger) =>
    Logger.make((options: Logger.Options<unknown>) => {
      if (LogLevel.isGreaterThanOrEqualTo(options.logLevel, minimum)) logger.log(options);
    }),
  );
  yield* effect.pipe(
    Effect.provideService(Logger.CurrentLoggers, new Set([...admitted, recorder])),
    Effect.provideService(References.MinimumLogLevel, "All"),
  );
  return replayable ? logs : undefined;
});

const replayLogs = (logs: ReadonlyArray<RecordedLog>) =>
  Effect.forEach(
    logs,
    (entry) =>
      Effect.logWithLevel(entry.level)(...entry.message).pipe(
        Effect.annotateLogs(entry.annotations),
      ),
    { discard: true },
  );

// Bumped whenever the stored template's shape or meaning changes.
const STORED_TEMPLATE_FORMAT = 1;

const LOG_LEVELS: ReadonlySet<string> = new Set([
  "Fatal",
  "Error",
  "Warn",
  "Info",
  "Debug",
  "Trace",
]);

// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- an internal signal that a template cannot be stored as JSON
class Unstorable extends Data.TaggedError("Unstorable")<{}> {}

const isPlainObject = (value: object) => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

// Every object is wrapped, so a stored value cannot be mistaken for a blob. Values JSON cannot carry
// exactly (non-finite numbers, -0, bigints, class instances) make the template unstorable.
const encodeValue = (value: unknown): unknown => {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new Unstorable();
    return value;
  }
  if (value instanceof Uint8Array) return { b: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return value.map(encodeValue);
  if (typeof value === "object" && isPlainObject(value)) {
    return { o: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodeValue(v)])) };
  }
  throw new Unstorable();
};

const decodeValue = (value: unknown): unknown => {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return value;
  if (Array.isArray(value)) return value.map(decodeValue);
  if (typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "b" && typeof (value as { b: unknown }).b === "string") {
      const hex = (value as { b: string }).b;
      if (!/^(?:[0-9a-f]{2})*$/.test(hex)) throw new Unstorable();
      return new Uint8Array(Buffer.from(hex, "hex"));
    }
    if (keys.length === 1 && keys[0] === "o") {
      const object = (value as { o: unknown }).o;
      if (typeof object !== "object" || object === null || Array.isArray(object))
        throw new Unstorable();
      return Object.fromEntries(Object.entries(object).map(([k, v]) => [k, decodeValue(v)]));
    }
  }
  throw new Unstorable();
};

const isString = (value: unknown): value is string => typeof value === "string";
const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every(isString);

const encodeTemplate = (template: Template) => ({
  format: STORED_TEMPLATE_FORMAT,
  objects: template.objects.map(({ type, name, tbl_name, sql }) => ({ type, name, tbl_name, sql })),
  shadow: [...template.shadow],
  seeds: [...template.seeds.values()].map((seed) => ({
    name: seed.name,
    columns: [...seed.columns],
    rows: encodeValue(seed.rows),
  })),
  fingerprint: template.fingerprint,
  logs: template.logs.map((log) => ({
    level: log.level,
    message: encodeValue(log.message),
    annotations: encodeValue(log.annotations),
  })),
});

/** The template a store holds as JSON, or undefined when it is absent or malformed. */
export const decodeStoredTemplate = (stored: unknown): Template | undefined => {
  try {
    if (typeof stored !== "object" || stored === null) return undefined;
    const value = stored as Record<string, unknown>;
    if (value.format !== STORED_TEMPLATE_FORMAT || !isString(value.fingerprint)) return undefined;
    if (!Array.isArray(value.objects) || !isStringArray(value.shadow)) return undefined;
    if (!Array.isArray(value.seeds) || !Array.isArray(value.logs)) return undefined;
    const objects = value.objects.map((object: unknown) => {
      const { type, name, tbl_name, sql } = (object ?? {}) as Record<string, unknown>;
      if (!isString(type) || !isString(name) || !isString(tbl_name)) throw new Unstorable();
      if (sql !== null && !isString(sql)) throw new Unstorable();
      return { type, name, tbl_name, sql } satisfies SchemaObject;
    });
    const seeds = new Map<string, SeedTable>();
    for (const seed of value.seeds as ReadonlyArray<Record<string, unknown>>) {
      const rows = decodeValue(seed?.rows);
      const columns = seed?.columns;
      if (!isString(seed?.name) || !isStringArray(columns) || !Array.isArray(rows))
        throw new Unstorable();
      if (!rows.every((row) => Array.isArray(row) && row.length === columns.length))
        throw new Unstorable();
      seeds.set(seed.name, { name: seed.name, columns, rows });
    }
    const logs = (value.logs as ReadonlyArray<Record<string, unknown>>).map((log) => {
      const message = decodeValue(log?.message);
      const annotations = decodeValue(log?.annotations);
      if (!isString(log?.level) || !LOG_LEVELS.has(log.level) || !Array.isArray(message))
        throw new Unstorable();
      if (typeof annotations !== "object" || annotations === null || Array.isArray(annotations))
        throw new Unstorable();
      return {
        level: log.level as LogLevel.Severity,
        message,
        annotations: annotations as Record<string, unknown>,
      } satisfies RecordedLog;
    });
    return { objects, shadow: new Set(value.shadow), seeds, fingerprint: value.fingerprint, logs };
  } catch {
    return undefined;
  }
};

/** The template as stored JSON, or undefined when JSON cannot carry it exactly. */
export const encodeStoredTemplate = (template: Template): unknown => {
  try {
    return encodeTemplate(template);
  } catch (error) {
    if (error instanceof Unstorable) return undefined;
    throw error;
  }
};

// Templates differ by migration sources and by the SQLite and Node.js that ran the migrations.
const storeKey = Effect.fn("JonesMigrationTemplate.storeKey")(function* (sourceDigest: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly version: string }>`SELECT sqlite_version() AS version`;
  return sha256(
    [STORED_TEMPLATE_FORMAT, sourceDigest, row?.version ?? "", process.versions.node].join("\0"),
  );
});

/** A store shared by test processes, keyed by the digest of the sources that define migrations. */
export interface SharedTemplateStore {
  readonly store: MigrationTemplateStore;
  readonly sourceDigest: string;
}

export type MigrationTemplateStatus = "capturing" | "verifying" | "verified" | "disabled";

/**
 * One migration template; the server keeps one per test process, and tests make their own. With a
 * shared store, the first empty database restores a template another process stored instead of
 * migrating, and a process that migrates stores what it captured. Either way the first restore in
 * each process is verified against the template's fingerprint.
 */
export const makeMigrationTemplate = (shared?: SharedTemplateStore) => {
  let template: Template | undefined;
  let status: MigrationTemplateStatus = "capturing";
  // Looked up once per process, at its first empty database; a failed lookup only skips the store.
  let lookedUp = false;
  let key: string | undefined;
  let source: "store" | "migration" | undefined;
  const wrap = Effect.fn("JonesMigrationTemplate.wrap")(function* <A, E, R>(
    migrate: Effect.Effect<A, E, R>,
  ) {
    if (status === "disabled" || !(yield* isEmptyDatabase)) {
      yield* migrate;
      return;
    }
    if (template === undefined && shared !== undefined && !lookedUp) {
      lookedUp = true;
      key = yield* storeKey(shared.sourceDigest).pipe(Effect.orElseSucceed(() => undefined));
      const stored = key === undefined ? undefined : decodeStoredTemplate(shared.store.load(key));
      if (stored !== undefined && template === undefined && status === "capturing") {
        template = stored;
        status = "verifying";
        source = "store";
      }
    }
    const current = template;
    if (current === undefined) {
      const logs = yield* recordLogs(migrate);
      if (template !== undefined || status !== "capturing") return;
      const captured = logs === undefined ? undefined : yield* captureTemplate(logs);
      template = captured;
      status = captured === undefined ? "disabled" : "verifying";
      if (captured !== undefined) {
        source = "migration";
        const stored = key === undefined ? undefined : encodeStoredTemplate(captured);
        if (shared !== undefined && key !== undefined && stored !== undefined) {
          shared.store.save(key, stored);
        }
      }
      return;
    }
    const verify = status === "verifying";
    const restored = yield* restoreTemplate(current, verify).pipe(
      Effect.as(true),
      // The transaction rolled back to an empty database, which the real migrations then take.
      Effect.orElseSucceed(() => false),
    );
    if (!restored) {
      status = "disabled";
      template = undefined;
      yield* migrate;
      return;
    }
    if (verify) status = "verified";
    yield* replayLogs(current.logs);
  });
  return { wrap, status: () => status, source: () => source };
};

const processStore = (): SharedTemplateStore | undefined => {
  const location = publishedStoreLocation();
  return location === undefined
    ? undefined
    : { store: makeDirectoryStore(location.directory), sourceDigest: location.sourceDigest };
};

const processTemplate = makeMigrationTemplate(processStore());

/** Wraps the server's own migrations; it only runs them outside the server's Vitest setup. */
export const withTestMigrationTemplate = <A, E, R>(
  migrate: Effect.Effect<A, E, R>,
): Effect.Effect<void, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
  Effect.suspend(() =>
    isTestMigrationTemplateEnabled() ? processTemplate.wrap(migrate) : Effect.asVoid(migrate),
  );
