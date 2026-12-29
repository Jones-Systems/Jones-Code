import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import {
  CacheFallback,
  alwaysFresh,
  buildManifest,
  buildRunManifest,
  cacheEnvironment,
  canonicalRepository,
  childEnvironment,
  chooseAudit,
  cleanEndpoint,
  decodeFetchResponse,
  encodeEnvelope,
  fetchManifestBytes,
  manifestKey,
  markerName,
  parseManifest,
  parseMarkerName,
  planShard as planPreparedShard,
  prepareManifest,
  publish,
  reconcileShard,
  resolveProducer,
  sha256,
  serverEnvironmentDigest,
  shardEvidence,
  storeManifestBytes,
  storeRequestBody,
  verifyAudit,
  workerUserAgent,
} from "./server-result-manifest.mjs";
import {
  baseCommit,
  bytes,
  commit,
  decodeRequest,
  digestOf,
  everyFile,
  exact,
  fallback,
  fileEntry,
  githubStub,
  head,
  mainRun,
  makeManifest,
  marker,
  planned,
  planning,
  prEnvironment,
  producer,
  publisherInputs,
  runEnvironment,
  runtime,
  scratch,
  send,
  serve,
  server,
  stubInputs,
  successfulServerJobs,
  text,
  token,
  twoShards,
  v2Receipts,
  writeReceipts,
} from "./server-result-stubs.node-test-support.mjs";

NodeTest.test(
  "an explicit cache epoch salts the environment digest without changing the default",
  () => {
    const env = { CI: "true", GITHUB_ACTIONS: "true", NODE_ENV: "test", ImageVersion: "1" };
    const original = sha256(
      JSON.stringify(["true", "true", "test", null, null, null, null, "1", null]),
    );
    NodeAssert.equal(serverEnvironmentDigest(env), original);
    NodeAssert.equal(
      serverEnvironmentDigest({ ...env, JONES_SERVER_R2_CACHE_EPOCH: "" }),
      original,
    );
    const bumped = serverEnvironmentDigest({ ...env, JONES_SERVER_R2_CACHE_EPOCH: "2" });
    NodeAssert.notEqual(bumped, original);
    NodeAssert.notEqual(
      serverEnvironmentDigest({ ...env, JONES_SERVER_R2_CACHE_EPOCH: "3" }),
      bumped,
    );
  },
);

async function planShard(options) {
  return planPreparedShard({ ...options, prepared: await prepareManifest(options) });
}

NodeTest.test("manifest preparation and environment capture run without Vite or the app", (t) => {
  const directory = scratch(t);
  for (const file of ["server-result-manifest.mjs", "server-result-cases.mjs", "test-receipt.cjs"])
    NodeFS.copyFileSync(NodePath.join(import.meta.dirname, file), NodePath.join(directory, file));
  const env = {
    RUNNER_TEMP: directory,
    GITHUB_ENV: NodePath.join(directory, "env"),
    CI: "true",
    GH_TOKEN: "synthetic",
    T3_TASK_CACHE_READ_TOKEN: "synthetic",
  };
  for (const command of ["fetch", "environment"])
    NodeChildProcess.execFileSync(process.execPath, ["server-result-manifest.mjs", command], {
      cwd: directory,
      env,
    });
  const receipt = NodeFS.readFileSync(
    NodePath.join(directory, "jones-server-r2-manifest.json"),
    "utf8",
  );
  NodeAssert.deepEqual(JSON.parse(receipt), { reason: "missing-endpoint" });
  NodeAssert.equal(
    NodeFS.readFileSync(env.GITHUB_ENV, "utf8"),
    `JONES_SERVER_ENVIRONMENT_DIGEST=${serverEnvironmentDigest(env)}\n`,
  );
});

NodeTest.test("cache environment uses the first parent of a shallow PR merge checkout", (t) => {
  const directory = scratch(t);
  const checkout = NodePath.join(directory, "checkout");
  const git = (...args) =>
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args],
      { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  git("init", "--object-format=sha1", "--initial-branch=main");
  git("commit", "--allow-empty", "-m", "base");
  const staleBase = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const firstParent = git("commit-tree", tree, "-p", staleBase, "-m", "live main");
  const secondParent = git("commit-tree", tree, "-p", staleBase, "-m", "PR head");
  const merge = git("commit-tree", tree, "-p", firstParent, "-p", secondParent, "-m", "PR merge");
  git("update-ref", "HEAD", merge);
  git("clone", "--depth=1", "--no-local", directory, checkout);
  NodeAssert.equal(git("-C", checkout, "rev-parse", "--is-shallow-repository"), "true");

  const env = prEnvironment(directory, {
    github: "https://api.github.com",
    worker: "https://cache.example",
  });
  const configuredBase = (head, cwd) => {
    const event = JSON.parse(NodeFS.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    event.pull_request.head.sha = head;
    event.pull_request.base.sha = staleBase;
    NodeFS.writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify(event));
    return cacheEnvironment(env, { cwd }).baseSha;
  };
  NodeAssert.equal(configuredBase(secondParent, checkout), firstParent);
  NodeAssert.equal(configuredBase(firstParent, checkout), staleBase);
  git("update-ref", "HEAD", secondParent);
  NodeAssert.equal(configuredBase(secondParent, directory), staleBase);
  NodeAssert.equal(configuredBase(secondParent, NodePath.join(directory, "missing")), staleBase);
});

NodeTest.test("the publish CLI loads its inputs and handles a missing cache endpoint", (t) => {
  const directory = scratch(t);
  const env = runEnvironment(directory);
  writeReceipts(env.JONES_SERVER_RECEIPTS_DIR, [
    [[NodePath.join(server(directory), alwaysFresh[0]), [["one", "passed"]]]],
  ]);
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [
      NodePath.join(import.meta.dirname, "server-result-manifest.mjs"),
      "publish",
      "--expected-shards",
      "1",
    ],
    { cwd: directory, env, encoding: "utf8", timeout: 10_000 },
  );
  NodeAssert.ifError(result.error);
  NodeAssert.equal(result.status, 0, result.stderr);
  NodeAssert.match(result.stdout, /Manifest not published \(invalid-endpoint\)/);
  NodeAssert.equal(NodeFS.readFileSync(env.GITHUB_OUTPUT, "utf8"), "published=false\n");
});

NodeTest.test("the planning process rejects a changed manifest handoff", async (t) => {
  const setup = await planning(t, { manifestFiles: everyFile() });
  const env = prEnvironment(setup.directory, setup.urls);
  const prepared = await prepareManifest({ env, runtime, allowLoopbackHttp: true });
  NodeAssert.ok(prepared.value);
  const plan = planPreparedShard({
    files: planned,
    shard: "1/8",
    env: childEnvironment(env),
    runtime,
    inputs: stubInputs(),
    prepared: { ...prepared, value: Buffer.from("{}").toString("base64") },
  });
  NodeAssert.equal(plan.reason, "sha256-mismatch");
  NodeAssert.deepEqual(plan.freshFiles, planned);
});

NodeTest.test("the envelope writes definite CBOR heads at every length boundary", () => {
  for (const length of [0, 23, 24, 255, 256, 65_535, 65_536]) {
    const value = Buffer.alloc(length, 9);
    const encoded = encodeEnvelope({ key: Buffer.from("k"), value });
    const expected = Buffer.concat([
      head(5, 2),
      ...text("key"),
      ...bytes(Buffer.from("k")),
      ...text("value"),
      ...bytes(value),
    ]);
    NodeAssert.ok(encoded.equals(expected), `length ${length}`);
    NodeAssert.deepEqual(decodeRequest(encoded).value, value);
  }
});

NodeTest.test(
  "the store body is one multipart metadata part in the Worker's accepted shape",
  () => {
    const { body, contentType } = storeRequestBody(
      producer,
      Buffer.from("value"),
      "jones-boundary",
    );
    NodeAssert.equal(contentType, "multipart/form-data; boundary=jones-boundary");
    const raw = body.toString("latin1");
    NodeAssert.ok(
      raw.startsWith(
        '--jones-boundary\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/cbor\r\n\r\n',
      ),
    );
    NodeAssert.ok(raw.endsWith("\r\n--jones-boundary--\r\n"));
    NodeAssert.equal(raw.split("--jones-boundary").length, 3);
    NodeAssert.ok(!/Content-Transfer-Encoding/i.test(raw));
    const start = raw.indexOf("\r\n\r\n") + 4;
    const metadata = body.subarray(start, body.length - "\r\n--jones-boundary--\r\n".length);
    const fields = decodeRequest(metadata);
    NodeAssert.deepEqual(Object.keys(fields), ["key", "secondary_key", "value"]);
    NodeAssert.deepEqual(fields.key, manifestKey(producer));
    NodeAssert.equal(fields.value.toString(), "value");
    NodeAssert.deepEqual(JSON.parse(fields.key), [
      "jones.server-result-manifest/v1",
      canonicalRepository,
      commit,
      "500",
      "1",
    ]);
  },
);

