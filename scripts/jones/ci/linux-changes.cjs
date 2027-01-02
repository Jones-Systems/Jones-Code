// Jones adapts upstream package selection to complete-stack qualification and
// the split CI jobs. Keep the imported selector unchanged for future syncs.
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { decide, readWorkspace } = require("../../../.github/scripts/ci-changes.cjs");

const SERVER_CACHE_DRIVER = "scripts/jones/ci/server-result-cache.mjs";
const CANONICAL_REPOSITORY = "Jones-Systems/Jones-Code";
const CANONICAL_REMOTE = "https://github.com/Jones-Systems/Jones-Code.git";

const SPLIT_PACKAGES = {
  test_swap_cli: "@jones/server-swap-cli",
  test_desktop: "@t3tools/desktop",
  test_mobile: "@t3tools/mobile",
  test_client_runtime: "@t3tools/client-runtime",
};
const OWN_TEST_JOB = new Set([
  "t3",
  "@t3tools/web",
  "@t3tools/monorepo",
  ...Object.values(SPLIT_PACKAGES),
]);

function packageBatch(packages) {
  return packages
    .filter((pkg) => pkg.hasTest && !OWN_TEST_JOB.has(pkg.name))
    .map((pkg) => pkg.name);
}

// These scripts control selection, execution and sharding across packages.
// Every workspace Vite config imports the typecheck task cache, and the root
// Vite config, which every vp task loads, imports the remote cache and laptop test guard.
// vite.package.config.ts also shares test discovery and worker limits across workspaces.
function requiresFullQualification(files) {
  return (
    files === null ||
    files.some(
      (file) =>
        file.startsWith("scripts/jones/ci/") ||
        file.startsWith("scripts/jones/server-shard-weights/") ||
        file === "scripts/lib/cached-tests.ts" ||
        file === "scripts/lib/cli-test-files.ts" ||
        file === "packages/shared/src/testing/workerLimit.ts" ||
        file === "scripts/jones/ci-test-progress-reporter.ts" ||
        file === "scripts/jones/laptop-test-guard.ts" ||
        file === "scripts/jones/tsrs/task-cache.ts" ||
        file === "infra/task-cache/jones/clientEndpoint.ts" ||
        file === "infra/task-cache/jones/identity.ts" ||
        file === "infra/task-cache/src/remoteCache.ts",
    )
  );
}

// Workspaces whose tests, fixtures or configs import another workspace's
// files without a package.json dependency. The reads join the dependency
// graph decide() walks, so a reader also follows the read workspace's own
// dependencies. linux-changes.diff.node-test.mjs derives them from imports.
const UNDECLARED_READS = {
  // Install rehearsal tests drive the desktop install coordinator, and server
  // tests import client-runtime state reducers and fixtures.
  t3: ["@t3tools/desktop", "@t3tools/client-runtime"],
  // The MCP tool-use, workflow-authoring and voice-cleanup graders import
  // server, client-runtime and provider-testing sources. The thread search
  // eval runs each client's own palette ordering.
  "@t3tools/evals": [
    "t3",
    "@t3tools/client-runtime",
    "@t3tools/provider-testing",
    "@t3tools/web",
    "@t3tools/mobile",
    "@t3tools/mobile-nitro",
  ],
};

