const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");
const { readWorkspace } = require("../../../.github/scripts/ci-changes.cjs");
const { requiresFullQualification, select } = require("./linux-changes.cjs");
const {
  CANONICAL_REPOSITORY,
  REPLAYED_GATES,
  SCOPE_GATES,
  applyMainTreeReplay,
  buildTestedTreeMarker,
  evaluateMainTreeReplay,
  markerName,
  parseMarkerName,
} = require("./main-tree-replay.cjs");

const REPOSITORY = CANONICAL_REPOSITORY;
const REPOSITORY_ID = 4242;
const WORKFLOW = ".github/workflows/ci.yml";
const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const hex = (digit) => digit.repeat(40);
const MERGE = hex("a");
const BASE = hex("b");
const HEAD = hex("c");
const TREE = hex("d");
const BLOB = hex("e");
const OTHER = hex("f");

/**
 * A fake git and Actions API for one main push. `change` edits the world before it is served;
 * every request is recorded so a test can prove a refusal stopped before asking for more.
 */
function world(change = (w) => w) {
  const w = {
    commit: `tree ${TREE}\nparent ${BASE}\nparent ${HEAD}\nauthor a <a> 1 +0000\n\nMerge pull request #7\n`,
    head: MERGE,
    blobs: { [MERGE]: BLOB, [BASE]: BLOB },
    diff: "apps/server/src/a.ts\0docs/b.md\0",
    pulls: [
      {
        number: 7,
        state: "closed",
        merged_at: "2026-12-17T11:00:00Z",
        merge_commit_sha: MERGE,
        base: { ref: "main", repo: { full_name: REPOSITORY, id: REPOSITORY_ID } },
        head: { sha: HEAD, repo: { full_name: REPOSITORY, id: REPOSITORY_ID, fork: false } },
      },
    ],
    oracleRuns: [
      {
        id: 700,
        run_attempt: 2,
        event: "schedule",
        head_sha: BASE,
        head_branch: "main",
        path: ".github/workflows/jones-nightly-oracle.yml",
        status: "completed",
        conclusion: "success",
        updated_at: "2026-12-17T06:40:00Z",
        repository: { full_name: REPOSITORY, id: REPOSITORY_ID },
        head_repository: { full_name: REPOSITORY, id: REPOSITORY_ID },
      },
    ],
    oracleJobs: Array.from({ length: 8 }, (_, index) => ({
      name: `Serial server oracle ${index + 1}`,
      run_id: 700,
      run_attempt: 2,
      head_sha: BASE,
      status: "completed",
      conclusion: "success",
    })),
    prRuns: [
      {
        id: 900,
        event: "pull_request",
        head_sha: HEAD,
        path: WORKFLOW,
        updated_at: "2026-12-17T10:30:00Z",
        repository: { full_name: REPOSITORY, id: REPOSITORY_ID },
        head_repository: { full_name: REPOSITORY, id: REPOSITORY_ID },
      },
    ],
    artifacts: {
      900: [
        {
          name: markerName({ tree: TREE, base: BASE, scope: "full", attempt: 1 }),
          expired: false,
          created_at: "2026-12-17T10:40:00Z",
          workflow_run: { id: 900, head_sha: HEAD },
        },
      ],
    },
    jobs: {
      "900/1": [{ name: "Check", status: "completed", conclusion: "success", head_sha: HEAD }],
    },
    baseRuns: [
      {
        id: 800,
        run_attempt: 1,
        event: "push",
        head_sha: BASE,
        head_branch: "main",
        path: WORKFLOW,
        updated_at: "2026-12-17T09:00:00Z",
        repository: { full_name: REPOSITORY, id: REPOSITORY_ID },
      },
    ],
    baseJobs: {
      "800/1": [{ name: "Check", status: "completed", conclusion: "success", head_sha: BASE }],
    },
  };
  change(w);
  return w;
}

function runner(w) {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args].join(" "));
    if (command === "git") {
      const [verb, ...rest] = args;
      if (verb === "rev-parse" && rest[0] === "HEAD") return `${w.head}\n`;
      if (verb === "rev-parse") {
        const [revision, path] = rest[0].split(":");
        assert.equal(path, WORKFLOW);
        if (!(revision in w.blobs)) throw new Error("unknown revision");
        return `${w.blobs[revision]}\n`;
      }
      if (verb === "cat-file") {
        assert.equal(rest[0], "commit");
        if (rest[1] !== MERGE) throw new Error("unknown commit");
        return w.commit;
      }
      if (verb === "diff") return w.diff;
      throw new Error(`unexpected git ${args.join(" ")}`);
    }
    assert.equal(command, "gh");
    assert.equal(args[0], "api");
    const path = args[1];
    if (path === `repos/${REPOSITORY}/commits/${MERGE}/pulls?per_page=100`)
      return JSON.stringify(w.pulls);
    if (
      path ===
      `repos/${REPOSITORY}/actions/workflows/jones-nightly-oracle.yml/runs?branch=main&status=success&per_page=5`
    )
      return JSON.stringify({ workflow_runs: w.oracleRuns });
    if (path === `repos/${REPOSITORY}/actions/runs/700/attempts/2/jobs?per_page=100`)
      return JSON.stringify({ jobs: w.oracleJobs });
    if (path.includes("/actions/workflows/ci.yml/runs?event=pull_request&"))
      return JSON.stringify({ workflow_runs: w.prRuns });
    if (path.includes("/actions/workflows/ci.yml/runs?event=push&branch=main&"))
      return JSON.stringify({ workflow_runs: w.baseRuns });
    let match = /\/actions\/runs\/(\d+)\/artifacts\?/.exec(path);
    if (match) return JSON.stringify({ artifacts: w.artifacts[match[1]] ?? [] });
    match = /\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?/.exec(path);
    if (match) {
      const key = `${match[1]}/${match[2]}`;
      const jobs = w.baseJobs[key] ?? w.jobs[key];
      if (!jobs) throw new Error(`no such attempt ${key}`);
      return JSON.stringify({ jobs });
    }
    throw new Error(`unexpected gh api ${path}`);
  };
  return { run, calls };
}