NodeTest.test("fetch responses decode only the exact and fallback shapes", () => {
  NodeAssert.deepEqual(
    decodeFetchResponse(exact(Buffer.from("new"), Buffer.from("old"))).entries.map((entry) =>
      entry.value.toString(),
    ),
    ["new", "old"],
  );
  NodeAssert.equal(decodeFetchResponse(fallback(Buffer.from("k"))).kind, "fallback");
  const good = exact(Buffer.from("x"));
  const malformed = {
    truncated: good.subarray(0, good.length - 3),
    trailing: Buffer.concat([good, Buffer.of(0)]),
    "not a map": Buffer.of(0x80),
    "unknown field": Buffer.concat([
      head(5, 2),
      ...text("kind"),
      ...text("exact"),
      ...text("zzz"),
      ...text("exact"),
    ]),
    "text value": Buffer.concat([
      head(5, 2),
      ...text("kind"),
      ...text("exact"),
      ...text("entries"),
      head(4, 1),
      head(5, 2),
      ...text("value"),
      ...text("oops"),
      ...text("blob_id"),
      Buffer.of(0xf6),
    ]),
    "exact with a key": Buffer.concat([
      head(5, 2),
      ...text("kind"),
      ...text("exact"),
      ...text("key"),
      ...bytes(Buffer.from("k")),
    ]),
    "too many entries": exact(...Array.from({ length: 17 }, () => Buffer.from("x"))),
  };
  for (const [name, input] of Object.entries(malformed))
    NodeAssert.throws(() => decodeFetchResponse(input), CacheFallback, name);
  // A declared 5 MiB value is refused before any bytes are read.
  const oversized = Buffer.concat([
    head(5, 2),
    ...text("kind"),
    ...text("exact"),
    ...text("entries"),
    head(4, 1),
    head(5, 2),
    ...text("value"),
    head(2, 5 * 1024 * 1024),
  ]);
  NodeAssert.throws(() => decodeFetchResponse(oversized), { reason: "value-too-large" });
});

NodeTest.test("endpoints must be clean HTTPS URLs", () => {
  NodeAssert.ok(cleanEndpoint("https://cache.example/projects/t3code"));
  for (const bad of [
    "http://cache.example/projects/t3code",
    "https://user:pass@cache.example/p",
    "https://cache.example/p?x=1",
    "https://cache.example/p#frag",
    "https://cache.example/ p",
    "",
    undefined,
  ])
    NodeAssert.ok(!cleanEndpoint(bad), String(bad));
  NodeAssert.ok(cleanEndpoint("http://127.0.0.1:1/p", { allowLoopbackHttp: true }));
  NodeAssert.ok(!cleanEndpoint("http://cache.example/p", { allowLoopbackHttp: true }));
});

NodeTest.test("marker names carry the commit prefix, attempt and full manifest SHA-256", () => {
  const digest = sha256("manifest");
  const name = markerName({ commit, attempt: "2", sha256: digest });
  NodeAssert.equal(name, `jones-server-r2-manifest-v1-${commit.slice(0, 12)}-a2-${digest}`);
  NodeAssert.deepEqual(parseMarkerName(name), {
    commit12: commit.slice(0, 12),
    attempt: "2",
    sha256: digest,
  });
  for (const bad of [
    name.toUpperCase(),
    name.slice(0, -1),
    name + "0",
    name.replace("-v1-", "-v2-"),
    name.replace("-a2-", "-a0-"),
    name.replace(commit.slice(0, 12), commit.slice(0, 11)),
    "x" + name,
  ])
    NodeAssert.equal(parseMarkerName(bad), null, bad);
});

NodeTest.test("a manifest is deterministic, sorted and bounded", () => {
  const entries = new Map([
    ["src/b.test.ts", fileEntry()],
    ["src/a.test.ts", fileEntry({ caseDigest: "3".repeat(64) })],
  ]);
  const one = buildManifest({ producer, runtime, shardCount: 8, entries });
  const two = buildManifest({
    producer,
    runtime,
    shardCount: 8,
    entries: new Map([...entries].reverse()),
  });
  NodeAssert.ok(one.bytes.equals(two.bytes));
  NodeAssert.equal(one.sha256, sha256(one.bytes));
  NodeAssert.deepEqual(Object.keys(JSON.parse(one.bytes).files), [
    "src/a.test.ts",
    "src/b.test.ts",
  ]);
  const huge = new Map(
    Array.from({ length: 30_000 }, (_, index) => [
      `src/generated/file-${index}.test.ts`,
      fileEntry(),
    ]),
  );
  NodeAssert.throws(() => buildManifest({ producer, runtime, shardCount: 8, entries: huge }), {
    reason: "value-too-large",
  });
});

NodeTest.test(
  "a manifest must name the exact producer and runtime and hold only passing entries",
  () => {
    const { bytes } = makeManifest({ "src/a.test.ts": fileEntry() });
    NodeAssert.ok(parseManifest(bytes, producer, runtime).files["src/a.test.ts"]);
    const rejections = [
      [
        "repository",
        { ...producer, repository: "Jones-Systems/Other" },
        runtime,
        "metadata-mismatch",
      ],
      ["commit", { ...producer, commit: baseCommit }, runtime, "metadata-mismatch"],
      ["run", { ...producer, run: "501" }, runtime, "metadata-mismatch"],
      ["attempt", { ...producer, attempt: "2" }, runtime, "metadata-mismatch"],
      ["node", producer, { ...runtime, node: "v26.0.0" }, "runtime-mismatch"],
      ["platform", producer, { ...runtime, platform: "darwin" }, "runtime-mismatch"],
      ["arch", producer, { ...runtime, arch: "arm64" }, "runtime-mismatch"],
    ];
    for (const [name, expectedProducer, expectedRuntime, reason] of rejections)
      NodeAssert.throws(
        () => parseManifest(bytes, expectedProducer, expectedRuntime),
        { reason },
        name,
      );
    const invalid = [
      ["failed", fileEntry({ failed: 1 })],
      ["no passing case", fileEntry({ passed: 0 })],
      ["bad input digest", fileEntry({ inputDigest: "xyz" })],
      ["bad case digest", fileEntry({ caseDigest: "" })],
      ["negative skipped", fileEntry({ skipped: -1 })],
    ];
    for (const [name, entry] of invalid)
      NodeAssert.throws(
        () => parseManifest(makeManifest({ "src/a.test.ts": entry }).bytes, producer, runtime),
        { reason: "manifest-invalid" },
        name,
      );
    NodeAssert.throws(() => parseManifest(Buffer.from("not json"), producer, runtime), {
      reason: "manifest-invalid",
    });
    NodeAssert.throws(
      () =>
        parseManifest(
          Buffer.from(JSON.stringify({ schema: "other", files: {} })),
          producer,
          runtime,
        ),
      { reason: "manifest-invalid" },
    );
  },
);

NodeTest.test(
  "a fetch sends the read token and user agent and picks the entry the marker names",
  async (t) => {
    const wanted = Buffer.from("the manifest");
    const worker = await serve(t, (_request, response) =>
      send(response, 200, exact(Buffer.from("decoy"), wanted), {
        "Content-Type": "application/cbor",
      }),
    );
    const value = await fetchManifestBytes({
      endpoint: worker.url + "/projects/t3code",
      token,
      identity: producer,
      expectedSha256: sha256(wanted),
    });
    NodeAssert.deepEqual(value, wanted);
    const [request] = worker.requests;
    NodeAssert.equal(request.method, "POST");
    NodeAssert.equal(request.url, "/projects/t3code/fetch");
    NodeAssert.equal(request.headers["user-agent"], workerUserAgent);
    NodeAssert.equal(request.headers["x-jones-task-cache-read-token"], token);
    NodeAssert.equal(request.headers["content-type"], "application/cbor");
    NodeAssert.equal(request.headers.authorization, undefined);
    const fields = decodeRequest(request.body);
    NodeAssert.deepEqual(fields.key, manifestKey(producer));
    NodeAssert.deepEqual(Object.keys(fields), ["key", "secondary_key"]);
  },
);

NodeTest.test("one refused fetch is repeated instead of losing the shard's reuse", async (t) => {
  const wanted = Buffer.from("the manifest");
  const worker = await serve(t, (_request, response) =>
    worker.requests.length === 1
      ? send(response, 503, "Service unavailable (concurrency_limit)", { "Retry-After": "60" })
      : send(response, 200, exact(wanted)),
  );
  const value = await fetchManifestBytes({
    endpoint: worker.url + "/projects/t3code",
    token,
    identity: producer,
    expectedSha256: sha256(wanted),
    retryDelayMs: 1,
  });
  NodeAssert.deepEqual(value, wanted);
  NodeAssert.equal(worker.requests.length, 2);
  NodeAssert.deepEqual(worker.requests[1].body, worker.requests[0].body);
});

NodeTest.test("a truncated stream and a busy retry can recover on the third fetch", async () => {
  const value = Buffer.from("verified");
  const replies = [
    new Response(exact(value).subarray(0, -1)),
    new Response(null, { status: 503 }),
    new Response(exact(value)),
  ];
  const delays = [];
  const actual = await fetchManifestBytes({
    endpoint: "https://worker.invalid",
    token,
    identity: producer,
    expectedSha256: sha256(value),
    fetchImpl: async () => replies.shift(),
    sleep: async (ms) => delays.push(ms),
    retryDelayMs: 42,
  });
  NodeAssert.deepEqual(actual, value);
  NodeAssert.deepEqual(delays, [42, 42]);
});