// Narrower reads, where a whole-workspace dependency would select far more.
const UNDECLARED_PATH_READS = [
  // The mobile app config test checks the universal-link files web serves.
  [/^apps\/web\/public\/\.well-known\//, ["@t3tools/mobile"]],
  // The mobile welcome identity test checks branding against web's translation config.
  [/^apps\/web\/gt\.config\.json$/, ["@t3tools/mobile"]],
  // Nitro's Wrapped story loads the generated web bundle checked into apps/mobile.
  [
    /^apps\/mobile\/src\/features\/wrapped\/wrappedWebBundle\.generated\.json$/,
    ["@t3tools/mobile-nitro"],
  ],
  // Nitro's environment settings share the mobile build labels and update actions.
  [
    /^apps\/mobile\/src\/jones\/updates\/(buildVersion|jonesUpdates)\.ts$/,
    ["@t3tools/mobile-nitro"],
  ],
  // The web Vite config reads device tool versions for third-party notices.
  [/^apps\/server\/src\/device\/deviceToolVersions\.json$/, ["@t3tools/web"]],
  // Desktop native helper, retention and Electron archive tests load these
  // server sources and what they import.
  [
    /^apps\/server\/src\/(environment\/nativeStoreAuthority(Path|Persistence)|cloud\/serviceProtocol|jones\/updates\/(launcherOperation|migrationPlan|stagedSelection)|jones\/cloud\/(macBuild|signedMacMove|qualifiedRuntime|qualifiedStartup|runtimeBuildConsumers|runtimeStagingRetention|stageStorage)|jones\/persistence\/migrationHistory)\.ts$/,
    ["@t3tools/desktop"],
  ],
  // The server Vite config and server tests import these Jones scripts and fixtures.
  [
    /^scripts\/jones\/(direct-producers|e2e\/codex-failover|performance|serverParallelism|signing|updates)\//,
    ["t3"],
  ],
  // A server test runs the mobile settlement undo against the real server service.
  [/^apps\/mobile\/src\/jones\/settlementRestore\/(action|promisePorts\.testkit)\.ts$/, ["t3"]],
  // The server's upstream pointer test reads the page a failed web start shows.
  [/^apps\/web\/src\/lib\/bootError\.ts$/, ["t3"]],
  // Desktop update tests import the native update fixtures.
  [/^scripts\/jones\/updates\//, ["@t3tools/desktop"]],
  // The root Vite config, which the server and scripts test configs load, imports
  // the lint plugin's legacy mock allowlist.
  [/^oxlint-plugin-t3code\/legacy-mock-soup-allowlist\.json$/, ["t3", "@t3tools/scripts"]],
  // The web Vite config imports this build plugin.
  [/^scripts\/jones\/readable-function-names\.ts$/, ["@t3tools/web"]],
  // apps/web/scripts imports the local typecheck capacity helpers and the Mac
  // admission check they use.
  [/^scripts\/jones\/(tsrs\/|worktree-setup\/local-mac-admission\.ts$)/, ["@t3tools/web"]],
];

// The decide() arguments with the undeclared reads applied. decide() owns a
// path by the workspace directory containing it, so a stand-in path inside
// each reader carries a path read. Workspaces absent from `packages` are
// skipped, which keeps fixture workspaces usable.
function selectionInputs(files, packages) {
  const readers = packages.map((pkg) => ({
    ...pkg,
    deps: [...new Set([...pkg.deps, ...(UNDECLARED_READS[pkg.name] ?? [])])],
  }));
  if (files === null) return [null, readers, true];
  const standIns = new Set();
  for (const [pattern, names] of UNDECLARED_PATH_READS) {
    if (!files.some((file) => pattern.test(file))) continue;
    for (const pkg of packages) {
      if (names.includes(pkg.name)) standIns.add(`${pkg.dir}/(undeclared read)`);
    }
  }
  return [[...files, ...standIns], readers, requiresFullQualification(files)];
}

function select(files, packages) {
  const { affected, outputs } = decide(...selectionInputs(files, packages));
  const selected = new Set(affected);
  return {
    ...Object.fromEntries(
      ["typecheck", "build", "test_web", "test_server", "rust", "release_smoke"].map((key) => [
        key,
        outputs[key],
      ]),
    ),
    // The four web shards already cover the install rehearsal when selected.
    // Run just that browser test when only its server side is affected.
    test_web_install_rehearsal: outputs.test_server && !outputs.test_web,
    ...Object.fromEntries(
      Object.entries(SPLIT_PACKAGES).map(([job, name]) => [job, selected.has(name)]),
    ),
    // Standalone Node/Python/native tests do not belong to a workspace package.
    // Their job always runs; only its package step consumes this list.
    test_packages: JSON.stringify(packageBatch(packages).filter((name) => selected.has(name))),
  };
}

function missingCommits(run, revisions) {
  const types = run("git", ["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
    input: revisions.join("\n") + "\n",
  })
    .trimEnd()
    .split("\n");
  return revisions.filter((revision, index) => {
    if (types[index] === `${revision} missing`) return true;
    if (types[index] !== `${revision} commit`) throw new Error("Invalid exact PR commit");
    return false;
  });
}

function recoverCommits(run, revisions) {
  // The selection checkout can contain different merge parents than the event snapshots.
  run(
    "git",
    [
      "-c",
      "protocol.version=2",
      "-c",
      "credential.helper=",
      "-c",
      "core.askPass=/bin/false",
      "-c",
      "http.extraHeader=",
      "-c",
      "http.followRedirects=false",
      "-c",
      "http.lowSpeedLimit=1",
      "-c",
      "http.lowSpeedTime=15",
      "fetch",
      "--depth=1",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "--no-auto-maintenance",
      CANONICAL_REMOTE,
      ...revisions,
    ],
    { timeout: 30_000 },
  );
  if (missingCommits(run, revisions).length)
    throw new Error("Exact PR commits unavailable after fetch");
}

// CI tests GitHub's merge of the PR head into main, so that merge's own change decides
// what can break. Its first parent can be older or newer than the event's base, and a
// diff from the event's base counts everything main changed since the PR branched.
function testedMerge(run, repository, pr) {
  try {
    const [merge, base, head, ...others] = run("git", [
      "rev-list",
      "--parents",
      "--max-count=1",
      "HEAD",
    ])
      .trim()
      .split(" ");
    const sha = /^[0-9a-f]{40}$/;
    if (!sha.test(merge) || !sha.test(base) || head !== pr.head.sha || others.length) return null;
    if (base !== pr.base.sha) {
      // A merge left from an earlier PR base would hide that branch's changes to main.
      const comparison = JSON.parse(
        run("gh", ["api", `repos/${repository}/compare/${base}...${pr.base.ref}`]),
      );
      if (comparison.merge_base_commit?.sha !== base) return null;
    }
    return { base, merge };
  } catch {
    return null;
  }
}

function changedPaths(eventName, event, run, githubRepository, githubRunAttempt) {
  if (eventName !== "pull_request") return { files: null, reason: "Non-PR full qualification" };
  let pilotComparison;
  try {
    const pr = event.pull_request;
    const sha = /^[0-9a-f]{40}$/;
    if (!Number.isSafeInteger(pr?.number) || !sha.test(pr?.head?.sha) || !sha.test(pr?.base?.sha)) {
      throw new Error("Missing exact PR revisions");
    }
    const repository = event.repository?.full_name;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? ""))
      throw new Error("Missing repository identity");
    const identityMatches = (candidate) =>
      candidate?.full_name === CANONICAL_REPOSITORY && candidate.id === event.repository.id;
    const hasCanonicalBase = (metadata) =>
      githubRepository === CANONICAL_REPOSITORY &&
      repository === CANONICAL_REPOSITORY &&
      Number.isSafeInteger(event.repository.id) &&
      identityMatches(pr.base.repo) &&
      identityMatches(metadata.base.repo) &&
      metadata.base.repo.default_branch === pr.base.ref;

    const readMetadata = ({ allowMovedBase = false } = {}) => {
      const metadata = JSON.parse(run("gh", ["api", `repos/${repository}/pulls/${pr.number}`]));
      if (
        metadata.head?.sha !== pr.head.sha ||
        !sha.test(metadata.base?.sha) ||
        (!allowMovedBase && metadata.base.sha !== pr.base.sha) ||
        metadata.base?.ref !== pr.base.ref ||
        metadata.number !== pr.number
      ) {
        throw new Error("PR metadata changed or is incomplete");
      }
      // A native stack can have a main base on its bottom PR. Ordinary branch
      // stacks can have no native membership. Either form gets a complete run.
      if (
        metadata.stack != null ||
        !event.repository.default_branch ||
        pr.base.ref !== event.repository.default_branch
      ) {
        throw new Error("Stack or non-default PR base requires full qualification");
      }
      return metadata;
    };
    let metadata = readMetadata({ allowMovedBase: true });
    if (metadata.base.sha !== pr.base.sha) {
      if (
        /^[1-9][0-9]{0,3}$/.test(githubRunAttempt) &&
        githubRunAttempt !== "1" &&
        pr.base.ref === "main" &&
        pr.state === "open" &&
        metadata.state === "open" &&
        hasCanonicalBase(metadata) &&
        identityMatches(pr.head.repo) &&
        identityMatches(metadata.head.repo)
      ) {
        // GitHub reruns the original checkout. A moved base prevents narrowing
        // the job set, while the bound head and per-file checks allow cache use.
        return {
          files: null,
          serverCacheEligible: true,
          reason:
            "Same-head rerun after canonical main moved; full qualification with cache eligibility",
        };
      }
      throw new Error("PR metadata changed or is incomplete");
    }
    if (pr.head.repo?.full_name === repository) {
      pilotComparison = `repos/${repository}/compare/${pr.base.sha}...${pr.head.sha}`;
    }
    const tested = testedMerge(run, repository, pr);
    const [from, to] = tested ? [tested.base, tested.merge] : [pr.base.sha, pr.head.sha];
    const missing = missingCommits(run, [...new Set([from, to])]);
    if (missing.length) {
      const verifyRecoveryIdentity = (candidate) => {
        if (
          !hasCanonicalBase(candidate) ||
          !Number.isSafeInteger(pr.head.repo?.id) ||
          candidate.head.repo?.id !== pr.head.repo.id ||
          candidate.head.repo?.full_name !== pr.head.repo.full_name
        ) {
          throw new Error("Missing canonical PR identity for exact commit recovery");
        }
      };
      verifyRecoveryIdentity(metadata);
      recoverCommits(run, missing);
      metadata = readMetadata();
      verifyRecoveryIdentity(metadata);
    }
    const paths = run("git", ["diff", "--no-renames", "--name-only", "-z", from, to, "--"]);
    if (paths && !paths.endsWith("\0")) throw new Error("Incomplete changed-path output");
    const files = paths.split("\0").filter(Boolean);
    // A PR whose change is already on main leaves an empty merge; no paths is no evidence.
    if (files.length === 0) throw new Error("Empty changed-path evidence");
    if (
      files.some(
        (file) => /[\r\n]/.test(file) || file.startsWith("/") || file.split("/").includes(".."),
      )
    ) {
      throw new Error("Ambiguous changed path");
    }
    return {
      files,
      serverCachePilot: pilotComparison !== undefined && files.includes(SERVER_CACHE_DRIVER),
      serverCacheEligible:
        pilotComparison !== undefined && metadata.head?.repo?.full_name === repository,
      reason: `Exact ${tested ? "tested merge" : "PR"} diff ${from}..${to} (renames include both paths)`,
    };
  } catch (error) {
    return {
      files: null,
      serverCachePilot: pilotComparison !== undefined && pilotDriverChanged(run, pilotComparison),
      reason: `Full fallback: ${error.message}`,
    };
  }
}

