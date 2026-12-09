const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");
const { readWorkspace } = require("../../../.github/scripts/ci-changes.cjs");
const { changedPaths, packageBatch, select } = require("./linux-changes.cjs");
const {
  CONCURRENCY,
  DEFAULT_WEIGHT,
  compileCacheEnv,
  linePrefixer,
  orderByWeight,
  readWeights,
  runPool,
  selectPackages,
} = require("./run-packages.cjs");

const packages = readWorkspace();
const event = {
  repository: { full_name: "Jones-Systems/Jones-Code", default_branch: "main" },
  pull_request: {
    number: 12,
    base: { sha: "a".repeat(40), ref: "main" },
    head: { sha: "b".repeat(40) },
  },
};

function commitTypes(options) {
  return options.input
    .trimEnd()
    .split("\n")
    .map((sha) => `${sha} commit\n`)
    .join("");
}

test("docs-only changes skip package work; all unknown/global/manifest changes select the full graph", () => {
  const docs = select(["docs/operations/development.md", "README.md"], packages);
  for (const job of [
    "typecheck",
    "build",
    "test_web",
    "test_server",
    "test_desktop",
    "test_mobile",
    "test_client_runtime",
    "rust",
    "release_smoke",
  ])
    assert.equal(docs[job], false, job);
  assert.equal(docs.test_packages, "[]");
  const full = select(null, packages);
  for (const file of [
    "unrecognized/file.ts",
    "package.json",
    "pnpm-lock.yaml",
    "vite.config.ts",
    "apps/web/package.json",
    "packages/shared/src/HostProcess.ts",
    "apps/mobile/deps/example.tgz",
    ".github/workflows/ci.yml",
    "scripts/jones/ci/linux-changes.cjs",
    "scripts/jones/server-shard-weights/select.ts",
    "scripts/jones/ci-test-progress-reporter.ts",
  ]) {
    assert.deepEqual(select([file], packages), full, file);
  }
});

test("package selection follows imported dependency and test-only edges", () => {
  const web = select(["apps/web/src/main.tsx"], packages);
  assert.equal(web.test_web, true);
  assert.equal(web.test_server, false);
  assert.equal(web.test_desktop, false);
  assert.equal(web.build, true);
  assert.ok(JSON.parse(web.test_packages).includes("@t3tools/scripts"));
  const shared = select(["packages/shared/src/example.ts"], packages);
  for (const job of [
    "test_web",
    "test_server",
    "test_desktop",
    "test_mobile",
    "test_client_runtime",
  ])
    assert.equal(shared[job], true, job);
  const rust = select(["native/resource-monitor/src/lib.rs"], packages);
  assert.equal(rust.rust, true);
  assert.ok(JSON.parse(rust.test_packages).includes("@t3tools/scripts"));
});

test("the split and package batch partition every previously enrolled workspace test", () => {
  const batch = packageBatch(packages);
  const split = [
    "t3",
    "@t3tools/web",
    "@t3tools/desktop",
    "@t3tools/mobile",
    "@t3tools/client-runtime",
  ];
  const all = packages
    .filter((pkg) => pkg.hasTest && pkg.name !== "@t3tools/monorepo")
    .map((pkg) => pkg.name);
  assert.equal(new Set([...batch, ...split]).size, all.length);
  assert.deepEqual([...batch, ...split].sort(), all.sort());
  assert.deepEqual(JSON.parse(select(null, packages).test_packages), batch);
});

test("exact PR diffs include both rename sides without line-oriented filename loss", () => {
  const calls = [];
  const result = changedPaths("pull_request", event, (command, args, options) => {
    calls.push([command, args]);
    if (command === "gh") return JSON.stringify(event.pull_request);
    if (args[0] === "cat-file") return commitTypes(options);
    return "apps/web/src/deleted.ts\0docs/moved file.md\0";
  });
  assert.deepEqual(result.files, ["apps/web/src/deleted.ts", "docs/moved file.md"]);
  assert.deepEqual(calls[2], [
    "git",
    [
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      event.pull_request.base.sha,
      event.pull_request.head.sha,
      "--",
    ],
  ]);
  assert.equal(select(result.files, packages).test_web, true);
});

test("push, manual, and missing-event runs always select full Linux qualification", () => {
  for (const name of ["push", "workflow_dispatch", undefined]) {
    assert.equal(
      changedPaths(name, event, () => {
        throw new Error("must not inspect a narrow diff");
      }).files,
      null,
    );
  }
});