NodeTest.test("store retries reuse identical bytes and stop on any permanent refusal", async () => {
  for (const failure of [503, 429, "TimeoutError", "TypeError"]) {
    const attempts = [];
    const delays = [];
    const options = {
      endpoint: "https://worker.invalid",
      oidcToken: "aaaa.bbbb.cccc",
      identity: producer,
      value: Buffer.from("unchanged"),
      sleep: async (ms) => delays.push(ms),
      fetchImpl: async (url, { body, headers, redirect }) => {
        attempts.push({ url, body: Buffer.from(body), headers: { ...headers }, redirect });
        if (attempts.length === 3) return new Response();
        if (typeof failure === "number") return new Response(null, { status: failure });
        throw Object.assign(new Error("network"), { name: failure });
      },
    };
    await storeManifestBytes(options);
    NodeAssert.equal(attempts.length, 3);
    NodeAssert.deepEqual(attempts[1], attempts[0]);
    NodeAssert.deepEqual(attempts[2], attempts[0]);
    NodeAssert.equal(delays.length, 2);
    NodeAssert.ok(delays.every((ms) => ms >= 5000 && ms <= 10000));
  }
  for (const status of [400, 401, 403, 404, 409, 413]) {
    let requests = 0;
    await NodeAssert.rejects(
      storeManifestBytes({
        endpoint: "https://worker.invalid",
        oidcToken: "aaaa.bbbb.cccc",
        identity: producer,
        value: Buffer.from("unchanged"),
        sleep: async () => {},
        fetchImpl: async () => new Response(null, { status: ++requests === 1 ? 503 : status }),
      }),
      CacheFallback,
    );
    NodeAssert.equal(requests, 2);
  }
});

NodeTest.test("every Worker failure is a structured fallback, never an exception", async (t) => {
  const cases = [
    ["rate-limited", (_request, r) => send(r, 429, "Too many requests")],
    ["server-error-500", (_request, r) => send(r, 500, "boom")],
    [
      "server-error-503",
      (_request, r) => send(r, 503, "Service unavailable (db)", { "Retry-After": "60" }),
    ],
    ["cloudflare-1027", (_request, r) => send(r, 403, "error code: 1027")],
    ["cloudflare-1010", (_request, r) => send(r, 403, "error code: 1010")],
    ["denied-403", (_request, r) => send(r, 403, "Forbidden")],
    ["denied-401", (_request, r) => send(r, 401, "Unauthorized")],
    ["miss", (_request, r) => send(r, 404, "miss")],
    ["redirect", (_request, r) => send(r, 302, "", { Location: "https://elsewhere.invalid/" })],
    ["malformed-cbor", (_request, r) => send(r, 200, Buffer.from("not cbor at all"))],
    ["malformed-cbor", (_request, r) => send(r, 200, exact(Buffer.from("x")).subarray(0, 9))],
    ["response-too-large", (_request, r) => send(r, 200, Buffer.alloc(21 * 1024 * 1024))],
    ["timeout", () => {}],
    ["miss", (_request, r) => send(r, 200, fallback(Buffer.from("other")))],
    ["sha256-mismatch", (_request, r) => send(r, 200, exact(Buffer.from("other manifest")))],
  ];
  for (const [reason, handler] of cases) {
    const worker = await serve(t, handler);
    await NodeAssert.rejects(
      fetchManifestBytes({
        endpoint: worker.url + "/projects/t3code",
        token,
        identity: producer,
        expectedSha256: sha256("the manifest"),
        timeoutMs: 300,
        retryDelayMs: 1,
      }),
      (error) => error instanceof CacheFallback && error.reason === reason,
      reason,
    );
    const retry =
      reason.startsWith("server-error-") ||
      ["rate-limited", "timeout", "malformed-cbor"].includes(reason);
    NodeAssert.equal(worker.requests.length, retry ? 3 : 1, reason);
  }
  // A closed port is a network error, not a crash.
  await NodeAssert.rejects(
    fetchManifestBytes({
      endpoint: "http://127.0.0.1:1/projects/t3code",
      token,
      identity: producer,
      expectedSha256: sha256("x"),
      timeoutMs: 300,
      sleep: async () => {},
    }),
    (error) => error instanceof CacheFallback && error.reason === "network-error",
  );
});

NodeTest.test(
  "producer selection rejects invalid runs and picks the latest valid marker attempt",
  async (t) => {
    const digest = sha256("manifest");
    const older = "c".repeat(40);
    const github = await githubStub(t, {
      runs: [
        mainRun({ id: 600, head_sha: "d".repeat(40) }),
        mainRun({ id: 590, head_sha: baseCommit, conclusion: "failure" }),
        mainRun({ id: 588, head_sha: baseCommit, conclusion: "cancelled" }),
        mainRun({ id: 587, head_sha: baseCommit, conclusion: "timed_out" }),
        mainRun({ id: 585, head_sha: baseCommit, status: "in_progress" }),
        mainRun({ id: 580, head_sha: baseCommit, head_branch: "feature" }),
        mainRun({ id: 570, head_sha: baseCommit, event: "workflow_dispatch" }),
        mainRun({ id: 560, head_sha: baseCommit, path: ".github/workflows/other.yml" }),
        mainRun({ id: 550, head_sha: baseCommit, repository: { full_name: "Jones-Systems/Fork" } }),
        mainRun({ id: 540, head_sha: baseCommit }),
        mainRun({ id: 530, head_sha: older }),
        mainRun({ id: 500 }),
      ],
      ancestors: [baseCommit, older, commit],
      artifacts: {
        600: [marker("d".repeat(40))],
        590: [marker(baseCommit, "1", digest, { expired: true })],
        588: [marker(baseCommit)],
        587: [marker(baseCommit)],
        585: [marker(baseCommit)],
        580: [marker(baseCommit)],
        570: [marker(baseCommit)],
        560: [marker(baseCommit)],
        550: [marker(baseCommit)],
        540: [marker(baseCommit, "1", digest, { expired: true }), marker(commit)],
        530: [marker(older, "1"), marker(older, "3", sha256("later attempt")), marker(older, "2")],
        500: [marker(commit, "1", digest)],
      },
    });
    const resolved = await resolveProducer({
      api: github.url,
      repository: canonicalRepository,
      token: "ghs_token",
      baseSha: baseCommit,
    });
    // 600 diverged from the base; 590-540 fail a canonical-run rule or have no valid marker.
    NodeAssert.deepEqual(resolved, {
      repository: canonicalRepository,
      commit: older,
      run: "530",
      attempt: "3",
      manifestSha256: sha256("later attempt"),
    });
    const calls = github.requests.map((request) => request.url.split("?")[0]);
    NodeAssert.ok(
      github.requests.every((request) => request.headers.authorization === "Bearer ghs_token"),
    );
    NodeAssert.ok(calls.includes(`/repos/${canonicalRepository}/actions/runs/530/artifacts`));
    for (const rejected of [588, 587, 585, 580, 570, 560, 550])
      NodeAssert.ok(
        !calls.includes(`/repos/${canonicalRepository}/actions/runs/${rejected}/artifacts`),
      );
    NodeAssert.ok(calls.every((path) => !path.endsWith("/jobs")));
  },
);

NodeTest.test(
  "marker-less main replays consume lookback but no published candidates",
  async (t) => {
    const runs = [505, 504, 503, 502, 501, 500].map((id) => mainRun({ id }));
    const github = await githubStub(t, {
      runs,
      artifacts: {
        504: [marker(commit, "1", sha256("expired"), { expired: true })],
        503: [marker(baseCommit)],
        502: [marker(commit)],
        501: [marker(commit)],
      },
    });
    const resolve = (lookback) =>
      resolveProducer({
        api: github.url,
        repository: canonicalRepository,
        token,
        baseSha: baseCommit,
        candidates: 1,
        lookback,
      });
    await NodeAssert.rejects(resolve(3), { reason: "no-canonical-producer" });
    const found = await resolve(6);
    NodeAssert.equal(found.run, "502");
    NodeAssert.equal(github.requests.filter(({ url }) => url.includes("/502/artifacts")).length, 1);
    NodeAssert.ok(!github.requests.some(({ url }) => url.includes("/501/artifacts")));
  },
);

function resolveStubProducer(github) {
  return resolveProducer({
    api: github.url,
    repository: canonicalRepository,
    token,
    baseSha: baseCommit,
  });
}

function jobRequests(github) {
  return github.requests.map(({ url }) => url).filter((url) => url.includes("/jobs?"));
}

const attemptJobs = (attempt, page = 1) =>
  `/repos/${canonicalRepository}/actions/runs/501/attempts/${attempt}/jobs?per_page=100&page=${page}`;

