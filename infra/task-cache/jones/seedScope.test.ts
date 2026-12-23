import { describe, expect, it } from "vite-plus/test";
import {
  endpointFromWorkerUrl,
  expectedScope,
  insertStatement,
  renderSql,
  scopeDrift,
  seedScope,
  SeedError,
  type Query,
} from "./seedScope.ts";
import {
  applyJonesReaderMigration,
  insertReadyGeneration,
  migratedDatabase,
  migrationSources,
  scopeCount,
} from "./testDatabase.ts";
import * as NodeSqlite from "node:sqlite";

const endpoint = "https://jones-task-cache.example.workers.dev/projects/t3code";
const count = scopeCount;

describe("seedScope", () => {
  it("registers the Jones scope once with the pinned identity", async () => {
    const { database, query } = migratedDatabase();
    const report = await seedScope({ query, endpoint });
    expect(report.action).toBe("inserted");
    expect(report.warnings).toEqual([]);
    expect(report.scope).toMatchObject({
      scope_id: "t3code",
      endpoint,
      repository: "Jones-Systems/Jones-Code",
      repository_id: "1394424242",
      repository_owner_id: "320115260",
      branch: "refs/heads/main",
      pull_requests: 0,
      enabled: 1,
      writes_enabled: 1,
      policy_version: 1,
      charged_bytes: 0,
    });
    expect(report.deployment).toMatchObject({ id: 1, enabled: 1, writes_enabled: 1 });
    expect(count(database)).toBe(1);
  });

  it("is a no-op on a matching row and preserves policy, counters and switches", async () => {
    const { database, query } = migratedDatabase();
    await seedScope({ query, endpoint });
    database.exec(
      `UPDATE scopes SET writes_enabled = 0, retention_seconds = 3600, charged_bytes = 10, entry_count = 2 WHERE scope_id = 't3code'`,
    );
    const before = database.prepare("SELECT * FROM scopes").all();
    const report = await seedScope({ query, endpoint });
    expect(report.action).toBe("unchanged");
    expect(report.warnings).toEqual([
      "Writes are disabled for the scope (scopes.writes_enabled = 0).",
    ]);
    expect(database.prepare("SELECT * FROM scopes").all()).toEqual(before);
    expect(report.scope).toMatchObject({
      retention_seconds: 3600,
      charged_bytes: 10,
      entry_count: 2,
    });
  });

  it("reads both the scopes and the deployment tables back", async () => {
    const { query, statements } = migratedDatabase();
    await seedScope({ query, endpoint });
    const readsScopes = statements.filter(
      (sql) => /FROM scopes WHERE/.test(sql) && sql.startsWith("SELECT"),
    );
    const readsDeployment = statements.filter((sql) => /FROM deployment/.test(sql));
    expect(readsScopes.length).toBeGreaterThanOrEqual(2);
    expect(readsDeployment.length).toBeGreaterThanOrEqual(2);
  });

  it("rejects identity drift instead of rewriting it", async () => {
    const drifts: ReadonlyArray<readonly [string, string]> = [
      ["endpoint", `endpoint = 'https://other.example/projects/t3code'`],
      ["repository", `repository = 'attacker/fork'`],
      ["repository_id", `repository_id = '1'`],
      ["repository_owner_id", `repository_owner_id = '2'`],
      ["branch", `branch = 'refs/heads/dev'`],
      ["pull_requests", `pull_requests = 1`],
    ];
    for (const [field, assignment] of drifts) {
      const { database, query } = migratedDatabase();
      await seedScope({ query, endpoint });
      database.exec(`UPDATE scopes SET ${assignment} WHERE scope_id = 't3code'`);
      const snapshot = database.prepare("SELECT * FROM scopes").all();
      const failure = await seedScope({ query, endpoint }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SeedError);
      expect(failure).toMatchObject({ kind: "drift" });
      expect(String((failure as SeedError).message)).toContain(field);
      expect(database.prepare("SELECT * FROM scopes").all()).toEqual(snapshot);
    }
  });

  it("refuses an endpoint already registered to another scope", async () => {
    const { database, query } = migratedDatabase();
    database.exec(
      `INSERT INTO scopes (scope_id, endpoint, repository, repository_id, repository_owner_id, branch) VALUES ('other', '${endpoint}', 'a/b', '1', '2', 'refs/heads/main')`,
    );
    await expect(seedScope({ query, endpoint })).rejects.toMatchObject({ kind: "drift" });
    expect(count(database)).toBe(1);
  });

  it("refuses databases without the cache migrations", async () => {
    const empty = new NodeSqlite.DatabaseSync(":memory:");
    const query: Query = async (sql, params = []) =>
      empty.prepare(sql).all(...(params as NodeSqlite.SQLInputValue[]));
    await expect(seedScope({ query, endpoint })).rejects.toMatchObject({ kind: "schema" });
    const partial = migratedDatabase(["0001_cache.sql"]);
    await expect(seedScope({ query: partial.query, endpoint })).rejects.toMatchObject({
      kind: "schema",
    });
    expect(count(partial.database)).toBe(0);
  });

  it("requires exactly one deployment row", async () => {
    const { database, query } = migratedDatabase();
    database.exec("DELETE FROM deployment");
    await expect(seedScope({ query, endpoint })).rejects.toMatchObject({ kind: "verification" });
    expect(count(database)).toBe(0);
  });

  it("reports what a dry run would insert without writing", async () => {
    const { database, query } = migratedDatabase();
    const report = await seedScope({ query, endpoint, dryRun: true });
    expect(report).toMatchObject({ action: "would-insert", scope: undefined });
    expect(count(database)).toBe(0);
    await seedScope({ query, endpoint });
    expect((await seedScope({ query, endpoint, dryRun: true })).action).toBe("unchanged");
  });

  it("warns when a disabled deployment would block the scope", async () => {
    const { database, query } = migratedDatabase();
    database.exec("UPDATE deployment SET writes_enabled = 0");
    const report = await seedScope({ query, endpoint });
    expect(report.warnings).toContain(
      "Writes are disabled for the deployment (deployment.writes_enabled = 0).",
    );
  });

  it("survives a concurrent run: the guarded insert never duplicates or replaces", async () => {
    const { database, query } = migratedDatabase();
    const expected = expectedScope(endpoint);
    const { sql, params } = insertStatement(expected);
    await query(sql, params);
    database.exec(`UPDATE scopes SET policy_version = 7 WHERE scope_id = 't3code'`);
    await query(sql, params);
    expect(count(database)).toBe(1);
    expect(database.prepare("SELECT policy_version FROM scopes").get()).toEqual({
      policy_version: 7,
    });
  });
});

