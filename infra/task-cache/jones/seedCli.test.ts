import type * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { d1Client, parseArguments, run, type Fetch } from "./seedCli.ts";
import { applyJonesReaderMigration, migratedDatabase } from "./testDatabase.ts";

const accountId = "0123456789abcdef0123456789abcdef";
const databaseId = "11111111-2222-4333-8444-555555555555";
const token = "cf-api-token-that-must-never-be-printed";
const workerUrl = "https://jones-task-cache.example.workers.dev";
const endpoint = `${workerUrl}/projects/t3code`;
const env = { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: token };
const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}`;

// A Cloudflare D1 REST fake in front of a real, migrated SQLite database.
function fakeCloudflare(name = "jones-task-cache") {
  const { database } = migratedDatabase();
  const requests: { url: string; method: string; headers: Headers; body: string | undefined }[] =
    [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch: Fetch = async (url, init) => {
    const headers = new Headers(init.headers);
    requests.push({
      url,
      method: init.method ?? "GET",
      headers,
      body: init.body as string | undefined,
    });
    if (headers.get("authorization") !== `Bearer ${token}`)
      return json({ success: false, errors: [{ message: "Authentication error" }] }, 403);
    if (url === base) return json({ success: true, result: { uuid: databaseId, name } });
    if (url === `${base}/query`) {
      const { sql, params } = JSON.parse(String(init.body)) as {
        sql: string;
        params: NodeSqlite.SQLInputValue[];
      };
      expect(params.every((param) => typeof param === "string")).toBe(true);
      const statement = database.prepare(sql);
      const select = /^\s*(SELECT|WITH)/i.test(sql) || /\bRETURNING\b/i.test(sql);
      const results = select ? statement.all(...params) : [];
      if (!select) statement.run(...params);
      return json({ success: true, result: [{ success: true, results }] });
    }
    return json({ success: false, errors: [{ message: "unknown" }] }, 404);
  };
  return { database, fetch, requests };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { out: (text: string) => out.push(text), err: (text: string) => err.push(text) },
    out,
    err,
  };
}

const args = ["--database-id", databaseId, "--worker-url", workerUrl];

describe("parseArguments", () => {
  it("derives the endpoint and takes the account from the environment", () => {
    expect(parseArguments(args, env)).toEqual({
      accountId,
      databaseId,
      databaseName: "jones-task-cache",
      endpoint,
      dryRun: false,
      printSql: false,
    });
    expect(
      parseArguments(
        [
          "--endpoint",
          endpoint,
          "--database-id",
          databaseId,
          "--account-id",
          accountId,
          "--dry-run",
        ],
        {},
      ).dryRun,
    ).toBe(true);
  });

  it("rejects incomplete, ambiguous and unsafe input", () => {
    const bad: ReadonlyArray<readonly string[]> = [
      [],
      ["--database-id", databaseId],
      [...args, "--endpoint", endpoint],
      ["--database-id", "not-a-uuid", "--worker-url", workerUrl],
      [
        "--database-id",
        databaseId,
        "--worker-url",
        "https://u:p@jones-task-cache.example.workers.dev",
      ],
      ["--database-id", databaseId, "--endpoint", `${endpoint}/`],
      [
        "--database-id",
        databaseId,
        "--endpoint",
        "https://u:p@jones-task-cache.example.workers.dev/projects/t3code",
      ],
      [...args, "--unknown"],
      [...args, "--database-id", databaseId],
      [...args, "stray"],
      [...args, "--api-token", token],
    ];
    for (const argv of bad) expect(() => parseArguments(argv, env), argv.join(" ")).toThrow();
    expect(() => parseArguments(args, {})).toThrow(/account ID/);
  });
});

describe("run", () => {
  it("seeds through the D1 API, then reads both rows back", async () => {
    const { database, fetch, requests } = fakeCloudflare();
    const { io, out, err } = capture();
    expect(await run(args, env, fetch, io)).toBe(0);
    expect(err).toEqual([]);
    const report = JSON.parse(out.join(""));
    expect(report).toMatchObject({
      action: "inserted",
      database: { id: databaseId, name: "jones-task-cache" },
      endpoint,
      scope: { scope_id: "t3code", repository_id: "1394424242", pull_requests: 0 },
      deployment: { id: 1 },
      warnings: [],
    });
    expect((database.prepare("SELECT count(*) AS n FROM scopes").get() as { n: number }).n).toBe(1);
    expect(requests[0]).toMatchObject({ url: base, method: "GET" });
    expect(requests.every((request) => request.url.startsWith(base))).toBe(true);
    expect(out.join("") + err.join("")).not.toContain(token);
  });

  it("is idempotent across runs", async () => {
    const { database, fetch } = fakeCloudflare();
    expect(await run(args, env, fetch, capture().io)).toBe(0);
    database.exec("UPDATE scopes SET policy_version = 5 WHERE scope_id = 't3code'");
    const second = capture();
    expect(await run(args, env, fetch, second.io)).toBe(0);
    expect(JSON.parse(second.out.join("")).action).toBe("unchanged");
    expect(database.prepare("SELECT policy_version FROM scopes").get()).toEqual({
      policy_version: 5,
    });
  });

  it("exits non-zero on drift without changing the row", async () => {
    const { database, fetch } = fakeCloudflare();
    await run(args, env, fetch, capture().io);
    database.exec("UPDATE scopes SET repository_id = '1'");
    const failed = capture();
    expect(await run(args, env, fetch, failed.io)).toBe(1);
    expect(failed.err.join("")).toMatch(/drift: .*repository_id/);
    expect(database.prepare("SELECT repository_id FROM scopes").get()).toEqual({
      repository_id: "1",
    });
  });

  it("refuses a database whose name is not the index database, before any write", async () => {
    const { database, fetch, requests } = fakeCloudflare("jones-task-cache-savings");
    const failed = capture();
    expect(await run(args, env, fetch, failed.io)).toBe(1);
    expect(failed.err.join("")).toMatch(/is named "jones-task-cache-savings"/);
    expect(requests.some((request) => request.url.endsWith("/query"))).toBe(false);
    expect((database.prepare("SELECT count(*) AS n FROM scopes").get() as { n: number }).n).toBe(0);
  });

  it("dry-runs without writing and prints SQL without any network call", async () => {
    const { database, fetch, requests } = fakeCloudflare();
    const dry = capture();
    expect(await run([...args, "--dry-run"], env, fetch, dry.io)).toBe(0);
    expect(JSON.parse(dry.out.join("")).action).toBe("would-insert");
    expect((database.prepare("SELECT count(*) AS n FROM scopes").get() as { n: number }).n).toBe(0);

    requests.length = 0;
    const printed = capture();
    expect(await run(["--worker-url", workerUrl, "--print-sql"], {}, fetch, printed.io)).toBe(0);
    expect(requests).toEqual([]);
    expect(printed.out.join("")).toContain(`'${endpoint}'`);
    expect(printed.out.join("")).not.toMatch(/OR\s+REPLACE/i);
  });

  it("needs the API token in the environment and never echoes it", async () => {
    const { fetch } = fakeCloudflare();
    const missing = capture();
    expect(await run(args, { CLOUDFLARE_ACCOUNT_ID: accountId }, fetch, missing.io)).toBe(2);
    expect(missing.err.join("")).toMatch(/CLOUDFLARE_API_TOKEN/);
    const wrong = capture();
    expect(await run(args, { ...env, CLOUDFLARE_API_TOKEN: "other" }, fetch, wrong.io)).toBe(1);
    expect(wrong.err.join("")).toMatch(/Cloudflare API 403: Authentication error/);
    expect(wrong.err.join("")).not.toContain("other");
  });

  it("reports network failure without leaking the token", async () => {
    const failed = capture();
    const fetch: Fetch = async () => {
      throw new Error(`connect failed for Bearer ${token}`);
    };
    expect(await run(args, env, fetch, failed.io)).toBe(1);
    expect(failed.err.join("")).not.toContain(token);
  });

  it("prints usage for --help", async () => {
    const { io, out } = capture();
    expect(await run(["--help"], {}, async () => new Response("{}"), io)).toBe(0);
    expect(out.join("")).toMatch(/Usage: seed-jones-scope\.mjs/);
  });
});

describe("d1Client", () => {
  it("sends the SQL and parameters as JSON with the bearer token", async () => {
    const { fetch, requests } = fakeCloudflare();
    const client = d1Client({ accountId, databaseId, token, fetch });
    expect(await client.query("SELECT ? AS value", ["x"])).toEqual([{ value: "x" }]);
    expect(requests[0]).toMatchObject({ url: `${base}/query`, method: "POST" });
    expect(JSON.parse(requests[0]!.body!)).toEqual({ sql: "SELECT ? AS value", params: ["x"] });
    expect(requests[0]!.headers.get("authorization")).toBe(`Bearer ${token}`);
  });
});

it("seeds expansion scopes and rejects legacy and cross-scope digest collisions", async () => {
  const { database, fetch, requests } = fakeCloudflare();
  const { io, out, err } = capture();
  const projectArgs = (slug: string) => ["--database-id", databaseId, "--project", slug];
  const codex = projectArgs("codex-v3");
  const hq = projectArgs("hq");
  const legacyDigest = "a".repeat(64);
  const scopedDigest = "b".repeat(64);
  const readerEnv = { ...env, READER_KEYS: JSON.stringify({ "ci-reader": legacyDigest }) };

  try {
    expect(await run(codex, env, fetch, io)).toBe(1);
    expect(err.at(-1)).toContain("0004");
    applyJonesReaderMigration(database);
    expect(await run(codex, env, fetch, io)).toBe(0);
    expect(await run(hq, env, fetch, io)).toBe(0);
    expect(
      database
        .prepare("SELECT scope_id, entries_per_key, byte_limit FROM scopes ORDER BY scope_id")
        .all(),
    ).toEqual([
      { scope_id: "codex-v3", entries_per_key: 1, byte_limit: 256 * 1024 * 1024 },
      { scope_id: "hq", entries_per_key: 1, byte_limit: 256 * 1024 * 1024 },
    ]);

    const add = (target: string[], digest: string) =>
      run(
        [...target, "--reader-add", "ci"],
        { ...readerEnv, JONES_SCOPE_READER_SHA256: digest },
        fetch,
        io,
      );
    expect(await add(codex, legacyDigest)).toBe(2);
    expect(err.at(-1)).toContain("legacy reader");
    expect(await add(codex, scopedDigest)).toBe(0);
    expect(await add(codex, scopedDigest)).toBe(0);
    expect(await add(hq, scopedDigest)).toBe(1);
    expect(await run([...codex, "--reader-revoke", "ci"], env, fetch, io)).toBe(0);
    expect(await run([...codex, "--reader-revoke", "ci"], env, fetch, io)).toBe(0);
    expect(await add(codex, scopedDigest)).toBe(1);
    expect(await add(hq, scopedDigest)).toBe(1);
    expect(
      database.prepare("SELECT scope_id, key_id FROM jones_scope_reader_tokens").all(),
    ).toEqual([{ scope_id: "codex-v3", key_id: "ci" }]);
    expect(requests.some(({ body }) => body?.includes(legacyDigest))).toBe(false);
    expect([...out, ...err].join("")).not.toContain(scopedDigest);
  } finally {
    database.close();
  }
});