function push(overrides = {}) {
  return {
    env: {
      GITHUB_EVENT_NAME: "push",
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: MERGE,
      ...overrides.env,
    },
    event: {
      ref: "refs/heads/main",
      after: MERGE,
      repository: {
        full_name: REPOSITORY,
        id: REPOSITORY_ID,
        default_branch: "main",
      },
      ...overrides.event,
    },
  };
}

function decide(change, trigger = push()) {
  const w = world(change);
  const { run, calls } = runner(w);
  const result = evaluateMainTreeReplay({ ...trigger, run, now: NOW, requiresFullQualification });
  return { result, calls, w };
}

function refused(change, pattern, trigger) {
  const { result, calls } = decide(change, trigger);
  assert.equal(result.replay, false, JSON.stringify(result));
  assert.match(result.reason, pattern);
  return { result, calls };
}

test("an exact tree a same-repository pull request fully qualified is replayed", () => {
  const { result, calls } = decide();
  assert.deepEqual(result, {
    replay: true,
    dryRun: false,
    reason: `Replay of pull request #7 run 900 attempt 1 (full scope), tree ${TREE}`,
    pullRequest: 7,
    run: 900,
    attempt: 1,
    scope: "full",
    tree: TREE,
  });
  // A full run needs no qualified base, so main's own history is never queried.
  assert.equal(
    calls.some((call) => call.includes("event=push")),
    false,
  );
});

test("a complete oracle on main qualifies through exactly 48 hours after success", () => {
  for (const event of ["schedule", "workflow_dispatch"]) {
    const { result } = decide((w) => {
      Object.assign(w.oracleRuns[0], { event, updated_at: "2026-12-15T12:00:00Z" });
      w.oracleRuns.unshift({ ...w.oracleRuns[0], id: 701, conclusion: "failure" });
    });
    assert.equal(result.replay, true, event);
  }
  const stale = (w) => (w.oracleRuns[0].updated_at = "2026-12-15T11:59:59Z");
  const { result, calls } = refused(stale, /oracle.*48 hours/);
  assert.ok(!calls.some((call) => call.includes("runs/700/")));
  const selected = select(null, readWorkspace());
  assert.deepEqual(applyMainTreeReplay(selected, result), {
    ...selected,
    main_tree_replay: "false",
  });
  refused(stale, /oracle.*48 hours/, push({ env: { GITHUB_EVENT_NAME: "workflow_dispatch" } }));
});

test("missing or untrusted oracle evidence keeps full qualification", () => {
  for (const override of [
    { updated_at: "2026-12-17T12:00:01Z" },
    { updated_at: "invalid" },
    { updated_at: undefined },
    { event: "push" },
    { head_branch: "other" },
    { path: WORKFLOW },
    { head_sha: "invalid" },
    { repository: { full_name: REPOSITORY, id: 1 } },
    { head_repository: { full_name: "fork/repo", id: REPOSITORY_ID } },
    { run_attempt: 0 },
    { id: null },
    { conclusion: "failure" },
    { status: "in_progress" },
  ]) {
    refused((w) => Object.assign(w.oracleRuns[0], override), /oracle.*48 hours/);
  }
  refused((w) => (w.oracleRuns = []), /oracle.*48 hours/);
  refused((w) => w.oracleJobs.pop(), /oracle.*48 hours/);
  for (const override of [
    { head_sha: OTHER },
    { run_id: 701 },
    { run_attempt: 1 },
    { name: "Serial server oracle 2" },
    { status: "queued" },
    { conclusion: "skipped" },
  ]) {
    refused((w) => Object.assign(w.oracleJobs[0], override), /oracle.*48 hours/);
  }
});

test("an API outage or malformed oracle response refuses replay without failing the classifier", () => {
  for (const path of ["jones-nightly-oracle.yml", "/runs/700/"]) {
    for (const reply of [undefined, "not JSON", "null", "{}"]) {
      const { run } = runner(world());
      const result = evaluateMainTreeReplay({
        ...push(),
        now: NOW,
        requiresFullQualification,
        run: (command, args) => {
          if (command !== "gh" || !args[1].includes(path)) return run(command, args);
          if (reply === undefined) throw new Error("HTTP 503");
          return reply;
        },
      });
      assert.equal(result.replay, false);
      assert.match(result.reason, /nightly oracle/);
    }
  }
});