test("stack membership, non-main bases, stale metadata and API failures cannot narrow qualification", () => {
  const cases = [
    { metadata: { ...event.pull_request, stack: { base: { ref: "main" } } } },
    {
      event: {
        ...event,
        pull_request: {
          ...event.pull_request,
          base: { ...event.pull_request.base, ref: "lower-layer" },
        },
      },
      metadata: { ...event.pull_request, base: { ...event.pull_request.base, ref: "lower-layer" } },
    },
    { metadata: { ...event.pull_request, head: { sha: "c".repeat(40) } } },
    { metadata: {} },
    { error: true },
  ];
  for (const scenario of cases) {
    const result = changedPaths("pull_request", scenario.event ?? event, (command) => {
      assert.equal(command, "gh");
      if (scenario.error) throw new Error("API unavailable");
      return JSON.stringify(scenario.metadata);
    });
    assert.equal(result.files, null);
  }
});

test("unavailable commits, malformed events and truncated or ambiguous diffs run full", () => {
  assert.equal(
    changedPaths("pull_request", {}, () => {
      throw new Error("unexpected execution");
    }).files,
    null,
  );
  for (const paths of [null, "apps/web/src/a.ts", "docs/line\nbreak.md\0", "../escape\0"]) {
    const result = changedPaths("pull_request", event, (command, args, options) => {
      if (command === "gh") return JSON.stringify(event.pull_request);
      if (args[0] === "cat-file") return commitTypes(options);
      if (paths === null) throw new Error("missing commit");
      return paths;
    });
    assert.equal(result.files, null);
  }
});

test("an exact GitHub comparison can opt the cache pilot in while the required matrix stays full", () => {
  const driver = "scripts/jones/ci/server-result-cache.mjs";
  const headRepo = event.repository;
  const pr = { ...event.pull_request, head: { ...event.pull_request.head, repo: headRepo } };
  const compare = `repos/${headRepo.full_name}/compare/${pr.base.sha}...${pr.head.sha}`;
  for (const [repo, paths, expected] of [
    [headRepo, [{ filename: driver, status: "modified" }], true],
    [headRepo, [{ filename: driver, status: "removed" }], false],
    [{ full_name: "contributor/fork" }, [{ filename: driver, status: "modified" }], false],
  ]) {
    const candidate = { ...pr, head: { ...pr.head, repo } };
    let compared = false;
    const result = changedPaths(
      "pull_request",
      { ...event, pull_request: candidate },
      (cmd, args) => {
        if (cmd === "git") throw new Error("base object missing from shallow checkout");
        if (args[1] === compare) {
          compared = true;
          return JSON.stringify({ files: paths });
        }
        return JSON.stringify(candidate);
      },
    );
    assert.equal(result.files, null);
    assert.equal(select(result.files, packages).test_server, true);
    assert.equal(result.serverCachePilot, expected);
    assert.equal(compared, repo === headRepo);
  }
});

test("cache reuse is limited to exact same-repository ordinary PR diffs", () => {
  const repo = event.repository;
  const pr = { ...event.pull_request, head: { ...event.pull_request.head, repo } };
  const evaluate = (candidate, metadata, paths) =>
    changedPaths("pull_request", { ...event, pull_request: candidate }, (cmd, args, options) => {
      if (cmd === "gh") return JSON.stringify(metadata);
      if (args[0] === "cat-file") return commitTypes(options);
      if (paths === null) throw new Error("no exact diff");
      return paths;
    }).serverCacheEligible;
  const paths = "apps/server/src/server.ts\0";
  assert.equal(evaluate(pr, pr, paths), true);
  const fork = { ...pr, head: { ...pr.head, repo: { full_name: "contributor/fork" } } };
  assert.equal(evaluate(fork, fork, paths), false);
  assert.notEqual(evaluate(pr, { ...pr, stack: {} }, paths), true);
  assert.notEqual(evaluate(pr, { ...pr, head: { ...pr.head, sha: "c".repeat(40) } }, paths), true);
  assert.notEqual(evaluate(pr, pr, null), true);
});