function pilotDriverChanged(run, comparison) {
  // A positive match in this bounded response can enroll the advisory pilot.
  // It cannot select any required job out of a full fallback.
  try {
    const { files } = JSON.parse(run("gh", ["api", comparison]));
    return (
      Array.isArray(files) &&
      files.some(
        (file) =>
          file.filename === SERVER_CACHE_DRIVER &&
          ["added", "modified", "renamed"].includes(file.status),
      )
    );
  } catch (error) {
    console.error(`Could not compare the cache pilot driver: ${error.message}`);
    return false;
  }
}

// Git uses the fresh checkout config and public HTTPS, independent of the API token.
function runCommand(command, args, options) {
  return execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 15_000,
    killSignal: "SIGKILL",
    ...options,
    env:
      command === "git"
        ? {
            PATH: process.env.PATH,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_TERMINAL_PROMPT: "0",
            GIT_ASKPASS: "/bin/false",
            GIT_NO_REPLACE_OBJECTS: "1",
            GIT_ALLOW_PROTOCOL: "https",
          }
        : { ...process.env, GH_HOST: "github.com" },
  });
}

function main() {
  let change = { files: null, reason: "Missing event evidence; full qualification" };
  let event;
  try {
    event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    change = changedPaths(
      process.env.GITHUB_EVENT_NAME,
      event,
      runCommand,
      process.env.GITHUB_REPOSITORY,
      process.env.GITHUB_RUN_ATTEMPT,
    );
  } catch (error) {
    console.error(`Could not read event: ${error.message}`);
  }
  console.error(change.reason);
  const selected = select(change.files, readWorkspace());
  selected.server_cache_eligible = change.serverCacheEligible === true;
  selected.server_cache_pilot =
    change.serverCachePilot === true && fs.existsSync(SERVER_CACHE_DRIVER);
  // A canonical main push whose exact tree a same-repository pull request already qualified
  // replays that qualification; everything else, and every doubt, keeps the selection above.
  const { applyMainTreeReplay, evaluateMainTreeReplay } = require("./main-tree-replay.cjs");
  const replay = event
    ? evaluateMainTreeReplay({
        env: process.env,
        event,
        run: runCommand,
        requiresFullQualification,
      })
    : { replay: false, reason: "missing event evidence" };
  const outputs = applyMainTreeReplay(selected, replay);
  if (["push", "workflow_dispatch"].includes(process.env.GITHUB_EVENT_NAME)) {
    console.error(`Main tree replay: ${replay.reason}`);
    change.reason += `\n\nMain tree replay: ${replay.reason}`;
  }
  const lines =
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n") + "\n";
  fs.appendFileSync(process.env.GITHUB_OUTPUT, lines);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Linux CI selection\n\n${change.reason}\n\n\`\`\`text\n${lines}\`\`\`\n`,
    );
  }
}

module.exports = {
  SPLIT_PACKAGES,
  changedPaths,
  packageBatch,
  requiresFullQualification,
  select,
  selectionInputs,
};
if (require.main === module) main();