test("a narrowed pull request run replays only on a base that already passed Check on main", () => {
  const narrow = (w) => {
    w.artifacts[900][0].name = markerName({ tree: TREE, base: BASE, scope: "part", attempt: 1 });
  };
  const { result, calls } = decide(narrow);
  assert.equal(result.replay, true);
  assert.equal(result.scope, "part");
  assert.ok(calls.some((call) => call.includes(`head_sha=${BASE}`)));

  const noBase = [
    ["no run of the base", (w) => (w.baseRuns = [])],
    ["a failed Check on the base", (w) => (w.baseJobs["800/1"][0].conclusion = "failure")],
    ["a cancelled Check on the base", (w) => (w.baseJobs["800/1"][0].conclusion = "cancelled")],
    ["a skipped Check on the base", (w) => (w.baseJobs["800/1"][0].conclusion = "skipped")],
    ["an unfinished Check on the base", (w) => (w.baseJobs["800/1"][0].status = "in_progress")],
    ["a Check from another commit", (w) => (w.baseJobs["800/1"][0].head_sha = OTHER)],
    ["two Check jobs", (w) => w.baseJobs["800/1"].push({ ...w.baseJobs["800/1"][0] })],
    ["a run of another commit", (w) => (w.baseRuns[0].head_sha = OTHER)],
    ["a run from a branch", (w) => (w.baseRuns[0].head_branch = "feature")],
    ["a run of another workflow", (w) => (w.baseRuns[0].path = ".github/workflows/other.yml")],
    ["a run of another repository", (w) => (w.baseRuns[0].repository.id = 1)],
    ["a run of another event", (w) => (w.baseRuns[0].event = "workflow_dispatch")],
    ["a run with no attempt", (w) => delete w.baseRuns[0].run_attempt],
  ];
  for (const [name, mutate] of noBase) {
    const { result } = decide((w) => {
      narrow(w);
      mutate(w);
    });
    assert.equal(result.replay, false, name);
    assert.match(result.reason, /base commit is not qualified/, name);
  }
});

test("only a push to main of the canonical repository can replay", () => {
  const nonPush = [
    ["pull request", { env: { GITHUB_EVENT_NAME: "pull_request" } }],
    ["schedule", { env: { GITHUB_EVENT_NAME: "schedule" } }],
    ["merge group", { env: { GITHUB_EVENT_NAME: "merge_group" } }],
  ];
  for (const [name, trigger] of nonPush) {
    const { result, calls } = decide((w) => w, push(trigger));
    assert.deepEqual(result, { replay: false, reason: "not a push to main" }, name);
    assert.deepEqual(calls, [], `${name} asks nothing`);
  }
  const refusals = [
    ["another ref", { env: { GITHUB_REF: "refs/heads/feature" } }, /not the default branch/],
    ["a tag", { env: { GITHUB_REF: "refs/tags/v1" } }, /not the default branch/],
    ["another repository", { env: { GITHUB_REPOSITORY: "evil/Jones-Code" } }, /canonical/],
    [
      "another event repository",
      { event: { repository: { full_name: "evil/Jones-Code", id: 1, default_branch: "main" } } },
      /canonical/,
    ],
    [
      "no repository id",
      { event: { repository: { full_name: REPOSITORY, default_branch: "main" } } },
      /repository identity/,
    ],
    [
      "a default branch that is not main",
      {
        event: {
          repository: { full_name: REPOSITORY, id: REPOSITORY_ID, default_branch: "trunk" },
        },
      },
      /not the default branch/,
    ],
    [
      "an event ref that is not main",
      { event: { ref: "refs/heads/feature" } },
      /not a push to main/,
    ],
    ["an event that is not this commit", { event: { after: OTHER } }, /not a push to main/],
    ["no sha", { env: { GITHUB_SHA: "" } }, /missing event commit/],
    ["a short sha", { env: { GITHUB_SHA: "abc123" } }, /missing event commit/],
    ["an uppercase sha", { env: { GITHUB_SHA: MERGE.toUpperCase() } }, /missing event commit/],
  ];
  for (const [name, change, pattern] of refusals) {
    const { result } = decide((w) => w, push(change));
    assert.equal(result.replay, false, name);
    assert.match(result.reason, pattern, name);
  }
  assert.deepEqual(
    evaluateMainTreeReplay({
      env: { GITHUB_EVENT_NAME: "push", GITHUB_SHA: MERGE },
      event: undefined,
      run: () => assert.fail("no request without an event"),
      now: NOW,
      requiresFullQualification,
    }),
    { replay: false, reason: "not the canonical repository" },
  );
});

test("the kill switch stops replay before any request, and unset leaves it on", () => {
  const off = decide((w) => w, push({ env: { JONES_MAIN_TREE_REPLAY: "off" } }));
  assert.deepEqual(off.result, { replay: false, reason: "disabled by JONES_MAIN_TREE_REPLAY=off" });
  assert.deepEqual(off.calls, []);
  for (const value of [undefined, "", "on", "OFF", "false", "0"]) {
    const { result } = decide((w) => w, push({ env: { JONES_MAIN_TREE_REPLAY: value } }));
    assert.equal(result.replay, true, String(value));
  }
});