test("same-head reruns with a moved canonical main base retain cache eligibility and full selection", () => {
  const repo = { ...event.repository, id: 123 };
  const pr = {
    ...event.pull_request,
    state: "open",
    base: { ...event.pull_request.base, repo },
    head: { ...event.pull_request.head, repo },
  };
  const moved = { ...pr, base: { ...pr.base, sha: "c".repeat(40) } };
  const classify = (metadata, attempt, runRepository = repo.full_name) =>
    changedPaths(
      "pull_request",
      { repository: repo, pull_request: pr },
      (command) => {
        assert.equal(command, "gh");
        return JSON.stringify(metadata);
      },
      runRepository,
      attempt,
    );

  const rerun = classify(moved, "2");
  assert.equal(rerun.files, null);
  assert.equal(rerun.serverCacheEligible, true);
  assert.notEqual(rerun.serverCachePilot, true);
  assert.equal(select(rerun.files, packages).test_server, true);
  assert.equal(select(rerun.files, packages).test_web, true);
  for (const [metadata, attempt, runRepository] of [
    [moved, undefined],
    [moved, "1"],
    [moved, "2x"],
    [moved, "2", "other/repo"],
    [{ ...moved, state: "closed" }, "2"],
    [{ ...moved, stack: {} }, "2"],
    [{ ...moved, base: { ...moved.base, ref: "other" } }, "2"],
    [{ ...moved, base: { ...moved.base, repo: { ...repo, id: 456 } } }, "2"],
    [{ ...moved, head: { ...moved.head, repo: { ...repo, id: 456 } } }, "2"],
    [{ ...moved, head: { ...moved.head, sha: "d".repeat(40) } }, "2"],
  ]) {
    const unqualified = classify(metadata, attempt, runRepository);
    assert.equal(unqualified.files, null);
    assert.notEqual(unqualified.serverCacheEligible, true);
  }
});

test("a depth-two merge checkout recovers the missing event base and keeps the merge HEAD", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jones-ci-pr-objects-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const checkout = path.join(root, "checkout");
  fs.mkdirSync(source);
  fs.mkdirSync(checkout);
  const git = (cwd, args, options) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: [options?.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
      ...options,
    });
  const commit = (file) => {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), file);
    git(source, ["add", "--", file]);
    git(source, ["commit", "-m", file]);
    return git(source, ["rev-parse", "HEAD"]).trim();
  };
  git(source, ["init", "-b", "main"]);
  const base = commit("README.md");
  git(source, ["checkout", "-b", "feature"]);
  const head = commit("docs/example.md");
  git(source, ["checkout", "main"]);
  commit("apps/server/src/new-on-main.ts");
  git(source, ["merge", "--no-ff", "--no-edit", "feature"]);
  const merge = git(source, ["rev-parse", "HEAD"]).trim();
  const fixtureUrl = pathToFileURL(source).href;
  git(checkout, ["init"]);
  git(checkout, ["fetch", "--depth=2", fixtureUrl, merge]);
  git(checkout, ["checkout", "--detach", merge]);
  assert.throws(() => git(checkout, ["diff", "--name-only", base, head, "--"]), /bad object/);
  const repo = { ...event.repository, id: 123 };
  const pr = {
    number: 12,
    base: { sha: base, ref: "main", repo },
    head: { sha: head, repo },
  };
  const fixture = { repository: repo, pull_request: pr };
  const run = (command, args, options) => {
    if (command === "gh") return JSON.stringify(pr);
    const remoteIndex = args.indexOf("https://github.com/Jones-Systems/Jones-Code.git");
    if (remoteIndex === -1) return git(checkout, args, options);
    assert.deepEqual(args.slice(remoteIndex + 1), [base]);
    assert.ok(args.includes("--depth=1"));
    assert.ok(args.includes("--no-write-fetch-head"));
    assert.equal(options.timeout, 30_000);
    return git(checkout, args.with(remoteIndex, fixtureUrl), options);
  };
  const result = changedPaths("pull_request", fixture, run, repo.full_name);
  assert.deepEqual(result.files, ["docs/example.md"]);
  assert.equal(select(result.files, packages).test_server, false);
  assert.equal(result.serverCacheEligible, true);
  assert.equal(git(checkout, ["rev-parse", "HEAD"]).trim(), merge);
  assert.equal(git(checkout, ["status", "--porcelain"]), "");
});

