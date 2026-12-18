// oxlint-disable effecttsgo/node-builtin-import -- test support: the migrations are real files and SQLite is Node's bundled engine.
// Jones-owned test support: a real SQLite database carrying the vendored cache migrations, so the
// seed script and the Worker run against the actual constraints, triggers and queries.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import type { Query } from "./seedScope.ts";

const migrationsDirectory = new URL(
  "../vendor/vite-plus-remote-cache-cloudflare/migrations/",
  import.meta.url,
);

export const allMigrations = [
  "0001_cache.sql",
  "0002_pull_requests.sql",
  "0003_entries_per_key.sql",
];

const jonesMigrationsDirectory = new URL("./migrations/", import.meta.url);

export function migrationSources(jones: boolean) {
  const directory = jones ? jonesMigrationsDirectory : migrationsDirectory;
  return NodeFS.readdirSync(directory)
    .sort()
    .map((name) => ({
      name,
      contents: NodeFS.readFileSync(new URL(name, directory), "utf8"),
    }));
}

export function applyJonesReaderMigration(database: NodeSqlite.DatabaseSync) {
  database.exec(
    NodeFS.readFileSync(new URL("0004_scope_reader_tokens.sql", jonesMigrationsDirectory), "utf8"),
  );
}

export function migratedDatabase(migrations: readonly string[] = allMigrations) {
  const database = new NodeSqlite.DatabaseSync(":memory:");
  for (const name of migrations)
    database.exec(NodeFS.readFileSync(new URL(name, migrationsDirectory), "utf8"));
  const statements: string[] = [];
  const query: Query = async (sql, params = []) => {
    statements.push(sql);
    return database.prepare(sql).all(...(params as NodeSqlite.SQLInputValue[]));
  };
  return { database, query, statements };
}

export const scopeCount = (database: NodeSqlite.DatabaseSync) =>
  Number((database.prepare("SELECT count(*) AS n FROM scopes").get() as { n: number }).n);

/** Executes the protocol's D1 statements against the migrated test database. */
export function d1Binding(database: NodeSqlite.DatabaseSync) {
  const meta = { rows_read: 0, rows_written: 0, size_after: 0 };
  return {
    prepare: (sql: string) => ({
      bind: (...params: unknown[]) => {
        const statement = database.prepare(sql);
        const args = params.map((param) =>
          param instanceof ArrayBuffer
            ? new Uint8Array(param)
            : (param as NodeSqlite.SQLInputValue),
        );
        return {
          all: async () => ({ results: statement.all(...args), meta }),
          run: async () => ({ meta: { ...meta, changes: statement.run(...args).changes } }),
        };
      },
    }),
    // Publication sends one guarded RETURNING statement. Separate operations use separate D1 calls.
    batch: (statements: readonly { all: () => Promise<unknown> }[]) =>
      Promise.all(statements.map((row) => row.all())),
  };
}

/** A downloadable, unexpired generation, so a blob read can succeed end to end. */
export function insertReadyGeneration(
  database: NodeSqlite.DatabaseSync,
  options: { readonly scopeId: string; readonly blobId: string; readonly blobObject: string },
) {
  database
    .prepare(
      `INSERT INTO generations (generation_id, scope_id, state, policy_version, token_exp, lease_until,
         gc_after, value_object, blob_object, blob_id, value_size, blob_size, charged_bytes, expires_at)
       VALUES (?, ?, 'ready', 1, 4102444800, 0, 0, ?, ?, ?, 4, 4, 8, 4102444800)`,
    )
    .run(
      `generation-${options.blobId}`,
      options.scopeId,
      `value-${options.blobId}`,
      options.blobObject,
      options.blobId,
    );
}