NodeTest.test(
  "a closer failed main run can produce from the newest verified marker attempt",
  async (t) => {
    const closer = "c".repeat(40);
    const digest = sha256("verified attempt");
    const github = await githubStub(t, {
      runs: [mainRun(), mainRun({ id: 501, head_sha: closer, conclusion: "failure" })],
      ancestors: [closer, commit],
      artifacts: {
        500: [marker(commit)],
        501: [
          marker(closer, "1"),
          marker(closer, "2", digest),
          marker(closer, "3"),
          marker(closer, "4", digest, { expired: true }),
        ],
      },
      jobs: {
        501: {
          1: successfulServerJobs(),
          2: [
            ...successfulServerJobs(),
            { name: "Test", status: "completed", conclusion: "failure" },
          ],
          3: successfulServerJobs().slice(1),
          4: successfulServerJobs(),
        },
      },
    });
    NodeAssert.deepEqual(await resolveStubProducer(github), {
      repository: canonicalRepository,
      commit: closer,
      run: "501",
      attempt: "2",
      manifestSha256: digest,
    });
    NodeAssert.equal(
      github.requests[0].url,
      `/repos/${canonicalRepository}/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=30`,
    );
    NodeAssert.deepEqual(jobRequests(github), [attemptJobs(3), attemptJobs(2)]);
  },
);

NodeTest.test("an unverified failed main run falls through to a green producer", async (t) => {
  const jobs = successfulServerJobs();
  for (const [name, attempt] of [
    ["missing shard", jobs.slice(1)],
    ["failed shard", [{ ...jobs[0], conclusion: "failure" }, ...jobs.slice(1)]],
    ["missing publisher", jobs.slice(0, -1)],
    ["failed publisher", [...jobs.slice(0, -1), { ...jobs.at(-1), conclusion: "failure" }]],
    ["cancelled duplicate shard", [...jobs, { ...jobs[0], conclusion: "cancelled" }]],
    [
      "incomplete extra shard",
      [...jobs, { ...jobs[0], name: "Test Server 9", status: "in_progress" }],
    ],
  ]) {
    await t.test(name, async (t) => {
      const github = await githubStub(t, {
        runs: [mainRun({ id: 501, head_sha: baseCommit, conclusion: "failure" }), mainRun()],
        artifacts: { 501: [marker(baseCommit, "2")], 500: [marker(commit)] },
        jobs: { 501: { 1: jobs, 2: attempt } },
      });
      NodeAssert.equal((await resolveStubProducer(github)).run, "500");
      NodeAssert.deepEqual(jobRequests(github), [attemptJobs(2)]);
    });
  }
});

NodeTest.test(
  "attempt job pagination verifies shards and detects failures on later pages",
  async (t) => {
    const filler = Array.from({ length: 100 }, (_, i) => ({ name: `Other job ${i}` }));
    const jobs = successfulServerJobs();
    for (const [attempt, expectedRun] of [
      [[...filler, ...jobs], "501"],
      [[...jobs, ...filler, { ...jobs[0], conclusion: "failure" }], "500"],
      [[...jobs, ...Array.from({ length: 5 }, () => filler).flat()], "500"],
    ]) {
      const github = await githubStub(t, {
        runs: [mainRun({ id: 501, head_sha: baseCommit, conclusion: "failure" }), mainRun()],
        artifacts: { 501: [marker(baseCommit)], 500: [marker(commit)] },
        jobs: { 501: { 1: attempt } },
      });
      NodeAssert.equal((await resolveStubProducer(github)).run, expectedRun);
      NodeAssert.deepEqual(
        jobRequests(github),
        Array.from({ length: Math.min(Math.ceil(attempt.length / 100), 5) }, (_, i) =>
          attemptJobs(1, i + 1),
        ),
      );
    }
  },
);

NodeTest.test(
  "the default candidate budget allows early failures and bounds artifact lookups",
  async (t) => {
    const earlyFailures = Array.from({ length: 20 }, (_, i) =>
      mainRun({ id: 520 - i, head_sha: baseCommit, conclusion: "failure" }),
    );
    for (const count of [5, 10, 19, 20]) {
      const github = await githubStub(t, {
        runs: [...earlyFailures.slice(0, count), mainRun()],
        artifacts: { 500: [marker(commit)] },
      });
      if (count < 20) NodeAssert.equal((await resolveStubProducer(github)).run, "500");
      else
        await NodeAssert.rejects(resolveStubProducer(github), { reason: "no-canonical-producer" });
      NodeAssert.equal(
        github.requests.filter(({ url }) => url.includes("/artifacts?")).length,
        Math.min(count + 1, 20),
      );
      NodeAssert.deepEqual(jobRequests(github), []);
    }
  },
);

NodeTest.test(
  "producer selection prefers the closest related main run with a marker",
  async (t) => {
    const ahead = "d".repeat(40);
    const run = (id, head_sha) => mainRun({ id, head_sha });
    const resolve = async (
      distanceAhead,
      distanceBehind,
      runs = [run(501, ahead), run(500, commit)],
    ) => {
      const github = await githubStub(t, {
        runs,
        ancestors: [baseCommit, commit],
        comparisons: {
          [ahead]: { status: "ahead", ahead_by: distanceAhead, behind_by: 0 },
          [commit]: { status: "behind", ahead_by: 0, behind_by: distanceBehind },
        },
        artifacts: { 501: [marker(ahead)], 500: [marker(commit)], 499: [marker(baseCommit)] },
      });
      return resolveProducer({
        api: github.url,
        repository: canonicalRepository,
        token,
        baseSha: baseCommit,
      });
    };
    // No successful run for the checkout base: the next main push is much closer.
    NodeAssert.equal((await resolve(1, 20)).commit, ahead);
    NodeAssert.equal((await resolve(5, 4)).commit, commit);
    NodeAssert.equal((await resolve(4, 4)).commit, commit);
    NodeAssert.equal((await resolve(20, 21)).commit, ahead);
    NodeAssert.equal((await resolve(21, 30)).commit, commit);
    NodeAssert.equal(
      (await resolve(1, 20, [run(501, ahead), run(499, baseCommit)])).commit,
      baseCommit,
    );
  },
);

NodeTest.test("a main run path may carry its own branch ref but no other ref", async (t) => {
  const resolve = (runs) =>
    githubStub(t, { runs, artifacts: { 500: [marker(commit)] } }).then((github) =>
      resolveProducer({
        api: github.url,
        repository: canonicalRepository,
        token: "ghs_token",
        baseSha: baseCommit,
        timeoutMs: 500,
      }),
    );
  const onMain = await resolve([mainRun({ path: ".github/workflows/ci.yml@refs/heads/main" })]);
  NodeAssert.equal(onMain.run, "500");
  for (const path of [
    ".github/workflows/ci.yml@refs/heads/feature",
    ".github/workflows/ci.yml@refs/pull/7/merge",
    ".github/workflows/ci.yml@refs/heads/main2",
  ])
    await NodeAssert.rejects(resolve([mainRun({ path })]), { reason: "no-canonical-producer" });
});

NodeTest.test("the marker is found past the first page of run artifacts", async (t) => {
  const filler = Array.from({ length: 100 }, (_, index) => ({
    name: `test-cases-test_server-a1-s${index}`,
    expired: false,
  }));
  const github = await githubStub(t, {
    runs: [mainRun()],
    ancestors: [baseCommit, commit],
    artifacts: { 500: [...filler, marker(commit)] },
  });
  const resolved = await resolveProducer({
    api: github.url,
    repository: canonicalRepository,
    token: "ghs_token",
    baseSha: baseCommit,
    timeoutMs: 500,
  });
  NodeAssert.equal(resolved.commit, commit);
  const pages = github.requests
    .filter((request) => request.url.includes("/artifacts"))
    .map((request) => new URL(request.url, "http://stub").searchParams.get("page"));
  NodeAssert.deepEqual(pages, ["1", "2"]);
});

NodeTest.test("the always-fresh list matches the pilot driver's list", () => {
  const source = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "server-result-cache.mjs"),
    "utf8",
  );
  const body = /const alwaysFresh = \[([\s\S]*?)\];/.exec(source)?.[1] ?? "";
  const transfer = /const transferTest = "([^"]+)"/.exec(source)?.[1];
  const listed = [...body.matchAll(/"([^"]+)"|\b(transferTest)\b/g)].map((match) =>
    match[2] ? transfer : match[1],
  );
  NodeAssert.deepEqual(alwaysFresh, listed);
});

NodeTest.test("no marker, no ancestor or a GitHub error means no producer", async (t) => {
  const resolve = (api, baseSha = baseCommit) =>
    resolveProducer({
      api,
      repository: canonicalRepository,
      token: "ghs_token",
      baseSha,
      timeoutMs: 500,
    });
  const empty = await githubStub(t, { runs: [mainRun()], ancestors: [commit], artifacts: {} });
  await NodeAssert.rejects(resolve(empty.url), { reason: "no-canonical-producer" });
  const unrelated = await githubStub(t, {
    runs: [mainRun()],
    ancestors: [baseCommit],
    artifacts: { 500: [marker(commit)] },
  });
  await NodeAssert.rejects(resolve(unrelated.url), { reason: "no-canonical-producer" });
  const foreignMarker = await githubStub(t, {
    runs: [mainRun()],
    ancestors: [commit],
    artifacts: { 500: [marker("e".repeat(40))] },
  });
  await NodeAssert.rejects(resolve(foreignMarker.url), { reason: "no-canonical-producer" });
  const broken = await serve(t, (_request, response) => send(response, 500, "nope"));
  await NodeAssert.rejects(resolve(broken.url), { reason: "github-server-error-500" });
  const limited = await serve(t, (_request, response) => send(response, 429, "slow down"));
  await NodeAssert.rejects(resolve(limited.url), { reason: "github-rate-limited" });
  const garbage = await serve(t, (_request, response) => send(response, 200, "<html>"));
  await NodeAssert.rejects(resolve(garbage.url), { reason: "github-malformed" });
});