test("missing PR object recovery fails closed on unbound identity, missing commits and racing metadata", () => {
  const repo = { ...event.repository, id: 123 };
  const pr = {
    ...event.pull_request,
    base: { ...event.pull_request.base, repo },
    head: { ...event.pull_request.head, repo: { full_name: "contributor/fork", id: 456 } },
  };
  for (const scenario of ["unbound", "wrong type", "unavailable", "race", "fork"]) {
    let fetched = false;
    let outcome;
    const result = changedPaths(
      "pull_request",
      { repository: repo, pull_request: pr },
      (cmd, args, options) => {
        if (cmd === "gh") {
          return JSON.stringify(scenario === "race" && fetched ? { ...pr, stack: {} } : pr);
        }
        if (args[0] === "cat-file") {
          if (scenario === "wrong type") return `${pr.base.sha} tag\n`;
          if (!fetched || scenario === "unavailable") {
            return options.input
              .trimEnd()
              .split("\n")
              .map((sha) => `${sha} missing\n`)
              .join("");
          }
          return commitTypes(options);
        }
        if (args.includes("fetch")) {
          outcome = args.slice(-2);
          fetched = true;
          return "";
        }
        return "apps/server/src/changed.ts\0";
      },
      scenario === "unbound" ? "other/repo" : repo.full_name,
    );
    assert.equal(fetched, !["unbound", "wrong type"].includes(scenario), scenario);
    if (fetched) assert.deepEqual(outcome, [pr.base.sha, pr.head.sha]);
    assert.deepEqual(result.files, scenario === "fork" ? ["apps/server/src/changed.ts"] : null);
    assert.notEqual(result.serverCacheEligible, true, scenario);
  }
});

test("package execution accepts known selected names, and missing/malformed outputs run the full batch", () => {
  const available = packageBatch(packages);
  assert.deepEqual(selectPackages("[]", available), []);
  assert.deepEqual(selectPackages(JSON.stringify([available[0]]), available), [available[0]]);
  for (const input of [undefined, "", "broken", "null", '["--unsafe"]', '["t3"]'])
    assert.deepEqual(selectPackages(input, available), available);
});

test("package tests start longest first from the checked-in weights", () => {
  const weights = readWeights();
  const batch = packageBatch(packages);
  const order = orderByWeight(batch, weights);
  assert.deepEqual([...order].sort(), [...batch].sort());
  assert.deepEqual(order.slice(0, 4), [
    "@t3tools/oxlint-plugin-t3code",
    "@t3tools/scripts",
    "@t3tools/shared",
    "t3code-relay",
  ]);
  for (const [index, name] of order.slice(1).entries())
    assert.ok((weights[order[index]] ?? DEFAULT_WEIGHT) >= (weights[name] ?? DEFAULT_WEIGHT));
  assert.deepEqual(orderByWeight(["b", "a", "new", "c"], { a: 5, b: 5, c: 40 }), [
    "c",
    "new",
    "a",
    "b",
  ]);
  assert.deepEqual(orderByWeight(["@t3tools/ssh"], weights), ["@t3tools/ssh"]);
  const invalid = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "weights-")), "w.json");
  fs.writeFileSync(invalid, JSON.stringify({ weights: { a: 0 } }));
  assert.throws(() => readWeights(invalid), /Invalid test weight for a/);
  fs.rmSync(path.dirname(invalid), { recursive: true });
});

test("the package pool runs at most four at once, in order, and settles every start", async () => {
  assert.equal(CONCURRENCY, 4);
  const names = Array.from({ length: 10 }, (_, index) => `p${index}`);
  const started = [];
  const pending = new Map();
  let running = 0;
  let peak = 0;
  const done = runPool(names, CONCURRENCY, (name) => {
    started.push(name);
    peak = Math.max(peak, ++running);
    return new Promise((resolve, reject) =>
      pending.set(name, (code) => {
        running--;
        if (name === "p3") reject(new Error("spawn failed"));
        else resolve({ code, signal: null });
      }),
    );
  });
  const settle = async (name, code = 0) => {
    await new Promise(setImmediate);
    pending.get(name)(code);
  };
  await new Promise(setImmediate);
  assert.deepEqual(started, ["p0", "p1", "p2", "p3"]);
  await settle("p2", 1);
  await new Promise(setImmediate);
  assert.deepEqual(started, ["p0", "p1", "p2", "p3", "p4"]);
  for (const name of ["p0", "p1", "p3", "p4", "p5", "p6", "p7", "p8", "p9"]) await settle(name);
  const results = await done;
  assert.equal(peak, 4);
  assert.deepEqual(started, names);
  assert.deepEqual(
    results.map((result) => result.name),
    ["p2", "p0", "p1", "p3", "p4", "p5", "p6", "p7", "p8", "p9"],
  );
  assert.equal(results.find((result) => result.name === "p2").code, 1);
  assert.match(results.find((result) => result.name === "p3").error.message, /spawn failed/);
  assert.deepEqual(await runPool([], CONCURRENCY, () => assert.fail("no start")), []);
});

