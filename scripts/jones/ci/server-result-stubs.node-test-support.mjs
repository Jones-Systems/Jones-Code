// Stubs for the server result cache tests: an independent CBOR writer, a local Worker and GitHub
// API, and fixtures for pull request and main environments. Not a test file.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  buildManifest,
  canonicalRepository,
  markerName,
  sha256,
} from "./server-result-manifest.mjs";

export const commit = "a".repeat(40);
export const baseCommit = "b".repeat(40);
export const producer = { repository: canonicalRepository, commit, run: "500", attempt: "1" };
export const runtime = { node: "v26.15.1", platform: "linux", arch: "x64" };
export const token = "reader-token-0123456789abcdef0123456789";

// An independent CBOR writer: the module under test must not be its own oracle.
export function head(major, length) {
  if (length < 24) return Buffer.of((major << 5) | length);
  if (length < 256) return Buffer.of((major << 5) | 24, length);
  if (length < 65_536) return Buffer.of((major << 5) | 25, length >> 8, length & 255);
  const value = Buffer.alloc(5);
  value[0] = (major << 5) | 26;
  value.writeUInt32BE(length, 1);
  return value;
}
export const text = (value) => [head(3, Buffer.byteLength(value)), Buffer.from(value)];
export const bytes = (value) => [head(2, value.length), Buffer.from(value)];
export const exact = (...values) =>
  Buffer.concat([
    head(5, 2),
    ...text("kind"),
    ...text("exact"),
    ...text("entries"),
    head(4, values.length),
    ...values.flatMap((value) => [
      head(5, 2),
      ...text("value"),
      ...bytes(value),
      ...text("blob_id"),
      Buffer.of(0xf6),
    ]),
  ]);
export const fallback = (key) =>
  Buffer.concat([head(5, 2), ...text("kind"), ...text("fallback"), ...text("key"), ...bytes(key)]);

export function decodeRequest(body) {
  let offset = 0;
  const read = () => {
    const first = body[offset++];
    const info = first & 31;
    let length = info;
    if (info === 24) length = body[offset++];
    else if (info === 25) {
      length = body.readUInt16BE(offset);
      offset += 2;
    } else if (info === 26) {
      length = body.readUInt32BE(offset);
      offset += 4;
    }
    return [first >> 5, length];
  };
  const [major, pairs] = read();
  NodeAssert.equal(major, 5);
  const fields = {};
  for (let index = 0; index < pairs; index += 1) {
    const [nameMajor, nameLength] = read();
    NodeAssert.equal(nameMajor, 3);
    const name = body.subarray(offset, offset + nameLength).toString();
    offset += nameLength;
    const [valueMajor, valueLength] = read();
    NodeAssert.equal(valueMajor, 2);
    fields[name] = body.subarray(offset, offset + valueLength);
    offset += valueLength;
  }
  NodeAssert.equal(offset, body.length);
  return fields;
}