NodeTest.test(
  "a shard reuses verified hits, reruns changed files and audits one hit fresh",
  async (t) => {
    const manifestFiles = everyFile();
    manifestFiles["src/d.test.ts"] = fileEntry({ inputDigest: "9".repeat(64) });
    delete manifestFiles["src/e.test.ts"];
    const setup = await planning(t, { manifestFiles });
    const plan = await planShard({
      files: planned,
      shard: "3/8",
      env: prEnvironment(setup.directory, setup.urls),
      inputs: stubInputs(),
      runtime,
      allowLoopbackHttp: true,
    });
    NodeAssert.equal(plan.mode, "r2", plan.reason ?? "");
    NodeAssert.ok(
      plan.audit && ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"].includes(plan.audit),
    );
    NodeAssert.deepEqual(
      plan.cachedFiles,
      ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"].filter((file) => file !== plan.audit),
    );
    NodeAssert.deepEqual(plan.freshFiles, ["src/d.test.ts", "src/e.test.ts", plan.audit].sort());
    NodeAssert.deepEqual(plan.producer, {
      repository: canonicalRepository,
      commit,
      run: "500",
      attempt: "1",
      manifestSha256: setup.built.sha256,
    });
    reconcileShard(planned, plan);
    NodeAssert.equal(setup.cache.requests.length, 1);
    NodeAssert.equal(setup.cache.requests[0].headers["x-jones-task-cache-read-token"], token);
  },
);

NodeTest.test(
  "input changes, ineligible files and always-fresh files never reuse a result",
  async (t) => {
    const setup = await planning(t, { manifestFiles: everyFile() });
    const plan = await planShard({
      files: planned,
      shard: "1/8",
      env: prEnvironment(setup.directory, setup.urls),
      inputs: stubInputs({
        "src/a.test.ts": { eligible: false, reason: "dynamic-import:x" },
        "src/b.test.ts": { eligible: true, inputDigest: "8".repeat(64), inputs: 1 },
      }),
      runtime,
      allowLoopbackHttp: true,
    });
    NodeAssert.equal(plan.mode, "r2");
    NodeAssert.ok(plan.freshFiles.includes("src/a.test.ts"));
    NodeAssert.ok(plan.freshFiles.includes("src/b.test.ts"));
    NodeAssert.ok(
      !plan.cachedFiles.includes("src/a.test.ts") && !plan.cachedFiles.includes("src/b.test.ts"),
    );
    const fresh = await planning(t, {
      manifestFiles: {
        "benchmarks/transferBudgetV2.integration.test.ts": fileEntry({
          inputDigest: digestOf("benchmarks/transferBudgetV2.integration.test.ts"),
        }),
      },
    });
    const forced = await planShard({
      files: ["benchmarks/transferBudgetV2.integration.test.ts"],
      shard: "1/8",
      env: prEnvironment(fresh.directory, fresh.urls),
      inputs: stubInputs(),
      runtime,
      allowLoopbackHttp: true,
    });
    NodeAssert.deepEqual(forced.cachedFiles, []);
    NodeAssert.deepEqual(forced.freshFiles, ["benchmarks/transferBudgetV2.integration.test.ts"]);
    NodeAssert.equal(forced.audit, null);
  },
);

NodeTest.test("a shard with no hit still runs everything fresh in r2 mode", async (t) => {
  const setup = await planning(t, { manifestFiles: {} });
  const plan = await planShard({
    files: planned,
    shard: "1/8",
    env: prEnvironment(setup.directory, setup.urls),
    inputs: stubInputs(),
    runtime,
    allowLoopbackHttp: true,
  });
  NodeAssert.equal(plan.mode, "r2");
  NodeAssert.equal(plan.reason, "no-hits");
  NodeAssert.equal(plan.detail, null, "a legacy manifest cannot distinguish the cause");
  NodeAssert.deepEqual(plan.freshFiles, planned);
  NodeAssert.deepEqual(plan.cachedFiles, []);
});

NodeTest.test("a shared digest explains zero hits without replacing file verification", () => {
  const sharedDigest = sha256("shared");
  const built = buildManifest({
    producer,
    runtime,
    shardCount: 8,
    sharedDigest,
    entries: new Map([[planned[0], fileEntry()]]),
  });
  const prepared = {
    producer: { ...producer, manifestSha256: built.sha256 },
    value: built.bytes.toString("base64"),
  };
  for (const [digest, detail] of [
    [sharedDigest, "all-files-changed"],
    [sha256("updated"), "shared-inputs-changed"],
  ]) {
    const plan = planPreparedShard({
      files: planned,
      shard: "1/8",
      env: {},
      inputs: { ...stubInputs(), shared: () => ({ digest }) },
      runtime,
      prepared,
    });
    NodeAssert.equal(plan.reason, "no-hits");
    NodeAssert.equal(plan.detail, detail);
    NodeAssert.deepEqual(plan.freshFiles, planned);
    NodeAssert.equal(plan.audit, null);
  }
  for (const invalid of [null, "bad", [sharedDigest]]) {
    const bytes = Buffer.from(
      JSON.stringify({ ...JSON.parse(built.bytes), sharedDigest: invalid }),
    );
    NodeAssert.throws(() => parseManifest(bytes, producer, runtime), {
      reason: "manifest-invalid",
      detail: "sharedDigest",
    });
  }
});

NodeTest.test(
  "preparation reports the failed stage without leaking network diagnostics",
  async (t) => {
    const setup = await planning(t, { manifestFiles: everyFile() });
    const env = prEnvironment(setup.directory, setup.urls);
    const prepare = (worker) =>
      prepareManifest({
        env,
        runtime,
        allowLoopbackHttp: true,
        sleep: async () => {},
        fetchImpl: (url, options) =>
          url.startsWith(setup.urls.worker) ? worker() : fetch(url, options),
      });
    const decode = await prepare(() => new Response(exact(setup.built.bytes).subarray(0, -1)));
    NodeAssert.deepEqual(decode, {
      stage: "decode",
      reason: "malformed-cbor",
      detail: "truncated",
    });
    const plan = planPreparedShard({ files: planned, env, prepared: decode });
    NodeAssert.equal(plan.stage, "decode");
    NodeAssert.equal(plan.detail, "truncated");
    const integrity = await prepare(() => new Response(exact(Buffer.from("wrong"))));
    NodeAssert.deepEqual(integrity, {
      stage: "integrity",
      reason: "sha256-mismatch",
      detail: "1 candidates",
    });
    let calls = 0;
    const network = await prepare(() => {
      calls++;
      throw new TypeError(token, { cause: { code: token } });
    });
    NodeAssert.equal(calls, 3);
    NodeAssert.equal(network.stage, "fetch");
    NodeAssert.equal(network.reason, "network-error");
    NodeAssert.ok(!JSON.stringify(network).includes(token));
  },
);

NodeTest.test(
  "integrity failures fall back to a full fresh shard with a structured reason",
  async (t) => {
    const reasons = [];
    const attempt = async (name, reason, options, overrides = {}, plannedRuntime = runtime) => {
      const setup = await planning(t, { manifestFiles: everyFile(), ...options });
      const plan = await planShard({
        files: planned,
        shard: "2/8",
        env: prEnvironment(setup.directory, setup.urls, overrides),
        inputs: stubInputs(),
        runtime: plannedRuntime,
        allowLoopbackHttp: true,
        timeoutMs: 400,
        retryDelayMs: 1,
      });
      NodeAssert.equal(plan.mode, "fallback", name);
      NodeAssert.equal(plan.reason, reason, name);
      NodeAssert.deepEqual(plan.freshFiles, planned, name);
      NodeAssert.deepEqual(plan.cachedFiles, [], name);
      NodeAssert.equal(plan.audit, null, name);
      reasons.push(reason);
    };
    // The marker names a digest the stored bytes do not have.
    await attempt("wrong marker digest", "sha256-mismatch", {
      markerDigest: sha256("something else"),
    });
    // The bytes are genuine for their digest but claim another producer run.
    const forged = makeManifest(everyFile(), { ...producer, run: "501" });
    await attempt("wrong producer run", "metadata-mismatch", { manifestBytes: forged.bytes });
    const otherCommit = makeManifest(everyFile(), { ...producer, commit: baseCommit });
    await attempt("wrong producer commit", "metadata-mismatch", {
      manifestBytes: otherCommit.bytes,
    });
    const otherAttempt = makeManifest(everyFile(), { ...producer, attempt: "2" });
    await attempt("wrong producer attempt", "metadata-mismatch", {
      manifestBytes: otherAttempt.bytes,
    });
    await attempt("missing marker", "no-canonical-producer", { artifacts: { 500: [] } });
    await attempt("producer not an ancestor", "no-canonical-producer", { ancestors: [baseCommit] });
    await attempt("runtime drift", "runtime-mismatch", {}, {}, { ...runtime, node: "v26.0.0" });
    await attempt("Worker rate limit", "rate-limited", {
      worker: (_r, response) => send(response, 429, "slow"),
    });
    await attempt("Worker 5xx", "server-error-502", {
      worker: (_r, response) => send(response, 502, "bad gateway"),
    });
    await attempt("Cloudflare 1027", "cloudflare-1027", {
      worker: (_r, response) => send(response, 403, "error code: 1027"),
    });
    await attempt("Worker timeout", "timeout", { worker: () => {} });
    await attempt("Worker redirect", "redirect", {
      worker: (_r, response) => send(response, 301, "", { Location: "https://elsewhere.invalid" }),
    });
    await attempt("malformed CBOR", "malformed-cbor", {
      worker: (_r, response) => send(response, 200, Buffer.from([0xa1, 0x61])),
    });
    await attempt("manifest not stored", "miss", {
      worker: (_r, response) => send(response, 404, "miss"),
    });
    NodeAssert.equal(reasons.length, 14);
  },
);

