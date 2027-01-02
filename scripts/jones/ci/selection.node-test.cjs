const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");
const { readWorkspace } = require("../../../.github/scripts/ci-changes.cjs");
const { changedPaths, packageBatch, select } = require("./linux-changes.cjs");
const { selectPackages } = require("./run-packages.cjs");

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

function git(cwd, args, options) {
  return execFileSync("git", args, {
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
}

test("docs-only changes skip package work; all unknown/global/manifest changes select the full graph", () => {
  const docs = select(["docs/operations/development.md", "README.md"], packages);
  for (const job of [
    "typecheck",
    "build",
    "test_swap_cli",
    "test_web",
    "test_web_install_rehearsal",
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
  assert.equal(full.test_web, true);
  assert.equal(full.test_web_install_rehearsal, false);
  for (const file of [
    "unrecognized/file.ts",
    "package.json",
    "pnpm-lock.yaml",
    "vite.config.ts",
    "scripts/lib/cached-tests.ts",
    "scripts/lib/cli-test-files.ts",
    "packages/shared/src/testing/workerLimit.ts",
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

test("Nitro mobile runs in the package batch when its inputs change", () => {
  const nitro = "@t3tools/mobile-nitro";
  const ownChange = select(["apps/mobile-nitro/src/features/files/fileTree.test.ts"], packages);
  assert.equal(ownChange.test_mobile, false);
  for (const file of [
    "apps/mobile-nitro/src/features/files/fileTree.test.ts",
    "packages/contracts/src/baseSchemas.ts",
    "apps/mobile/src/i18n/translations/en.json",
    "apps/mobile/src/jones/updates/buildVersion.ts",
    "apps/mobile/src/jones/updates/jonesUpdates.ts",
  ]) {
    assert.ok(JSON.parse(select([file], packages).test_packages).includes(nitro), file);
  }
  for (const file of [
    "apps/mobile/src/app.tsx",
    "apps/mobile/src/jones/updates/actionJournal.ts",
    "apps/web/src/main.tsx",
    "docs/README.md",
  ]) {
    assert.ok(!JSON.parse(select([file], packages).test_packages).includes(nitro), file);
  }
  assert.ok(packageBatch(packages).includes(nitro));
  assert.ok(JSON.parse(select(null, packages).test_packages).includes(nitro));
});

// Each path below was a real miss found by linux-changes.diff.node-test.mjs:
// a suite imports it without a package.json dependency, so the upstream
// selector skipped that suite when only this path changed.
test("undeclared cross-workspace imports select their importing suites (DIFF-3 regressions)", () => {
  const full = select(null, packages);
  // Every workspace vite.config imports the first; the root Vite config,
  // which apps/server/vite.config.ts extends, imports the second.
  for (const file of ["scripts/jones/tsrs/task-cache.ts", "infra/task-cache/src/remoteCache.ts"])
    assert.deepEqual(select([file], packages), full, file);
  const cases = [
    // apps/server/integration/jones-e2e/installRehearsal/laptop.ts
    ["apps/desktop/src/jones/installPlan/coordinator.ts", ["test_server"]],
    // apps/server/src/ws.test.ts
    ["packages/client-runtime/src/state/shellReducer.ts", ["test_server"]],
    // apps/web/src/jones/installStatus/fleetRehearsalCommand.ts
    [
      "apps/server/src/jones/updates/installCloseoutCli.ts",
      ["test_web_install_rehearsal", "@t3tools/evals"],
    ],
    ["apps/server/integration/jones-e2e/installRehearsal/seams.ts", ["test_web_install_rehearsal"]],
    ["apps/server/src/device/deviceToolVersions.json", ["test_web"]],
    // apps/desktop/src/jones/updates/jonesNativeHelperSource.test.ts
    ["apps/server/src/environment/nativeStoreAuthorityPersistence.ts", ["test_desktop"]],
    // evals/workflow-authoring/grade.ts and evals/voice-cleanup/opencode.ts
    ["apps/server/src/workflows/Workflows.ts", ["@t3tools/evals"]],
    ["packages/provider-testing/src/TestProviderHost.ts", ["@t3tools/evals"]],
    // apps/mobile/app.config.test.ts
    ["apps/web/public/.well-known/assetlinks.json", ["test_mobile"]],
    // apps/server/src/jones/settlementRestore/SettlementRestore.integration.test.ts
    ["apps/mobile/src/jones/settlementRestore/action.ts", ["test_mobile", "test_server"]],
    ["apps/mobile/src/jones/settlementRestore/promisePorts.testkit.ts", ["test_server"]],
    // apps/server/src/jones/upstreamPointers.test.ts
    ["apps/web/src/lib/bootError.ts", ["test_web", "test_server"]],
    // apps/desktop/src/jones/updates/jonesPairedStateSource.test.ts
    ["scripts/jones/updates/paired-executor-fixture.mjs", ["test_desktop", "test_server"]],
    // apps/server/vite.config.ts
    ["scripts/jones/serverParallelism/seaAssets.ts", ["test_server"]],
    // apps/server/src/jones/importedHistory/ApplicationBirth.test.ts
    ["scripts/jones/performance/migration-restore-worker.mjs", ["test_server"]],
    // apps/web/scripts/warm-dep-cache.ts
    ["scripts/jones/worktree-setup/local-mac-admission.ts", ["test_web"]],
  ];
  for (const [file, suites] of cases) {
    const selected = select([file], packages);
    for (const suite of suites) {
      const hit = suite.startsWith("test_")
        ? selected[suite]
        : JSON.parse(selected.test_packages).includes(suite);
      assert.equal(hit, true, `${file}: ${suite}`);
    }
  }
  // The reads stay narrow: unrelated paths keep their upstream selection.
  const web = select(["apps/web/src/main.tsx"], packages);
  assert.equal(web.test_mobile, false);
  assert.equal(web.test_server, false);
  const boundary = select(["scripts/jones/boundary/inventory.json"], packages);
  assert.equal(boundary.test_server, false);
  assert.equal(boundary.test_desktop, false);
  assert.equal(boundary.test_web, false);
});

test("server-only changes run the web rehearsal without selecting the web shards", () => {
  for (const file of [
    "apps/server/src/server.ts",
    "apps/server/src/jones/updates/installCloseoutCli.ts",
    "apps/server/integration/jones-e2e/installRehearsal/seams.ts",
  ]) {
    const server = select([file], packages);
    assert.equal(server.test_server, true, file);
    assert.equal(server.test_web, false, file);
    assert.equal(server.test_web_install_rehearsal, true, file);

    const both = select([file, "apps/web/src/main.tsx"], packages);
    assert.equal(both.test_server, true, file);
    assert.equal(both.test_web, true, file);
    assert.equal(both.test_web_install_rehearsal, false, file);
  }
});

test("the split and package batch partition every previously enrolled workspace test", () => {
  const batch = packageBatch(packages);
  const split = [
    "t3",
    "@jones/server-swap-cli",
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
  assert.equal(select(["apps/server-swap-cli/core.test.cjs"], packages).test_swap_cli, true);
  assert.equal(select(["packages/shared/src/git.ts"], packages).test_swap_cli, true);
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
  assert.deepEqual(calls.at(-1), [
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

test("selection follows the tested merge, not what main changed since the PR branched", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jones-ci-tested-merge-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ["init", "-b", "main"]);
  const server = "apps/server/src/changed.ts";
  const web = "apps/web/src/changed.ts";
  const mobile = "apps/mobile/src/changed.ts";
  let commits = 0;
  // Checks out `from`, writes one version of each file and commits.
  const commit = (from, files) => {
    if (from) git(root, ["checkout", "--detach", from]);
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    git(root, ["add", "."]);
    git(root, ["commit", "-m", `Change ${++commits}`]);
    return git(root, ["rev-parse", "HEAD"]).trim();
  };
  const start = commit(null, { [server]: "old", [web]: "old", [mobile]: "old" });
  const serverOnMain = commit(start, { [server]: "new" });
  const webOnMain = commit(serverOnMain, { [web]: "new" });
  const webTakenBack = commit(webOnMain, { [web]: "old" });
  const classify = ({ base, onto, head, main = webTakenBack }) => {
    git(root, ["checkout", "--detach", onto]);
    git(root, ["merge", "--no-ff", "-m", "Merge the PR head", head]);
    const pr = { number: 12, base: { sha: base, ref: "main" }, head: { sha: head } };
    const result = changedPaths(
      "pull_request",
      { ...event, pull_request: pr },
      (command, args, options) => {
        if (command === "git") return git(root, args, options);
        if (args[1] === "repos/Jones-Systems/Jones-Code/pulls/12") return JSON.stringify(pr);
        assert.equal(args[1], `repos/Jones-Systems/Jones-Code/compare/${onto}...main`);
        if (main === null) throw new Error("API unavailable");
        const sha = git(root, ["merge-base", onto, main]).trim();
        return JSON.stringify({ merge_base_commit: { sha } });
      },
    );
    return { files: result.files, selected: select(result.files, packages) };
  };

  // The PR branched before main changed the server.
  const mobilePr = commit(start, { [mobile]: "new" });
  const behind = classify({ base: serverOnMain, onto: serverOnMain, head: mobilePr });
  assert.deepEqual(behind.files, [mobile]);
  assert.equal(behind.selected.test_mobile, true);
  assert.equal(behind.selected.test_server, false);

  // GitHub merged onto a newer main, which no longer has the web change this PR also makes.
  const webAndMobilePr = commit(start, { [web]: "new", [mobile]: "new" });
  const newer = classify({ base: webOnMain, onto: webTakenBack, head: webAndMobilePr });
  assert.deepEqual(newer.files, [mobile, web]);
  assert.equal(newer.selected.test_web, true);
  assert.equal(newer.selected.test_server, false);
  // Without proof that GitHub merged onto main, the event's own revisions still decide.
  const unproved = { base: webOnMain, onto: webTakenBack, head: webAndMobilePr, main: null };
  assert.deepEqual(classify(unproved).files, [mobile, server]);

  // A merge onto another branch leaves out what that branch would bring to main.
  const lowerPr = commit(start, { [web]: "lower" });
  const upperPr = commit(lowerPr, { [mobile]: "new" });
  const stale = classify({ base: serverOnMain, onto: lowerPr, head: upperPr });
  assert.deepEqual(stale.files, [mobile, server, web]);
  assert.equal(stale.selected.test_web, true);

  // Main already has the whole change, so the merge changes nothing.
  const serverPr = commit(start, { [server]: "new" });
  const landed = classify({ base: webOnMain, onto: webOnMain, head: serverPr });
  assert.equal(landed.files, null);
  assert.deepEqual(landed.selected, select(null, packages));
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