export async function serve(t, handler) {
  const requests = [];
  const server = NodeHttp.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const record = {
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(record);
      handler(record, response);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

export const send = (response, status, body = "", headers = {}) => {
  response.writeHead(status, headers);
  response.end(body);
};

export function fileEntry(overrides = {}) {
  return {
    inputDigest: "1".repeat(64),
    caseDigest: "2".repeat(64),
    passed: 3,
    skipped: 1,
    failed: 0,
    ...overrides,
  };
}

export function makeManifest(files, identity = producer) {
  return buildManifest({
    producer: identity,
    runtime,
    shardCount: 8,
    entries: new Map(Object.entries(files)),
  });
}

export function scratch(t) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-result-manifest-"));
  t.after(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export function githubStub(
  t,
  { runs, ancestors = [commit], comparisons = {}, artifacts = {}, jobs = {} },
) {
  return serve(t, (request, response) => {
    const url = new URL(request.url, "http://stub");
    const json = (value) =>
      send(response, 200, JSON.stringify(value), { "Content-Type": "application/json" });
    if (url.pathname === `/repos/${canonicalRepository}/actions/workflows/ci.yml/runs`)
      return json({ workflow_runs: runs });
    const comparison = /\/compare\/([a-f0-9]+)\.\.\.([a-f0-9]+)$/.exec(url.pathname);
    if (comparison) {
      const [, base, head] = comparison;
      const index = ancestors.filter((sha) => sha !== base).indexOf(head);
      return json(
        comparisons[head] ??
          (index === -1
            ? { status: "diverged", ahead_by: 1, behind_by: 1 }
            : { status: "behind", ahead_by: 0, behind_by: index + 1 }),
      );
    }
    const match = /\/actions\/runs\/(\d+)\/(artifacts|attempts\/(\d+)\/jobs)$/.exec(url.pathname);
    if (match) {
      const [, run, , attempt] = match;
      const page = Number(url.searchParams.get("page") ?? "1");
      const size = Number(url.searchParams.get("per_page") ?? "30");
      const all = (attempt ? jobs[run]?.[attempt] : artifacts[run]) ?? [];
      return json({
        total_count: all.length,
        [attempt ? "jobs" : "artifacts"]: all.slice((page - 1) * size, page * size),
      });
    }
    send(response, 404, "not found");
  });
}

export const mainRun = (overrides = {}) => ({
  id: 500,
  head_sha: commit,
  head_branch: "main",
  event: "push",
  status: "completed",
  conclusion: "success",
  path: ".github/workflows/ci.yml",
  repository: { full_name: canonicalRepository },
  ...overrides,
});
export const marker = (sha, attempt = "1", digest = sha256("manifest"), overrides = {}) => ({
  name: markerName({ commit: sha, attempt, sha256: digest }),
  expired: false,
  ...overrides,
});

export const successfulServerJobs = () =>
  [
    ...Array.from({ length: 8 }, (_, i) => `Test Server ${i + 1}`),
    "Server Cache (main R2 publisher)",
  ].map((name) => ({ name, status: "completed", conclusion: "success" }));

export const planned = [
  "src/a.test.ts",
  "src/b.test.ts",
  "src/c.test.ts",
  "src/d.test.ts",
  "src/e.test.ts",
];
export const digestOf = (file) => sha256("input:" + file);

export function stubInputs(overrides = {}) {
  return {
    toolchain: runtime,
    inspect: (file) =>
      file in overrides
        ? overrides[file]
        : { eligible: true, inputDigest: digestOf(file), inputs: 3 },
  };
}

export function prEnvironment(directory, urls, overrides = {}) {
  const event = NodePath.join(directory, "event.json");
  NodeFS.writeFileSync(
    event,
    JSON.stringify({
      pull_request: {
        head: { repo: { full_name: canonicalRepository } },
        base: { sha: baseCommit },
        user: { login: "someone" },
      },
    }),
  );
  return {
    GITHUB_REPOSITORY: canonicalRepository,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_ACTOR: "someone",
    GITHUB_SHA: "f".repeat(40),
    GITHUB_RUN_ID: "900",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_EVENT_PATH: event,
    GITHUB_API_URL: urls.github,
    JONES_TASK_CACHE_URL: urls.worker + "/projects/t3code",
    T3_TASK_CACHE_READ_TOKEN: token,
    GH_TOKEN: "ghs_token",
    ...overrides,
  };
}

export async function planning(
  t,
  { manifestFiles, manifestBytes, markerDigest, entries, runs, artifacts, ancestors, worker },
) {
  const directory = scratch(t);
  const built = manifestBytes
    ? { bytes: manifestBytes, sha256: sha256(manifestBytes) }
    : makeManifest(manifestFiles);
  const digest = markerDigest ?? built.sha256;
  const github = await githubStub(t, {
    runs: runs ?? [mainRun()],
    ancestors: ancestors ?? [commit],
    artifacts: artifacts ?? { 500: [marker(commit, "1", digest)] },
  });
  const cache = await serve(
    t,
    worker ??
      ((_request, response) =>
        send(response, 200, exact(entries ?? built.bytes), { "Content-Type": "application/cbor" })),
  );
  return { directory, built, github, cache, urls: { github: github.url, worker: cache.url } };
}

export const everyFile = () =>
  Object.fromEntries(planned.map((file) => [file, fileEntry({ inputDigest: digestOf(file) })]));

export const report = (files) => ({
  success: true,
  numFailedTests: 0,
  numTotalTests: files.reduce((total, [, cases]) => total + cases.length, 0),
  testResults: files.map(([name, cases]) => ({
    name,
    assertionResults: cases.map(([title, status]) => ({
      ancestorTitles: ["suite"],
      title,
      status,
    })),
  })),
});

export function writeReceipts(directory, shards, overrides = {}) {
  const count = shards.length;
  shards.forEach((files, index) => {
    const name = NodePath.join(directory, `test-cases-test_server-a1-s${index}`);
    NodeFS.mkdirSync(name, { recursive: true });
    const raw = JSON.stringify(report(files));
    NodeFS.writeFileSync(NodePath.join(name, "test-results.json"), raw);
    NodeFS.writeFileSync(
      NodePath.join(name, "test-receipt.json"),
      JSON.stringify({
        schema: "jones.ci-test-receipt/v1",
        repository: canonicalRepository,
        commit,
        eventCommit: commit,
        event: "push",
        ref: "refs/heads/main",
        run: "500",
        attempt: "1",
        job: "test_server",
        serverEnvironmentDigest: sha256("test environment"),
        command: `vp run --filter t3 test --shard ${index + 1}/${count} --reporter=default`,
        outcome: "success",
        reportSha256: sha256(raw),
        ...overrides[index],
      }),
    );
  });
}

/**
 * Per-shard overrides that turn `writeReceipts` output into v2 receipts: the execution mode with
 * its matching command, a fresh timestamp and one timing per reported file. `extra(index)` adds
 * or replaces fields for a single shard.
 */
export function v2Receipts(shards, mode, extra = () => ({})) {
  const count = shards.length;
  return shards.map((files, index) => ({
    schema: "jones.ci-test-receipt/v2",
    command:
      mode === "parallel"
        ? `node scripts/jones/ci/server-hosted-run.mjs --shard ${index + 1}/${count}`
        : `vp run --filter t3 test --shard ${index + 1}/${count} --reporter=default`,
    executionMode: mode,
    freshProducedAt: "2026-12-17T09:30:00.000Z",
    fileTimings: Object.fromEntries(
      files.map(([name], position) => [
        "apps/server/" + name.replace(/^.*\/apps\/server\//, ""),
        100 + position,
      ]),
    ),
    ...extra(index),
  }));
}

export const server = (directory) => NodePath.join(directory, "apps/server");
export const runEnvironment = (directory, extra = {}) => ({
  GITHUB_REPOSITORY: canonicalRepository,
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/heads/main",
  GITHUB_SHA: commit,
  GITHUB_RUN_ID: "500",
  GITHUB_RUN_ATTEMPT: "1",
  JONES_SERVER_RECEIPTS_DIR: NodePath.join(directory, "receipts"),
  RUNNER_TEMP: NodePath.join(directory, "temp"),
  GITHUB_OUTPUT: NodePath.join(directory, "output"),
  GITHUB_STEP_SUMMARY: NodePath.join(directory, "summary"),
  ...extra,
});

export const twoShards = (directory) => [
  [
    [
      NodePath.join(server(directory), "src/a.test.ts"),
      [
        ["one", "passed"],
        ["two", "skipped"],
      ],
    ],
    [NodePath.join(server(directory), "src/dynamic.test.ts"), [["three", "passed"]]],
  ],
  [
    [NodePath.join(server(directory), "src/b.test.ts"), [["four", "passed"]]],
    [
      NodePath.join(server(directory), "integration/transferBudgetV2.integration.test.ts"),
      [["five", "passed"]],
    ],
  ],
];
export const publisherInputs = {
  toolchain: runtime,
  inspect: (file) =>
    file === "src/dynamic.test.ts"
      ? { eligible: false, reason: "dynamic-import:src/dynamic.test.ts" }
      : file.startsWith("integration/")
        ? { eligible: false, reason: "always-fresh" }
        : { eligible: true, inputDigest: digestOf(file), inputs: 2 },
};