NodeTest.test("untrusted or unconfigured runs never contact the cache", async (t) => {
  const setup = await planning(t, { manifestFiles: everyFile() });
  const directory = setup.directory;
  const base = prEnvironment(directory, setup.urls);
  let count = 0;
  const event = (change) => {
    const path = NodePath.join(directory, `other-event-${count++}.json`);
    const value = JSON.parse(NodeFS.readFileSync(base.GITHUB_EVENT_PATH, "utf8"));
    change(value.pull_request);
    NodeFS.writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const cases = [
    ["disabled", { JONES_SERVER_R2_CACHE: "off" }],
    ["missing-endpoint", { JONES_TASK_CACHE_URL: "" }],
    ["invalid-endpoint", { JONES_TASK_CACHE_URL: "https://cache.example/p?x=1" }],
    ["missing-read-token", { T3_TASK_CACHE_READ_TOKEN: "" }],
    ["invalid-read-token", { T3_TASK_CACHE_READ_TOKEN: "bad token" }],
    ["missing-github-token", { GH_TOKEN: "" }],
    ["foreign-repository", { GITHUB_REPOSITORY: "Jones-Systems/Other" }],
    ["not-pull-request", { GITHUB_EVENT_NAME: "push" }],
    ["untrusted-actor", { GITHUB_ACTOR: "dependabot[bot]" }],
    [
      "untrusted-head",
      { GITHUB_EVENT_PATH: event((pull) => (pull.head.repo.full_name = "stranger/Jones-Code")) },
    ],
    [
      "untrusted-head",
      { GITHUB_EVENT_PATH: event((pull) => (pull.user.login = "dependabot[bot]")) },
    ],
    ["missing-base", { GITHUB_EVENT_PATH: event((pull) => (pull.base.sha = "main")) }],
    ["unreadable-event", { GITHUB_EVENT_PATH: NodePath.join(directory, "absent.json") }],
  ];
  for (const [reason, change] of cases) {
    const plan = await planShard({
      files: planned,
      shard: "1/8",
      env: { ...base, ...change },
      inputs: stubInputs(),
      runtime,
      allowLoopbackHttp: true,
    });
    NodeAssert.equal(plan.reason, reason);
    NodeAssert.deepEqual(plan.freshFiles, planned, reason);
  }
  // An https-only gate: the loopback allowance exists only as a programmatic test option.
  const plan = await planShard({
    files: planned,
    shard: "1/8",
    env: base,
    inputs: stubInputs(),
    runtime,
  });
  NodeAssert.equal(plan.reason, "invalid-endpoint");
  NodeAssert.equal(setup.cache.requests.length, 0);
  NodeAssert.equal(setup.github.requests.length, 0);
});

NodeTest.test("the audit rotates with run and shard but stays fixed across attempts", () => {
  const hits = planned.slice().reverse();
  const identity = { commit: "f".repeat(40), run: "900", attempt: "1", shard: "3/8" };
  NodeAssert.equal(chooseAudit([], identity), null);
  NodeAssert.equal(chooseAudit(hits, identity), chooseAudit([...hits].sort(), identity));
  NodeAssert.equal(chooseAudit(hits, identity), chooseAudit(hits, { ...identity }));
  const chosen = new Set();
  for (let shard = 1; shard <= 40; shard += 1)
    chosen.add(chooseAudit(hits, { ...identity, shard: `${shard}/8` }));
  NodeAssert.ok(chosen.size > 1);
  const attempts = new Set(
    [1, 2, 3, 4, 5, 6].map((attempt) =>
      chooseAudit(hits, { ...identity, attempt: String(attempt) }),
    ),
  );
  NodeAssert.equal(attempts.size, 1);
  const runs = new Set([1, 2, 3, 4, 5, 6].map((run) => chooseAudit(hits, { ...identity, run })));
  NodeAssert.ok(runs.size > 1);
  for (const file of chosen) NodeAssert.ok(hits.includes(file));
});

NodeTest.test("a rerun ignores even a valid manifest prepared on the first attempt", async (t) => {
  const setup = await planning(t, { manifestFiles: everyFile() });
  const env = prEnvironment(setup.directory, setup.urls);
  const prepared = await prepareManifest({ env, runtime, allowLoopbackHttp: true });
  const options = { files: planned, shard: "1/8", inputs: stubInputs(), runtime, prepared };
  NodeAssert.ok(planPreparedShard({ ...options, env }).cachedFiles.length > 0);
  const plan = planPreparedShard({ ...options, env: { ...env, GITHUB_RUN_ATTEMPT: "2" } });
  NodeAssert.equal(plan.reason, "rerun");
  NodeAssert.deepEqual(plan.freshFiles, planned);
  NodeAssert.deepEqual(plan.cachedFiles, []);
  NodeAssert.equal(plan.audit, null);
});

const outcome = { cases: 4, caseDigest: "2".repeat(64), passed: 3, skipped: 1, failed: 0 };

NodeTest.test("every planned file is accounted for exactly once and the audit runs fresh", () => {
  const manifest = { files: { "src/a.test.ts": fileEntry(), "src/b.test.ts": fileEntry() } };
  const plan = {
    mode: "r2",
    cachedFiles: ["src/a.test.ts"],
    freshFiles: ["src/b.test.ts", "src/c.test.ts"],
    audit: "src/b.test.ts",
    manifest,
  };
  reconcileShard(["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"], plan);
  const planned3 = ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"];
  NodeAssert.throws(
    () => reconcileShard(planned3, { ...plan, cachedFiles: ["src/a.test.ts", "src/b.test.ts"] }),
    /twice/,
  );
  NodeAssert.throws(
    () => reconcileShard(planned3, { ...plan, freshFiles: ["src/b.test.ts"] }),
    /exactly once/,
  );
  NodeAssert.throws(() => reconcileShard([...planned3, "src/d.test.ts"], plan), /exactly once/);
  NodeAssert.throws(
    () => reconcileShard(planned3, { ...plan, audit: "src/a.test.ts" }),
    /audit must run fresh/,
  );
  NodeAssert.throws(
    () =>
      reconcileShard(planned3, {
        ...plan,
        cachedFiles: ["src/zzz.test.ts"],
        freshFiles: planned3.slice(0, 2),
      }),
    /exactly once|manifest entry/,
  );
});

NodeTest.test("the fresh audit must reproduce the cached outcome exactly", () => {
  const manifest = { files: { "src/a.test.ts": fileEntry() } };
  const plan = {
    cachedFiles: [],
    freshFiles: ["src/a.test.ts", "src/b.test.ts"],
    audit: "src/a.test.ts",
    manifest,
  };
  const fresh = (change = {}) =>
    new Map([
      ["src/a.test.ts", { ...outcome, ...change }],
      ["src/b.test.ts", { ...outcome, caseDigest: "5".repeat(64) }],
    ]);
  NodeAssert.deepEqual(verifyAudit(plan, fresh()), {
    file: "src/a.test.ts",
    matched: true,
    differing: [],
  });
  for (const [field, value] of [
    ["caseDigest", "7".repeat(64)],
    ["passed", 2],
    ["skipped", 0],
    ["failed", 1],
  ])
    NodeAssert.deepEqual(verifyAudit(plan, fresh({ [field]: value })), {
      file: "src/a.test.ts",
      matched: false,
      differing: [field],
    });
  NodeAssert.equal(verifyAudit({ ...plan, audit: null }, fresh()), null);
  NodeAssert.throws(
    () => verifyAudit(plan, new Map([["src/a.test.ts", outcome]])),
    /does not match the fresh files/,
  );
  NodeAssert.throws(
    () => verifyAudit(plan, new Map([...fresh(), ["src/extra.test.ts", outcome]])),
    /does not match the fresh files/,
  );
});

NodeTest.test(
  "evidence records reused files as cached with their producer and the audit as fresh",
  () => {
    const manifest = { files: { "src/a.test.ts": fileEntry(), "src/b.test.ts": fileEntry() } };
    const mainProducer = { ...producer, manifestSha256: "d".repeat(64) };
    const plan = {
      mode: "r2",
      reason: null,
      detail: null,
      producer: mainProducer,
      manifestSha256: mainProducer.manifestSha256,
      cachedFiles: ["src/a.test.ts"],
      freshFiles: ["src/b.test.ts"],
      audit: "src/b.test.ts",
      manifest,
    };
    const consumer = { commit: "f".repeat(40), run: "900", attempt: "1" };
    const evidence = shardEvidence({
      plan,
      outcomes: new Map([["src/b.test.ts", outcome]]),
      audit: { file: "src/b.test.ts", matched: true, differing: [] },
      consumer,
      shard: "3/8",
      weightsDigest: "",
      elapsedMs: 12,
    });
    NodeAssert.equal(evidence.schema, "jones.server-result-cache/v1");
    NodeAssert.equal(evidence.weightsDigest, null);
    NodeAssert.equal(evidence.cacheHits, 1);
    NodeAssert.equal(evidence.files["src/a.test.ts"].execution, "cached");
    NodeAssert.deepEqual(evidence.files["src/a.test.ts"].producer, mainProducer);
    NodeAssert.equal(evidence.files["src/b.test.ts"].execution, "fresh");
    NodeAssert.deepEqual(evidence.files["src/b.test.ts"].producer, consumer);
    NodeAssert.equal(evidence.audit.matched, true);
    NodeAssert.deepEqual(evidence.r2, {
      mode: "r2",
      reason: null,
      detail: null,
      producer: mainProducer,
      manifestSha256: mainProducer.manifestSha256,
      cached: 1,
      fresh: 1,
    });
  },
);

NodeTest.test("Vitest never receives cache credentials or the include marker", () => {
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/runner",
    RUNNER_TEMP: "/tmp/runner",
    T3_CACHED_TEST_INCLUDE: "1",
    T3_TASK_CACHE_READ_TOKEN: token,
    T3_TASK_CACHE_WRITE: "x",
    JONES_TASK_CACHE_URL: "https://cache.example/projects/t3code",
    JONES_TASK_CACHE_MODE: "read",
    JONES_SERVER_R2_CACHE: "on",
    GH_TOKEN: "ghs",
    GITHUB_TOKEN: "ghs",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.invalid",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc",
    VP_REMOTE_CACHE: "on",
    VP_REMOTE_CACHE_URL: "https://cache.example",
    GITHUB_SHA: commit,
  };
  const child = childEnvironment(env);
  NodeAssert.deepEqual(child, {
    PATH: "/usr/bin",
    HOME: "/home/runner",
    RUNNER_TEMP: "/tmp/runner",
    GITHUB_SHA: commit,
  });
  NodeAssert.ok("T3_CACHED_TEST_INCLUDE" in env, "the caller's environment is not modified");
});