test("a manual dispatch reports what a push would do and never selects anything out", () => {
  const dispatch = {
    env: { GITHUB_EVENT_NAME: "workflow_dispatch" },
    event: { ref: undefined, after: undefined },
  };
  const { result } = decide((w) => w, push(dispatch));
  assert.equal(result.replay, false);
  assert.equal(result.wouldReplay, true);
  assert.match(result.reason, /^Dry run, nothing selected out\. Replay of pull request #7 /);
  // A dispatch that would not replay says why and does not claim it would.
  const { result: no } = decide(
    (w) => (w.pulls = []),
    push({ env: { GITHUB_EVENT_NAME: "workflow_dispatch" } }),
  );
  assert.equal(no.replay, false);
  assert.equal(no.wouldReplay, undefined);
  assert.match(no.reason, /0 merged pull requests/);
  // A dispatch from another branch is not a dry run of main.
  const { result: branch } = decide(
    (w) => w,
    push({ env: { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/feature" } }),
  );
  assert.equal(branch.replay, false);
  assert.match(branch.reason, /not the default branch/);
  // The dispatch switch is the same kill switch.
  const { result: off, calls } = decide(
    (w) => w,
    push({ env: { GITHUB_EVENT_NAME: "workflow_dispatch", JONES_MAIN_TREE_REPLAY: "off" } }),
  );
  assert.match(off.reason, /disabled/);
  assert.deepEqual(calls, []);
});

test("the main commit must be exactly a merge of the pull request head onto its base", () => {
  refused((w) => (w.head = OTHER), /checkout is not the event commit/);
  refused(
    (w) => (w.commit = `tree ${TREE}\nparent ${BASE}\n\nsquash\n`),
    /not a pull request merge commit/,
  );
  refused((w) => (w.commit = `tree ${TREE}\n\nroot\n`), /not a pull request merge commit/);
  refused(
    (w) =>
      (w.commit = `tree ${TREE}\nparent ${BASE}\nparent ${HEAD}\nparent ${OTHER}\n\noctopus\n`),
    /not a pull request merge commit/,
  );
  refused((w) => (w.commit = `parent ${BASE}\nparent ${HEAD}\n\nno tree\n`), /no readable tree/);
  // Message text that merely looks like a header never counts.
  const { result } = decide((w) => {
    w.commit += `\ntree ${OTHER}\nparent ${OTHER}\n`;
  });
  assert.equal(result.replay, true);
  assert.equal(result.tree, TREE);
});

test("exactly one merged same-repository pull request of this commit, merged at its head", () => {
  const pull = (w) => w.pulls[0];
  refused((w) => (w.pulls = []), /0 merged pull requests/);
  refused((w) => w.pulls.push({ ...w.pulls[0], number: 8 }), /2 merged pull requests/);
  refused((w) => (pull(w).merge_commit_sha = OTHER), /0 merged pull requests/);
  refused((w) => (pull(w).merged_at = null), /0 merged pull requests/);
  refused((w) => (pull(w).state = "open"), /0 merged pull requests/);
  const mismatches = {
    "no number": (w) => delete pull(w).number,
    "another base branch": (w) => (pull(w).base.ref = "release"),
    "another base repository": (w) => (pull(w).base.repo.full_name = "evil/Jones-Code"),
    "another base repository id": (w) => (pull(w).base.repo.id = 1),
    "a fork head": (w) => (pull(w).head.repo.fork = true),
    "a head in another repository": (w) => (pull(w).head.repo.full_name = "evil/Jones-Code"),
    "a head in another repository id": (w) => (pull(w).head.repo.id = 1),
    "a deleted head repository": (w) => (pull(w).head.repo = null),
    "a head that moved": (w) => (pull(w).head.sha = OTHER),
  };
  for (const [name, mutate] of Object.entries(mismatches)) {
    const { result } = refused(mutate, /not a same-repository branch merged at its head/);
    assert.equal(result.replay, false, name);
  }
  // Extra unrelated pull requests that do not name this merge do not block it.
  const { result } = decide((w) =>
    w.pulls.push({ ...w.pulls[0], number: 9, merge_commit_sha: OTHER }),
  );
  assert.equal(result.replay, true);
});

test("a merge that changed the workflow or any CI control path keeps full qualification", () => {
  refused((w) => (w.blobs[MERGE] = OTHER), /workflow changed/);
  refused((w) => (w.diff = ".github/workflows/ci.yml\0"), /workflow files/);
  refused((w) => (w.diff = "apps/server/a.ts\0.github/scripts/ci-changes.cjs\0"), /workflow files/);
  refused((w) => (w.diff = ".github/actions/setup/action.yml\0"), /workflow files/);
  for (const path of [
    "scripts/jones/ci/linux-changes.cjs",
    "scripts/jones/ci/main-tree-replay.cjs",
    "scripts/jones/server-shard-weights/aggregate.ts",
    "scripts/jones/laptop-test-guard.ts",
    "scripts/jones/tsrs/task-cache.ts",
    "infra/task-cache/src/remoteCache.ts",
  ])
    refused((w) => (w.diff = `apps/web/a.ts\0${path}\0`), /CI control script/);
  refused((w) => (w.diff = ""), /no changed paths/);
  refused((w) => (w.diff = "apps/web/a.ts"), /incomplete changed-path output/);
  refused((w) => (w.diff = "apps/web/a\nb.ts\0"), /ambiguous path/);
  refused((w) => (w.diff = "apps/web/a\rb.ts\0"), /ambiguous path/);
  // Ordinary source changes replay.
  assert.equal(
    decide((w) => (w.diff = "apps/web/src/a.ts\0packages/x/b.ts\0")).result.replay,
    true,
  );
});

test("a git or API failure at any step refuses instead of replaying", () => {
  const failures = {
    "unreadable commit": (w) => (w.commit = null),
    "pull list that is not JSON": (w) => (w.pulls = undefined),
  };
  for (const [name, mutate] of Object.entries(failures)) {
    const { result } = decide(mutate);
    assert.equal(result.replay, false, name);
    assert.ok(result.reason.length > 0, name);
  }
  const base = world();
  for (const failing of ["git", "commits/", "event=pull_request", "/artifacts", "/attempts/"]) {
    const { run } = runner(base);
    const result = evaluateMainTreeReplay({
      ...push(),
      run: (command, args) => {
        if ([command, ...args].join(" ").includes(failing)) throw new Error("boom");
        return run(command, args);
      },
      now: NOW,
      requiresFullQualification,
    });
    assert.equal(result.replay, false, failing);
    assert.match(result.reason, /boom|unexpected failure|0 merged|no /, failing);
  }
  for (const garbage of ["", "not json", "null", "[]", "{}", '{"jobs": "x"}']) {
    const { run } = runner(base);
    const result = evaluateMainTreeReplay({
      ...push(),
      run: (command, args) =>
        command === "gh" && args[1].includes("/attempts/") ? garbage : run(command, args),
      now: NOW,
      requiresFullQualification,
    });
    assert.equal(result.replay, false, JSON.stringify(garbage));
  }
});

test("the pull request run must leave a fresh, unexpired marker for this exact tree and base", () => {
  const marker = (w) => w.artifacts[900][0];
  refused((w) => (w.prRuns = []), /no pull request run of the merged head/);
  refused((w) => (w.artifacts[900] = []), /no recent qualified pull request run/);
  refused(
    (w) => (marker(w).name = markerName({ tree: OTHER, base: BASE, scope: "full", attempt: 1 })),
    /no recent qualified/,
  );
  refused(
    (w) => (marker(w).name = markerName({ tree: TREE, base: OTHER, scope: "full", attempt: 1 })),
    /no recent qualified/,
  );
  const stale = {
    "an expired artifact": (w) => (marker(w).expired = true),
    "an artifact with no expiry state": (w) => delete marker(w).expired,
    "an artifact just over a day old": (w) => (marker(w).created_at = "2026-12-16T11:59:59Z"),
    "an artifact from last week": (w) => (marker(w).created_at = "2026-12-10T10:40:00Z"),
    "an artifact from the future": (w) => (marker(w).created_at = "2026-12-17T12:06:00Z"),
    "an artifact with no date": (w) => delete marker(w).created_at,
    "an artifact with a garbage date": (w) => (marker(w).created_at = "yesterday"),
    "an artifact of another run": (w) => (marker(w).workflow_run.id = 901),
    "an artifact of another head": (w) => (marker(w).workflow_run.head_sha = OTHER),
    "an artifact with no run": (w) => delete marker(w).workflow_run,
    "an uppercase name": (w) => (marker(w).name = marker(w).name.toUpperCase()),
    "a prefixed name": (w) => (marker(w).name = `x-${marker(w).name}`),
    "a suffixed name": (w) => (marker(w).name += "-x"),
    "a short tree": (w) => (marker(w).name = marker(w).name.replace(TREE, TREE.slice(1))),
    "an unknown scope": (w) => (marker(w).name = marker(w).name.replace("-full-", "-all-")),
    "attempt zero": (w) => (marker(w).name = marker(w).name.replace(/-a1$/, "-a0")),
    "a padded attempt": (w) => (marker(w).name = marker(w).name.replace(/-a1$/, "-a01")),
    "no name": (w) => delete marker(w).name,
  };
  for (const [name, mutate] of Object.entries(stale)) {
    const { result } = decide(mutate);
    assert.equal(result.replay, false, name);
    assert.match(result.reason, /no recent qualified/, name);
  }
  // Within the window, either side of the edge.
  assert.equal(decide((w) => (marker(w).created_at = "2026-12-16T12:00:01Z")).result.replay, true);
  assert.equal(decide((w) => (marker(w).created_at = "2026-12-17T12:04:59Z")).result.replay, true);
});

test("the marker's attempt must have passed Check on the pull request head", () => {
  const check = (w) => w.jobs["900/1"][0];
  const failing = {
    "a failed Check": (w) => (check(w).conclusion = "failure"),
    "a cancelled Check": (w) => (check(w).conclusion = "cancelled"),
    "a skipped Check": (w) => (check(w).conclusion = "skipped"),
    "a neutral Check": (w) => (check(w).conclusion = "neutral"),
    "a null conclusion": (w) => (check(w).conclusion = null),
    "an unfinished Check": (w) => (check(w).status = "in_progress"),
    "a Check of another commit": (w) => (check(w).head_sha = OTHER),
    "a renamed job": (w) => (check(w).name = "Check "),
    "no Check job": (w) => (w.jobs["900/1"] = [{ name: "Test", conclusion: "success" }]),
    "two Check jobs": (w) => w.jobs["900/1"].push({ ...check(w) }),
    "no jobs": (w) => (w.jobs["900/1"] = []),
  };
  for (const [name, mutate] of Object.entries(failing)) {
    const { result } = decide(mutate);
    assert.equal(result.replay, false, name);
    assert.match(result.reason, /no recent qualified/, name);
  }
  // A marker naming an attempt that never ran is not evidence.
  refused(
    (w) =>
      (w.artifacts[900][0].name = markerName({
        tree: TREE,
        base: BASE,
        scope: "full",
        attempt: 3,
      })),
    /no such attempt 900\/3/,
  );
});

test("a pull request run from a fork, another workflow or another repository is ignored", () => {
  const run = (w) => w.prRuns[0];
  const ignored = {
    "a fork head repository": (w) => (run(w).head_repository.id = 1),
    "a head repository named another": (w) =>
      (run(w).head_repository.full_name = "evil/Jones-Code"),
    "no head repository": (w) => delete run(w).head_repository,
    "another base repository": (w) => (run(w).repository.id = 1),
    "another workflow file": (w) => (run(w).path = ".github/workflows/other.yml"),
    "another event": (w) => (run(w).event = "pull_request_target"),
    "another head": (w) => (run(w).head_sha = OTHER),
    "a run with no id": (w) => delete run(w).id,
  };
  for (const [name, mutate] of Object.entries(ignored)) {
    const { result } = decide(mutate);
    assert.equal(result.replay, false, name);
    assert.match(result.reason, /no pull request run of the merged head/, name);
  }
});

test("the newest qualifying run wins, a later rerun can qualify, and only five runs are read", () => {
  const runFor = (id, updated) => ({
    ...world().prRuns[0],
    id,
    updated_at: updated,
  });
  const marked = (id, attempt = 1, created = "2026-12-17T10:40:00Z") => ({
    name: markerName({ tree: TREE, base: BASE, scope: "full", attempt }),
    expired: false,
    created_at: created,
    workflow_run: { id, head_sha: HEAD },
  });
  const passed = [{ name: "Check", status: "completed", conclusion: "success", head_sha: HEAD }];
  // Run 901 is newer but recorded a different tree, so the older run 900 qualifies.
  const older = decide((w) => {
    w.prRuns = [runFor(901, "2026-12-17T11:30:00Z"), runFor(900, "2026-12-17T10:30:00Z")];
    w.artifacts = {
      901: [
        {
          ...marked(901),
          name: markerName({ tree: OTHER, base: BASE, scope: "full", attempt: 1 }),
        },
      ],
      900: [marked(900)],
    };
  });
  assert.equal(older.result.replay, true);
  assert.equal(older.result.run, 900);
  // The newest run is tried first.
  const newer = decide((w) => {
    w.prRuns = [runFor(900, "2026-12-17T10:30:00Z"), runFor(901, "2026-12-17T11:30:00Z")];
    w.artifacts = { 900: [marked(900)], 901: [marked(901)] };
    w.jobs["901/1"] = passed;
  });
  assert.equal(newer.result.run, 901);
  // A rerun whose attempt 2 passed is found by its marker.
  const rerun = decide((w) => {
    w.artifacts[900] = [marked(900, 2)];
    w.jobs["900/2"] = passed;
  });
  assert.equal(rerun.result.attempt, 2);
  // The sixth newest run is never read.
  const deep = decide((w) => {
    w.prRuns = [1, 2, 3, 4, 5, 6].map((index) =>
      runFor(900 + index, `2026-12-17T10:${String(50 - index).padStart(2, "0")}:00Z`),
    );
    w.artifacts = { 906: [marked(906)] };
    w.jobs["906/1"] = passed;
  });
  assert.equal(deep.result.replay, false);
  assert.ok(!deep.calls.some((call) => call.includes("/runs/906/")));
});

test("replay selects out the redundant Linux suites and keeps typecheck and native gates", () => {
  const packages = readWorkspace();
  const selected = select(null, packages);
  assert.equal(selected.typecheck, true);
  assert.equal(selected.build, true);
  assert.equal(selected.test_server, true);
  const kept = applyMainTreeReplay(selected, { replay: false, reason: "no" });
  assert.deepEqual(kept, { ...selected, main_tree_replay: "false" });

  const replayed = applyMainTreeReplay(selected, { replay: true, reason: "yes" });
  assert.equal(replayed.main_tree_replay, "true");
  for (const gate of REPLAYED_GATES) assert.equal(replayed[gate], false, gate);
  assert.equal(replayed.test_packages, "[]");
  assert.equal(replayed.test_swap_cli, false);
  assert.equal(replayed.typecheck, true);
  const untouched = Object.keys(selected).filter(
    (key) => !REPLAYED_GATES.includes(key) && key !== "test_packages" && key !== "test_swap_cli",
  );
  for (const key of untouched) assert.deepEqual(replayed[key], selected[key], key);
  // The caller's selection is never edited in place.
  assert.equal(selected.build, true);
  // Only an exact true replays; a truthy look-alike does not.
  for (const decision of [
    {},
    { replay: "true" },
    { replay: 1 },
    { dryRun: true },
    { wouldReplay: true },
  ])
    assert.deepEqual(applyMainTreeReplay(selected, decision), {
      ...selected,
      main_tree_replay: "false",
    });
  // Every gate the pull request had to select for a "full" marker is one a replay would skip,
  // apart from typecheck, which a replay deliberately keeps.
  for (const gate of SCOPE_GATES.filter((gate) => gate !== "typecheck"))
    assert.ok(REPLAYED_GATES.includes(gate), gate);
});

test("a replayed run that selected every gate still leaves main its package tests", () => {
  const packages = readWorkspace();
  const selected = select(null, packages);
  // This change turns every gate on without selecting every package, so its marker says "full".
  const narrowed = select(
    ["packages/shared/src/git.ts", "native/resource-monitor/src/main.rs"],
    packages,
  );
  for (const gate of SCOPE_GATES) assert.equal(narrowed[gate], true, gate);
  assert.notEqual(narrowed.test_packages, selected.test_packages);

  // Main never asks whether the base passed after a full marker, so nothing else covers them.
  const full = decide((w) => (w.baseRuns = [])).result;
  assert.equal(full.scope, "full");
  const replayed = applyMainTreeReplay(selected, full);
  assert.equal(replayed.test_packages, selected.test_packages);
  assert.equal(replayed.test_swap_cli, true);
  for (const gate of REPLAYED_GATES) assert.equal(replayed[gate], false, gate);

  // A partial run replays only on a base that passed Check, which ran the other packages.
  const part = decide((w) => {
    w.artifacts[900][0].name = markerName({ tree: TREE, base: BASE, scope: "part", attempt: 1 });
  }).result;
  const partialReplay = applyMainTreeReplay(selected, part);
  assert.equal(partialReplay.test_packages, "[]");
  assert.equal(partialReplay.test_swap_cli, false);
});

const results = (outputs, overrides = {}) => ({
  linux_changes: { result: "success", outputs },
  ...overrides,
});
const FULL_OUTPUTS = Object.fromEntries(SCOPE_GATES.map((gate) => [gate, "true"]));

function prEnv(overrides = {}) {
  return {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_SHA: MERGE,
    GITHUB_RUN_ID: "900",
    GITHUB_RUN_ATTEMPT: "1",
    ...overrides,
  };
}

function prEvent(change = {}) {
  return {
    repository: { full_name: REPOSITORY, id: REPOSITORY_ID, default_branch: "main" },
    pull_request: {
      number: 7,
      head: { sha: HEAD, repo: { full_name: REPOSITORY } },
      base: { ref: "main" },
    },
    ...change,
  };
}

function marker({ env, event, results: needs, w = world() }) {
  const { run } = runner(w);
  return buildTestedTreeMarker({
    env: env ?? prEnv(),
    event: event ?? prEvent(),
    results: needs,
    run,
  });
}

test("a passing same-repository pull request leaves a marker for its tested merge", () => {
  const made = marker({ results: results(FULL_OUTPUTS) });
  assert.equal(made.name, `jones-tested-tree-v1-${TREE}-${BASE.slice(0, 12)}-full-a1`);
  assert.deepEqual(made.payload, {
    schema: "jones.tested-tree/v1",
    repository: REPOSITORY,
    pullRequest: 7,
    run: "900",
    attempt: 1,
    mergeCommit: MERGE,
    tree: TREE,
    parents: [BASE, HEAD],
    scope: "full",
    workflowBlob: BLOB,
  });
  assert.deepEqual(parseMarkerName(made.name), {
    tree: TREE,
    base12: BASE.slice(0, 12),
    scope: "full",
    attempt: 1,
  });
  // One unselected Linux gate makes it a partial run, and a rerun names its own attempt.
  const part = marker({
    env: prEnv({ GITHUB_RUN_ATTEMPT: "3" }),
    results: results({ ...FULL_OUTPUTS, test_server: "false" }),
  });
  assert.equal(part.payload.scope, "part");
  assert.equal(part.payload.attempt, 3);
  assert.match(part.name, /-part-a3$/);
  assert.equal(marker({ results: results({}) }).payload.scope, "part");
  assert.equal(marker({ results: { linux_changes: { result: "success" } } }).payload.scope, "part");
});

test("a marker is refused for forks, other bases, other events and doubtful checkouts", () => {
  const refusals = {
    "a push": { env: prEnv({ GITHUB_EVENT_NAME: "push" }) },
    "another repository": { env: prEnv({ GITHUB_REPOSITORY: "evil/Jones-Code" }) },
    "another event repository": {
      event: prEvent({ repository: { full_name: "evil/Jones-Code", default_branch: "main" } }),
    },
    "a fork": {
      event: prEvent({
        pull_request: {
          number: 7,
          head: { sha: HEAD, repo: { full_name: "evil/Jones-Code" } },
          base: { ref: "main" },
        },
      }),
    },
    "a pull request into another branch": {
      event: prEvent({
        pull_request: {
          number: 7,
          head: { sha: HEAD, repo: { full_name: REPOSITORY } },
          base: { ref: "release" },
        },
      }),
    },
    "no pull request number": {
      event: prEvent({
        pull_request: {
          head: { sha: HEAD, repo: { full_name: REPOSITORY } },
          base: { ref: "main" },
        },
      }),
    },
    "no pull request": { event: prEvent({ pull_request: undefined }) },
    "failed selection": {
      results: results(FULL_OUTPUTS, { linux_changes: { result: "failure" } }),
    },
    "skipped selection": {
      results: results(FULL_OUTPUTS, { linux_changes: { result: "skipped" } }),
    },
    "no selection": { results: {} },
    "a short sha": { env: prEnv({ GITHUB_SHA: "abc" }) },
    "a checkout of another commit": { w: world((w) => (w.head = OTHER)) },
    "a merge of another head": { w: world((w) => (w.commit = w.commit.replace(HEAD, OTHER))) },
    "a single parent": {
      w: world((w) => (w.commit = `tree ${TREE}\nparent ${BASE}\n\nx\n`)),
    },
    "attempt zero": { env: prEnv({ GITHUB_RUN_ATTEMPT: "0" }) },
    "a fractional attempt": { env: prEnv({ GITHUB_RUN_ATTEMPT: "1.5" }) },
    "an attempt over four digits": { env: prEnv({ GITHUB_RUN_ATTEMPT: "10000" }) },
    "no attempt": { env: prEnv({ GITHUB_RUN_ATTEMPT: undefined }) },
  };
  for (const [name, change] of Object.entries(refusals))
    assert.throws(
      () => marker({ results: results(FULL_OUTPUTS), ...change }),
      (error) => error.constructor.name === "Refusal" && error.message.length > 0,
      name,
    );
});

test("marker names round trip and reject anything else", () => {
  for (const scope of ["full", "part"])
    for (const attempt of [1, 9, 10, 9999]) {
      const name = markerName({ tree: TREE, base: BASE, scope, attempt });
      assert.deepEqual(parseMarkerName(name), {
        tree: TREE,
        base12: BASE.slice(0, 12),
        scope,
        attempt,
      });
    }
  for (const name of [
    undefined,
    null,
    7,
    "",
    "jones-tested-tree-v1-",
    `jones-tested-tree-v2-${TREE}-${BASE.slice(0, 12)}-full-a1`,
    `jones-tested-tree-v1-${TREE}-${BASE.slice(0, 11)}-full-a1`,
    `jones-tested-tree-v1-${TREE}-${BASE.slice(0, 12)}-full-a10000`,
    `jones-tested-tree-v1-${TREE}-${BASE.slice(0, 12)}-FULL-a1`,
    `jones-tested-tree-v1-${TREE.toUpperCase()}-${BASE.slice(0, 12)}-full-a1`,
    `jones-tested-tree-v1-${TREE}-${BASE.slice(0, 12)}-full-a1\n`,
    `../jones-tested-tree-v1-${TREE}-${BASE.slice(0, 12)}-full-a1`,
  ])
    assert.equal(parseMarkerName(name), null, String(name));
});

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
      GIT_AUTHOR_DATE: "2026-12-17T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-17T00:00:00Z",
    },
  }).trim();
}