test("the package pool stops starting tasks after a signal and waits for running ones", async () => {
  let stop = false;
  const started = [];
  const results = await runPool(
    ["a", "b", "c"],
    1,
    async (name) => {
      started.push(name);
      stop = true;
      return { code: 0, signal: null };
    },
    () => stop,
  );
  assert.deepEqual(started, ["a"]);
  assert.deepEqual(results, [{ name: "a", code: 0, signal: null }]);
});

test("package tests share a run-scoped compile cache unless the caller chose one", () => {
  let made = 0;
  const make = () => `/scratch/cache-${++made}`;
  const own = compileCacheEnv({ PATH: "/bin" }, make);
  assert.deepEqual(own, {
    env: { PATH: "/bin", NODE_COMPILE_CACHE: "/scratch/cache-1" },
    directory: "/scratch/cache-1",
  });
  for (const env of [
    { NODE_COMPILE_CACHE: "/caller/cache" },
    { NODE_COMPILE_CACHE: "" },
    { NODE_DISABLE_COMPILE_CACHE: "1" },
  ]) {
    const kept = compileCacheEnv(env, make);
    assert.equal(kept.env, env);
    assert.equal(kept.directory, null);
  }
  assert.equal(made, 1);
});

test("package output keeps its label except on GitHub workflow commands", () => {
  const lines = [];
  const out = linePrefixer("[pkg] ", (text) => lines.push(text));
  out.push("first\n::error file=a.ts::bad\n##[group]x\npar");
  out.push("tial\n");
  out.push("tail");
  out.end();
  out.end();
  assert.deepEqual(lines, [
    "[pkg] first\n",
    "::error file=a.ts::bad\n",
    "##[group]x\n",
    "[pkg] partial\n",
    "[pkg] tail\n",
  ]);
});

test("the package runner reports failures, forwards signals and removes its compile cache", async () => {
  const { spawn } = require("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "run-packages-"));
  const bin = path.join(root, "bin");
  const tmp = path.join(root, "tmp");
  const log = path.join(root, "log");
  fs.mkdirSync(bin);
  fs.mkdirSync(tmp);
  // A stand-in for `vp run --filter <name> test`: records its start and cache,
  // fails for contracts, and for ssh waits until it is signalled.
  fs.writeFileSync(
    path.join(bin, "vp"),
    `#!${process.execPath}
const fs = require("node:fs");
const name = process.argv[4];
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name, cache: process.env.NODE_COMPILE_CACHE }) + "\\n");
console.log("running " + name);
if (name === "@t3tools/contracts") process.exit(3);
if (name === "@t3tools/ssh") {
  process.on("SIGTERM", () => {
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name, signal: "SIGTERM" }) + "\\n");
    process.exit(143);
  });
  setInterval(() => {}, 1000);
}
`,
    { mode: 0o755 },
  );
  const run = (selected, onOutput) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(__dirname, "run-packages.cjs")], {
        env: {
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          TMPDIR: tmp,
          TEST_PACKAGES: JSON.stringify(selected),
        },
      });
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
        onOutput?.(output, child);
      });
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("close", (code, signal) => resolve({ code, signal, output }));
    });
  const entries = () =>
    fs
      .readFileSync(log, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
  try {
    const failed = await run(["@t3tools/provider-pi", "@t3tools/contracts", "@t3tools/marketing"]);
    assert.equal(failed.code, 1);
    assert.match(failed.output, /\[@t3tools\/contracts\] running @t3tools\/contracts/);
    assert.match(failed.output, /@t3tools\/contracts {2}exit 3/);
    assert.match(failed.output, /Failed package tests: @t3tools\/contracts\n/);
    assert.match(
      failed.output,
      /longest first:\n@t3tools\/contracts @t3tools\/provider-pi @t3tools\/marketing\n/,
    );
    const started = entries();
    assert.deepEqual(started.map((entry) => entry.name).sort(), [
      "@t3tools/contracts",
      "@t3tools/marketing",
      "@t3tools/provider-pi",
    ]);
    assert.equal(new Set(started.map((entry) => entry.cache)).size, 1);
    assert.equal(path.dirname(started[0].cache), tmp);
    assert.deepEqual(fs.readdirSync(tmp), []);

    fs.rmSync(log);
    const stopped = await run(["@t3tools/ssh"], (output, child) => {
      if (output.includes("running @t3tools/ssh")) child.kill("SIGTERM");
    });
    assert.equal(stopped.signal, "SIGTERM");
    assert.deepEqual(entries().at(-1), { name: "@t3tools/ssh", signal: "SIGTERM" });
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