NodeTest.test(
  "main publishes one inline manifest and an immutable marker named by its SHA-256",
  async (t) => {
    const directory = scratch(t);
    NodeFS.mkdirSync(NodePath.join(directory, "temp"));
    writeReceipts(NodePath.join(directory, "receipts"), twoShards(directory));
    const stored = [];
    const oidc = [];
    const service = await serve(t, (request, response) => {
      if (request.url.startsWith("/oidc")) {
        oidc.push(request);
        return send(response, 200, JSON.stringify({ value: "aaaa.bbbb.cccc" }));
      }
      stored.push(request);
      send(response, 200, Buffer.concat([head(5, 1), ...text("blob_id"), Buffer.of(0xf6)]), {
        "Content-Type": "application/cbor",
      });
    });
    const env = runEnvironment(directory, {
      JONES_TASK_CACHE_URL: service.url + "/projects/t3code",
      ACTIONS_ID_TOKEN_REQUEST_URL: service.url + "/oidc?api-version=2.0",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
    });
    await publish(env, {
      root: directory,
      expectedShards: 2,
      inputs: { ...publisherInputs, shared: () => ({ digest: sha256("setup") }) },
      runtime,
      allowLoopbackHttp: true,
    });

    NodeAssert.equal(oidc.length, 1);
    NodeAssert.equal(oidc[0].headers.authorization, "Bearer request-token");
    NodeAssert.equal(
      new URL(oidc[0].url, "http://stub").searchParams.get("audience"),
      service.url + "/projects/t3code",
    );
    NodeAssert.equal(stored.length, 1);
    NodeAssert.equal(stored[0].url, "/projects/t3code/store");
    NodeAssert.equal(stored[0].headers.authorization, "Bearer aaaa.bbbb.cccc");
    NodeAssert.equal(stored[0].headers["user-agent"], workerUserAgent);
    const raw = stored[0].body.toString("latin1");
    const start = raw.indexOf("\r\n\r\n") + 4;
    const end = raw.lastIndexOf("\r\n--");
    const fields = decodeRequest(stored[0].body.subarray(start, end));
    NodeAssert.deepEqual(fields.key, manifestKey(producer));
    const manifest = JSON.parse(fields.value);
    NodeAssert.deepEqual(Object.keys(manifest.files), ["src/a.test.ts", "src/b.test.ts"]);
    NodeAssert.deepEqual(manifest.files["src/a.test.ts"], {
      inputDigest: digestOf("src/a.test.ts"),
      caseDigest: manifest.files["src/a.test.ts"].caseDigest,
      passed: 1,
      skipped: 1,
      failed: 0,
    });
    NodeAssert.deepEqual(manifest.producer, producer);
    NodeAssert.equal(manifest.sharedDigest, sha256("setup"));
    NodeAssert.equal(manifest.shardCount, 2);
    const output = Object.fromEntries(
      NodeFS.readFileSync(env.GITHUB_OUTPUT, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    NodeAssert.equal(output.published, "true");
    NodeAssert.equal(
      output.marker_name,
      markerName({ commit, attempt: "1", sha256: sha256(fields.value) }),
    );
    NodeAssert.deepEqual(parseMarkerName(output.marker_name).sha256, sha256(fields.value));
    NodeAssert.equal(
      JSON.parse(NodeFS.readFileSync(output.marker_path, "utf8")).manifestSha256,
      sha256(fields.value),
    );
  },
);

NodeTest.test(
  "a cache outage warns and publishes no marker; integrity problems fail",
  async (t) => {
    const directory = scratch(t);
    NodeFS.mkdirSync(NodePath.join(directory, "temp"));
    writeReceipts(NodePath.join(directory, "receipts"), twoShards(directory));
    const service = await serve(t, (request, response) =>
      request.url.startsWith("/oidc")
        ? send(response, 200, JSON.stringify({ value: "aaaa.bbbb.cccc" }))
        : send(response, 503, "Service unavailable (db)"),
    );
    const env = runEnvironment(directory, {
      JONES_TASK_CACHE_URL: service.url + "/projects/t3code",
      ACTIONS_ID_TOKEN_REQUEST_URL: service.url + "/oidc",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
    });
    await publish(env, {
      root: directory,
      expectedShards: 2,
      inputs: publisherInputs,
      runtime,
      allowLoopbackHttp: true,
      sleep: async () => {},
    });
    NodeAssert.equal(service.requests.filter(({ url }) => url.endsWith("/store")).length, 3);
    NodeAssert.equal(service.requests.filter(({ url }) => url.startsWith("/oidc")).length, 1);
    NodeAssert.match(
      NodeFS.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"),
      /store.*server-error-503/,
    );
    NodeAssert.match(NodeFS.readFileSync(env.GITHUB_OUTPUT, "utf8"), /^published=false$/m);
    NodeAssert.doesNotMatch(NodeFS.readFileSync(env.GITHUB_OUTPUT, "utf8"), /marker_name/);

    const without = runEnvironment(directory, {
      JONES_TASK_CACHE_URL: service.url + "/projects/t3code",
    });
    await publish(without, {
      root: directory,
      expectedShards: 2,
      inputs: publisherInputs,
      runtime,
      allowLoopbackHttp: true,
    });
    NodeAssert.match(NodeFS.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /oidc.*missing-oidc/);
    await publish(
      { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: "invalid " + token },
      {
        root: directory,
        expectedShards: 2,
        inputs: publisherInputs,
        runtime,
        allowLoopbackHttp: true,
      },
    );
    const summary = NodeFS.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
    NodeAssert.match(summary, /oidc.*malformed-oidc/);
    NodeAssert.ok(!summary.includes(token));
    NodeAssert.equal(service.requests.length, 4);

    for (const change of [
      { GITHUB_EVENT_NAME: "pull_request" },
      { GITHUB_REF: "refs/heads/feature" },
      { GITHUB_REPOSITORY: "Jones-Systems/Other" },
    ])
      await NodeAssert.rejects(
        publish(
          { ...env, ...change },
          { root: directory, inputs: publisherInputs, runtime, allowLoopbackHttp: true },
        ),
        /Only a canonical main push/,
      );
  },
);

NodeTest.test("a publication warning escapes workflow command data", async (t) => {
  const directory = scratch(t);
  writeReceipts(NodePath.join(directory, "receipts"), twoShards(directory));
  const env = runEnvironment(directory, {
    JONES_TASK_CACHE_URL: "https://cache.invalid/projects/t3code",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
  });
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  await publish(env, {
    root: directory,
    expectedShards: 2,
    inputs: publisherInputs,
    runtime,
    fetchImpl: async () => {
      throw new CacheFallback("denied-403", "blocked%0A\r\n::error::extra");
    },
  });
  NodeAssert.deepEqual(
    lines.filter((line) => line.startsWith("::warning")),
    [
      "::warning title=Server result cache::Manifest not published (denied-403). Stage oidc (blocked%250A%0D%0A::error::extra).",
    ],
  );
});

NodeTest.test("a manifest is built only from complete, fresh, matching main receipts", (t) => {
  const build = (directory, change = {}, environment = {}) =>
    buildRunManifest({
      directory: NodePath.join(directory, "receipts"),
      env: runEnvironment(directory, environment),
      serverRoot: server(directory),
      expectedShards: 2,
      inputsFor: () => publisherInputs,
      runtime,
      ...change,
    });
  const fresh = () => {
    const directory = scratch(t);
    return directory;
  };
  const good = fresh();
  writeReceipts(NodePath.join(good, "receipts"), twoShards(good));
  NodeAssert.throws(() => build(good, { expectedShards: 8 }), /does not belong/);
  NodeAssert.throws(() => build(good, { expectedShards: undefined }), /expected-shards/);
  const built = build(good, {
    inputsFor: (environmentDigest) => {
      NodeAssert.equal(environmentDigest, sha256("test environment"));
      return publisherInputs;
    },
  });
  NodeAssert.equal(built.entries, 2);
  NodeAssert.equal(built.files, 4);
  NodeAssert.deepEqual(
    [...built.excluded],
    [
      ["src/dynamic.test.ts", "dynamic-import"],
      ["benchmarks/transferBudgetV2.integration.test.ts", "always-fresh"],
    ],
  );

  const broken = [
    [
      "a shard is missing",
      (d) => {
        writeReceipts(NodePath.join(d, "receipts"), twoShards(d));
        NodeFS.rmSync(NodePath.join(d, "receipts/test-cases-test_server-a1-s1"), {
          recursive: true,
        });
      },
      /Expected 2/,
    ],
    [
      "a receipt names another run",
      (d) => writeReceipts(NodePath.join(d, "receipts"), twoShards(d), { 1: { run: "999" } }),
      /does not belong/,
    ],
    [
      "shard test environments disagree",
      (d) =>
        writeReceipts(NodePath.join(d, "receipts"), twoShards(d), {
          1: { serverEnvironmentDigest: sha256("different") },
        }),
      /does not belong/,
    ],
    [
      "a shard used parallel execution",
      (d) =>
        writeReceipts(NodePath.join(d, "receipts"), twoShards(d), {
          1: { command: "vp run --filter t3 test --shard 2/2 --reporter=default --parallel" },
        }),
      /does not belong/,
    ],
    [
      "a receipt names another commit",
      (d) =>
        writeReceipts(NodePath.join(d, "receipts"), twoShards(d), { 1: { commit: baseCommit } }),
      /does not belong/,
    ],
    [
      "a receipt is not from main",
      (d) =>
        writeReceipts(NodePath.join(d, "receipts"), twoShards(d), {
          0: { ref: "refs/heads/feature" },
        }),
      /does not belong/,
    ],
    [
      "a receipt is from a pull request",
      (d) =>
        writeReceipts(NodePath.join(d, "receipts"), twoShards(d), { 0: { event: "pull_request" } }),
      /does not belong/,
    ],
    [
      "a receipt is for another attempt",
      (d) => writeReceipts(NodePath.join(d, "receipts"), twoShards(d), { 0: { attempt: "2" } }),
      /does not belong/,
    ],
    [
      "a receipt did not pass",
      (d) =>
        writeReceipts(NodePath.join(d, "receipts"), twoShards(d), { 1: { outcome: "failure" } }),
      /does not belong/,
    ],
    [
      "a report was altered",
      (d) =>
        writeReceipts(NodePath.join(d, "receipts"), twoShards(d), {
          1: { reportSha256: sha256("other") },
        }),
      /does not belong/,
    ],
    [
      "a shard replayed cached results",
      (d) =>
        writeReceipts(NodePath.join(d, "receipts"), twoShards(d), {
          0: { command: "node scripts/jones/ci/server-hosted-run.mjs --shard 1/2 " },
        }),
      /does not belong/,
    ],
    [
      "a shard command has no shard",
      (d) =>
        writeReceipts(NodePath.join(d, "receipts"), twoShards(d), {
          0: { command: "vp run test" },
        }),
      /does not belong/,
    ],
    [
      "two receipts claim one shard",
      (d) =>
        writeReceipts(NodePath.join(d, "receipts"), twoShards(d), {
          1: { command: "vp run --filter t3 test --shard 1/2 --reporter=default" },
        }),
      /Duplicate/,
    ],
    [
      "a file ran in two shards",
      (d) => writeReceipts(NodePath.join(d, "receipts"), [twoShards(d)[0], twoShards(d)[0]]),
      /two shards/,
    ],
  ];
  for (const [name, setup, pattern] of broken) {
    const directory = fresh();
    setup(directory);
    NodeAssert.throws(() => build(directory), pattern, name);
  }
  // Reports from a runner with another checkout root still map onto the server directory.
  const moved = fresh();
  const relocated = twoShards(moved).map((files) =>
    files.map(([name, cases]) => [
      name.replace(server(moved), "/home/runner/work/Jones-Code/Jones-Code/apps/server"),
      cases,
    ]),
  );
  writeReceipts(NodePath.join(moved, "receipts"), relocated);
  NodeAssert.equal(build(moved).entries, 2);
});

const receiptNow = Date.parse("2026-12-17T10:00:00.000Z");
const buildAt = (directory) =>
  buildRunManifest({
    directory: NodePath.join(directory, "receipts"),
    env: runEnvironment(directory),
    serverRoot: server(directory),
    expectedShards: 2,
    inputsFor: () => publisherInputs,
    runtime,
    now: receiptNow,
  });

NodeTest.test("the publisher decodes v1 serial, v2 serial and v2 parallel main receipts", (t) => {
  const digests = new Map();
  for (const [name, mode, overrides] of [
    ["v1 serial", "serial", () => ({})],
    ["v2 serial", "serial", (shards) => v2Receipts(shards, "serial")],
    ["v2 parallel", "parallel", (shards) => v2Receipts(shards, "parallel")],
  ]) {
    const directory = scratch(t);
    writeReceipts(
      NodePath.join(directory, "receipts"),
      twoShards(directory),
      overrides(twoShards(directory)),
    );
    const built = buildAt(directory);
    NodeAssert.equal(built.executionMode, mode, name);
    NodeAssert.equal(built.entries, 2, name);
    digests.set(name, built.sha256);
  }
  // How files ran is evidence about the run, not part of what each file produced.
  NodeAssert.equal(new Set(digests.values()).size, 1);
});

NodeTest.test("parallel and v2 evidence is rejected unless the receipt itself proves it", (t) => {
  const parallel = (shards, extra) => v2Receipts(shards, "parallel", extra);
  const cases = [
    [
      "a v1 receipt cannot claim parallel files",
      (shards) =>
        parallel(shards).map((receipt) => ({ ...receipt, schema: "jones.ci-test-receipt/v1" })),
      /does not belong/,
    ],
    [
      "an unknown schema version",
      (shards) => parallel(shards, () => ({ schema: "jones.ci-test-receipt/v3" })),
      /does not belong/,
    ],
    [
      "a mode that disagrees with the command",
      (shards) => parallel(shards, () => ({ executionMode: "serial" })),
      /does not belong/,
    ],
    [
      "a serial command recorded as parallel",
      (shards) => v2Receipts(shards, "serial", () => ({ executionMode: "parallel" })),
      /does not belong/,
    ],
    [
      "a parallel shard that is not the plain hosted lane runner command",
      (shards) =>
        parallel(shards, (index) => ({
          command: `node scripts/jones/ci/server-hosted-run.mjs --shard ${index + 1}/2 --r2-manifest-path x`,
        })),
      /does not belong/,
    ],
    [
      "a missing freshProducedAt",
      (shards) => parallel(shards, () => ({ freshProducedAt: undefined })),
      /does not belong/,
    ],
    [
      "a freshProducedAt that is not an exact UTC timestamp",
      (shards) => parallel(shards, () => ({ freshProducedAt: "2026-12-17 09:30:00" })),
      /does not belong/,
    ],
    [
      "a freshProducedAt from the future",
      (shards) => parallel(shards, () => ({ freshProducedAt: "2026-12-17T11:00:00.000Z" })),
      /incomplete or from the future/,
    ],
    [
      "no file timings",
      (shards) => parallel(shards, () => ({ fileTimings: null })),
      /incomplete or from the future/,
    ],
    [
      "timings that do not cover every reported file",
      (shards) => parallel(shards, () => ({ fileTimings: { "apps/server/src/a.test.ts": 5 } })),
      /incomplete or from the future/,
    ],
    [
      "a negative file timing",
      (shards) => parallel(shards, () => ({ fileTimings: { "apps/server/src/a.test.ts": -1 } })),
      /does not belong/,
    ],
    [
      "one serial and one parallel shard",
      (shards) => [v2Receipts(shards, "serial")[0], parallel(shards)[1]],
      /does not belong/,
    ],
  ];
  for (const [name, overrides, pattern] of cases) {
    const directory = scratch(t);
    writeReceipts(
      NodePath.join(directory, "receipts"),
      twoShards(directory),
      overrides(twoShards(directory)),
    );
    NodeAssert.throws(() => buildAt(directory), pattern, name);
  }
});