describe("seed statements", () => {
  it("never replaces or updates existing rows", () => {
    const { sql } = insertStatement(expectedScope(endpoint));
    expect(sql).not.toMatch(/OR\s+REPLACE|ON\s+CONFLICT|DO\s+UPDATE|DELETE|DROP|UPDATE/i);
    expect(sql).toMatch(/WHERE NOT EXISTS/);
  });

  it("renders SQL with escaped literals for review", () => {
    const rendered = renderSql({ sql: "SELECT ?, ?", params: ["a'b", 3] });
    expect(rendered).toBe("SELECT 'a''b', '3'");
    expect(renderSql(insertStatement(expectedScope(endpoint)))).toContain(`'${endpoint}'`);
  });

  it("derives the endpoint from a bare Worker origin only", () => {
    expect(endpointFromWorkerUrl("https://jones-task-cache.example.workers.dev")).toBe(endpoint);
    expect(endpointFromWorkerUrl("https://jones-task-cache.example.workers.dev/")).toBe(endpoint);
    for (const bad of [
      "not a url",
      "https://user:secret@jones-task-cache.example.workers.dev",
      "https://jones-task-cache.example.workers.dev/projects/t3code",
      "https://jones-task-cache.example.workers.dev?x=1",
    ])
      expect(() => endpointFromWorkerUrl(bad)).toThrow(SeedError);
  });

  it("rejects endpoints that could carry credentials or another path", () => {
    for (const bad of [
      "http://jones-task-cache.example.workers.dev/projects/t3code",
      "https://ci-reader:secret@jones-task-cache.example.workers.dev/projects/t3code",
      "https://jones-task-cache.example.workers.dev/projects/t3code/",
      "https://jones-task-cache.example.workers.dev/projects/other",
      "https://jones-task-cache.example.workers.dev/projects/t3code?token=1",
    ])
      expect(() => expectedScope(bad)).toThrow(SeedError);
  });

  it("detects drift in identity fields only", () => {
    const expected = expectedScope(endpoint);
    const row = { ...expected, writes_enabled: 0, policy_version: 4 };
    expect(scopeDrift(row, expected)).toEqual([]);
    expect(scopeDrift({ ...row, pull_requests: 1, branch: "x" }, expected)).toEqual([
      "branch",
      "pull_requests",
    ]);
  });
});

it("keeps migration IDs and SQL bytes and preserves a populated legacy index when adding readers", async () => {
  const { database, query } = migratedDatabase();
  try {
    const legacy = migrationSources(false);
    const jones = migrationSources(true);
    expect(jones.slice(0, -1)).toEqual(legacy);
    expect(jones.at(-1)?.name).toBe("0004_scope_reader_tokens.sql");
    await seedScope({ query, endpoint });
    insertReadyGeneration(database, {
      scopeId: "t3code",
      blobId: "legacy-blob",
      blobObject: "legacy-object",
    });
    const before = database.prepare("SELECT * FROM scopes").all();
    applyJonesReaderMigration(database);
    expect(database.prepare("SELECT * FROM scopes").all()).toEqual(before);
    expect(database.prepare("SELECT blob_object FROM generations").all()).toEqual([
      { blob_object: "legacy-object" },
    ]);
    expect(database.prepare("SELECT count(*) AS n FROM jones_scope_reader_tokens").get()).toEqual({
      n: 0,
    });
  } finally {
    database.close();
  }
});
