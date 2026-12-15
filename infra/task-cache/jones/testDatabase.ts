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

/** The slice of Cloudflare's D1 API the vendored protocol uses for reads: `prepare().bind().all()`. */
export function d1Binding(database: NodeSqlite.DatabaseSync) {
  return {
    prepare: (sql: string) => ({
      bind: (...params: unknown[]) => ({
        all: async () => ({
          results: database.prepare(sql).all(...(params as NodeSqlite.SQLInputValue[])),
          meta: { rows_read: 0, rows_written: 0, size_after: 0 },
        }),
      }),
    }),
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