test("the marker command writes the record once and exposes it as step outputs", () => {
  const scratch = mkdtempSync(join(tmpdir(), "jones-tested-tree-"));
  try {
    const repo = join(scratch, "repo");
    mkdirSync(join(repo, ".github/workflows"), { recursive: true });
    git(repo, "init", "-q", "-b", "main", ".");
    writeFileSync(join(repo, ".github/workflows/ci.yml"), "name: CI\n");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "base");
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, "b.txt"), "b\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "head");
    const head = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--no-ff", "-m", "merge", "feature");
    const merge = git(repo, "rev-parse", "HEAD");
    const tree = git(repo, "rev-parse", "HEAD^{tree}");
    const blob = git(repo, "rev-parse", `HEAD:${WORKFLOW}`);

    const eventPath = join(scratch, "event.json");
    const output = join(scratch, "output");
    const temp = join(scratch, "temp");
    mkdirSync(temp);
    writeFileSync(output, "");
    writeFileSync(
      eventPath,
      JSON.stringify(
        prEvent({
          pull_request: {
            number: 7,
            head: { sha: head, repo: { full_name: REPOSITORY } },
            base: { ref: "main" },
          },
        }),
      ),
    );
    const script = resolve(__dirname, "main-tree-replay.cjs");
    const environment = {
      PATH: process.env.PATH,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_SHA: merge,
      GITHUB_RUN_ID: "900",
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: temp,
      RESULTS: JSON.stringify(results(FULL_OUTPUTS)),
    };
    const first = execFileSync("node", [script, "marker"], {
      cwd: repo,
      env: environment,
      encoding: "utf8",
    });
    const name = `jones-tested-tree-v1-${tree}-${base.slice(0, 12)}-full-a2`;
    assert.match(first, new RegExp(`Recorded ${name}`));
    assert.equal(
      readFileSync(output, "utf8"),
      `marker_name=${name}\nmarker_path=${temp}/tested-tree/marker.json\n`,
    );
    const payload = JSON.parse(readFileSync(join(temp, "tested-tree/marker.json"), "utf8"));
    assert.deepEqual(payload.parents, [base, head]);
    assert.equal(payload.tree, tree);
    assert.equal(payload.workflowBlob, blob);
    assert.deepEqual(readdirSync(join(temp, "tested-tree")), ["marker.json"]);
    // A marker is written once; a second write fails instead of replacing evidence.
    assert.throws(() =>
      execFileSync("node", [script, "marker"], { cwd: repo, env: environment, stdio: "pipe" }),
    );
    assert.equal(
      JSON.parse(readFileSync(join(temp, "tested-tree/marker.json"), "utf8")).attempt,
      2,
    );

    // A refusal says why, exits cleanly and writes nothing, so the pull request is never blocked.
    rmSync(join(temp, "tested-tree"), { recursive: true });
    writeFileSync(output, "");
    const refusal = execFileSync("node", [script, "marker"], {
      cwd: repo,
      env: { ...environment, RESULTS: JSON.stringify({ linux_changes: { result: "failure" } }) },
      encoding: "utf8",
    });
    assert.match(refusal, /No tested-tree marker: Linux selection did not succeed/);
    assert.equal(readFileSync(output, "utf8"), "");
    assert.deepEqual(readdirSync(temp), []);
    // Nothing but the marker subcommand runs.
    assert.throws(() =>
      execFileSync("node", [script, "other"], { cwd: repo, env: environment, stdio: "pipe" }),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
