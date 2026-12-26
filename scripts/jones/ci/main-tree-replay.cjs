// Every rule fails closed: any doubt, missing evidence or API error means "no replay" and main
// runs full qualification. GitHub drops a PR's tested merge commit after the merge, so a passing
// Check job leaves a marker artifact naming the tested tree, its base and the suites selected.
const fs = require("node:fs");

const CANONICAL_REPOSITORY = "Jones-Systems/Jones-Code";
const WORKFLOW_PATH = ".github/workflows/ci.yml";
const MARKER_PREFIX = "jones-tested-tree-v1-";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ORACLE_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const ORACLE_WORKFLOW = "jones-nightly-oracle.yml";
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_CANDIDATE_RUNS = 5;
const MAX_BASE_RUNS = 3;

const SHA = /^[0-9a-f]{40}$/;
const MARKER_NAME =
  /^jones-tested-tree-v1-([0-9a-f]{40})-([0-9a-f]{12})-(full|part)-a([1-9]\d{0,3})$/;

// A pull request run selected the whole Linux suite when each of these gates was on. Native jobs
// and the always-on Lint and Test jobs have their own gates and are never replayed.
const SCOPE_GATES = [
  "build",
  "test_web",
  "test_server",
  "test_desktop",
  "test_mobile",
  "test_client_runtime",
  "rust",
  "release_smoke",
  "typecheck",
];

// The jobs a replay selects out. Typecheck stays selected: on main it writes the shared task
// cache that later pull requests read, which is post-merge state a replay must not skip.
const REPLAYED_GATES = [
  "build",
  "test_web",
  "test_web_install_rehearsal",
  "test_server",
  "test_desktop",
  "test_mobile",
  "test_client_runtime",
  "rust",
  "release_smoke",
];

/** Why a main push keeps its full qualification. Never an error: refusing is the safe answer. */
class Refusal extends Error {}

function refuse(reason) {
  throw new Refusal(reason);
}

function markerName({ tree, base, scope, attempt }) {
  return `${MARKER_PREFIX}${tree}-${base.slice(0, 12)}-${scope}-a${attempt}`;
}

function parseMarkerName(name) {
  const match = typeof name === "string" ? MARKER_NAME.exec(name) : null;
  return match
    ? { tree: match[1], base12: match[2], scope: match[3], attempt: Number(match[4]) }
    : null;
}

function readCommit(run, sha) {
  const header = run("git", ["cat-file", "commit", sha]).split("\n\n", 1)[0];
  const tree = /^tree ([0-9a-f]{40})$/m.exec(header)?.[1];
  const parents = [...header.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((match) => match[1]);
  if (!tree) refuse("the commit has no readable tree");
  return { tree, parents };
}

/**
 * The record a passing same-repository pull request run leaves for its merge. Pure: the caller
 * supplies the event, the `needs` results and the checked-out commit.
 */
function buildTestedTreeMarker({ env, event, results, run }) {
  const repository = CANONICAL_REPOSITORY;
  const pull = event?.pull_request;
  if (
    env.GITHUB_EVENT_NAME !== "pull_request" ||
    env.GITHUB_REPOSITORY !== repository ||
    event?.repository?.full_name !== repository ||
    pull?.head?.repo?.full_name !== repository ||
    pull.base?.ref !== event.repository.default_branch ||
    !Number.isSafeInteger(pull.number)
  )
    refuse("not a same-repository pull request into the default branch");
  if (results?.linux_changes?.result !== "success") refuse("Linux selection did not succeed");
  const sha = env.GITHUB_SHA;
  if (!SHA.test(sha ?? "") || run("git", ["rev-parse", "HEAD"]).trim() !== sha)
    refuse("the checkout is not the event commit");
  const commit = readCommit(run, sha);
  // GitHub's test merge has the base first and the pull request head second.
  if (commit.parents.length !== 2 || commit.parents[1] !== pull.head.sha)
    refuse("the event commit is not a merge of the pull request head");
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 9999) refuse("invalid attempt");
  const outputs = results.linux_changes.outputs ?? {};
  const scope = SCOPE_GATES.every((gate) => outputs[gate] === "true") ? "full" : "part";
  const base = commit.parents[0];
  const workflowBlob = run("git", ["rev-parse", `${sha}:${WORKFLOW_PATH}`]).trim();
  return {
    name: markerName({ tree: commit.tree, base, scope, attempt }),
    payload: {
      schema: "jones.tested-tree/v1",
      repository,
      pullRequest: pull.number,
      run: env.GITHUB_RUN_ID,
      attempt,
      mergeCommit: sha,
      tree: commit.tree,
      parents: commit.parents,
      scope,
      workflowBlob,
    },
  };
}

function api(run, path) {
  return JSON.parse(run("gh", ["api", path]));
}

function newest(runs) {
  return [...runs].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
}

function checkJobPassed(run, repository, runId, attempt, head) {
  const { jobs } = api(
    run,
    `repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`,
  );
  const checks = (Array.isArray(jobs) ? jobs : []).filter((job) => job?.name === "Check");
  return (
    checks.length === 1 &&
    checks[0].status === "completed" &&
    checks[0].conclusion === "success" &&
    checks[0].head_sha === head
  );
}

// A successful partial rerun can leave the weights job ineligible. Verify the eight
// serial jobs belong to the same attempt before trusting its completion time.
function requireFreshOracle(run, repository, repositoryId, now) {
  let runs;
  try {
    runs = api(
      run,
      `repos/${repository}/actions/workflows/${ORACLE_WORKFLOW}/runs?branch=main&status=success&per_page=${MAX_CANDIDATE_RUNS}`,
    ).workflow_runs;
  } catch {
    refuse("nightly oracle history unavailable");
  }
  for (const candidate of Array.isArray(runs) ? runs.slice(0, MAX_CANDIDATE_RUNS) : []) {
    const timestamp = candidate?.updated_at;
    const completed = Date.parse(timestamp);
    if (
      candidate?.path !== `.github/workflows/${ORACLE_WORKFLOW}` ||
      !["schedule", "workflow_dispatch"].includes(candidate.event) ||
      candidate.head_branch !== "main" ||
      candidate.repository?.full_name !== repository ||
      candidate.repository.id !== repositoryId ||
      candidate.head_repository?.full_name !== repository ||
      candidate.head_repository.id !== repositoryId ||
      typeof candidate.head_sha !== "string" ||
      !SHA.test(candidate.head_sha) ||
      !Number.isSafeInteger(candidate.id) ||
      candidate.id < 1 ||
      !Number.isSafeInteger(candidate.run_attempt) ||
      candidate.run_attempt < 1 ||
      candidate.status !== "completed" ||
      candidate.conclusion !== "success" ||
      !(completed <= now && now - completed <= ORACLE_MAX_AGE_MS) ||
      new Date(completed).toISOString().replace(".000Z", "Z") !== timestamp
    )
      continue;

    let jobs;
    try {
      jobs = api(
        run,
        `repos/${repository}/actions/runs/${candidate.id}/attempts/${candidate.run_attempt}/jobs?per_page=100`,
      ).jobs;
    } catch {
      refuse("nightly oracle jobs unavailable");
    }
    if (!Array.isArray(jobs)) continue;
    const shards = jobs.filter((job) => /^Serial server oracle [1-8]$/.test(job?.name));
    if (
      shards.length === 8 &&
      new Set(shards.map((job) => job.name)).size === 8 &&
      shards.every(
        (job) =>
          job.run_id === candidate.id &&
          job.run_attempt === candidate.run_attempt &&
          job.head_sha === candidate.head_sha &&
          job.status === "completed" &&
          job.conclusion === "success",
      )
    )
      return;
  }
  refuse("no verified nightly oracle success on main within 48 hours");
}

// A main commit that passed Check is a qualified base. An unfinished, cancelled or failed run, or
// no run, is not: a push superseded while pending never ran its suites.
function baseQualified(run, repository, repositoryId, base) {
  const { workflow_runs: runs } = api(
    run,
    `repos/${repository}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${base}&status=completed&per_page=10`,
  );
  const candidates = newest(
    (Array.isArray(runs) ? runs : []).filter(
      (candidate) =>
        candidate?.event === "push" &&
        candidate.head_sha === base &&
        candidate.head_branch === "main" &&
        candidate.path === WORKFLOW_PATH &&
        candidate.repository?.full_name === repository &&
        candidate.repository.id === repositoryId &&
        Number.isSafeInteger(candidate.id) &&
        Number.isSafeInteger(candidate.run_attempt),
    ),
  ).slice(0, MAX_BASE_RUNS);
  return candidates.some((candidate) =>
    checkJobPassed(run, repository, candidate.id, candidate.run_attempt, base),
  );
}

function evaluate({ env, event, run, now, requiresFullQualification, dryRun }) {
  const repository = CANONICAL_REPOSITORY;
  const sha = env.GITHUB_SHA;
  if (!SHA.test(sha ?? "")) refuse("missing event commit");
  if (env.GITHUB_REPOSITORY !== repository || event?.repository?.full_name !== repository)
    refuse("not the canonical repository");
  const repositoryId = event.repository.id;
  if (!Number.isSafeInteger(repositoryId)) refuse("missing repository identity");
  if (env.GITHUB_REF !== "refs/heads/main" || event.repository.default_branch !== "main")
    refuse("not the default branch");
  if (dryRun) {
    if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") refuse("not a dry run trigger");
  } else if (
    env.GITHUB_EVENT_NAME !== "push" ||
    event.ref !== "refs/heads/main" ||
    event.after !== sha
  )
    refuse("not a push to main");
  if (run("git", ["rev-parse", "HEAD"]).trim() !== sha)
    refuse("the checkout is not the event commit");

  const commit = readCommit(run, sha);
  if (commit.parents.length !== 2) refuse("the main commit is not a pull request merge commit");
  const [base, head] = commit.parents;

  // The merged pull request: this repository's own branch, merged as this exact commit.
  const pulls = api(run, `repos/${repository}/commits/${sha}/pulls?per_page=100`);
  const merged = (Array.isArray(pulls) ? pulls : []).filter(
    (pull) => pull?.merge_commit_sha === sha && pull.merged_at && pull.state === "closed",
  );
  if (merged.length !== 1) refuse(`${merged.length} merged pull requests match the main commit`);
  const [pull] = merged;
  if (
    !Number.isSafeInteger(pull.number) ||
    pull.base?.ref !== "main" ||
    pull.base.repo?.full_name !== repository ||
    pull.base.repo.id !== repositoryId ||
    pull.head?.repo?.full_name !== repository ||
    pull.head.repo.id !== repositoryId ||
    pull.head.repo.fork === true ||
    pull.head.sha !== head
  )
    refuse("the merged pull request is not a same-repository branch merged at its head");

  // Nothing that governs CI may have changed in this merge: the pull request ran under the
  // very workflow and scripts main will run next.
  const blob = (revision) => run("git", ["rev-parse", `${revision}:${WORKFLOW_PATH}`]).trim();
  if (blob(sha) !== blob(base)) refuse("the workflow changed in this merge");
  const diff = run("git", ["diff", "--no-renames", "--name-only", "-z", base, sha, "--"]);
  if (diff && !diff.endsWith("\0")) refuse("incomplete changed-path output");
  const files = diff.split("\0").filter(Boolean);
  if (files.length === 0) refuse("no changed paths to qualify");
  if (files.some((file) => file.startsWith(".github/") || /[\r\n]/.test(file)))
    refuse("the merge changed GitHub workflow files or an ambiguous path");
  if (requiresFullQualification(files)) refuse("the merge changed a CI control script");

  // The exact tree: one non-expired marker, from one recent pull request run of the merged head,
  // naming this commit's tree and base, written by an attempt whose Check job passed.
  const { workflow_runs: runs } = api(
    run,
    `repos/${repository}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}&status=completed&per_page=20`,
  );
  const candidates = newest(
    (Array.isArray(runs) ? runs : []).filter(
      (candidate) =>
        candidate?.event === "pull_request" &&
        candidate.head_sha === head &&
        candidate.path === WORKFLOW_PATH &&
        candidate.repository?.full_name === repository &&
        candidate.repository.id === repositoryId &&
        candidate.head_repository?.full_name === repository &&
        candidate.head_repository.id === repositoryId &&
        Number.isSafeInteger(candidate.id),
    ),
  ).slice(0, MAX_CANDIDATE_RUNS);
  if (candidates.length === 0) refuse("no pull request run of the merged head");
  let found;
  for (const candidate of candidates) {
    const { artifacts } = api(
      run,
      `repos/${repository}/actions/runs/${candidate.id}/artifacts?per_page=100`,
    );
    for (const artifact of Array.isArray(artifacts) ? artifacts : []) {
      const marker = parseMarkerName(artifact?.name);
      const created = Date.parse(artifact?.created_at);
      if (
        !marker ||
        artifact.expired !== false ||
        marker.tree !== commit.tree ||
        marker.base12 !== base.slice(0, 12) ||
        artifact.workflow_run?.id !== candidate.id ||
        artifact.workflow_run.head_sha !== head ||
        !(created <= now + CLOCK_SKEW_MS && now - created <= MAX_AGE_MS)
      )
        continue;
      if (!checkJobPassed(run, repository, candidate.id, marker.attempt, head)) continue;
      found = { run: candidate.id, attempt: marker.attempt, scope: marker.scope };
      break;
    }
    if (found) break;
  }
  if (!found) refuse("no recent qualified pull request run recorded this exact tree");

  // A narrowed pull request run left suites unselected because the base already passed them.
  if (found.scope !== "full" && !baseQualified(run, repository, repositoryId, base))
    refuse("the pull request run skipped suites and its base commit is not qualified on main");

  requireFreshOracle(run, repository, repositoryId, now);

  return {
    replay: true,
    dryRun: dryRun === true,
    reason: `Replay of pull request #${pull.number} run ${found.run} attempt ${found.attempt} (${found.scope} scope), tree ${commit.tree}`,
    pullRequest: pull.number,
    run: found.run,
    attempt: found.attempt,
    scope: found.scope,
    tree: commit.tree,
  };
}

/**
 * Decide whether this canonical main push can replay a qualified pull request tree. A workflow
 * dispatch only reports what a push would have done. Returns `{ replay, reason, ... }`; never throws.
 */
function evaluateMainTreeReplay({ env, event, run, now = Date.now(), requiresFullQualification }) {
  const none = (reason) => ({ replay: false, reason });
  if (env.JONES_MAIN_TREE_REPLAY === "off") return none("disabled by JONES_MAIN_TREE_REPLAY=off");
  if (env.GITHUB_EVENT_NAME !== "push" && env.GITHUB_EVENT_NAME !== "workflow_dispatch")
    return none("not a push to main");
  try {
    const result = evaluate({
      env,
      event,
      run,
      now,
      requiresFullQualification,
      dryRun: env.GITHUB_EVENT_NAME === "workflow_dispatch",
    });
    // A dry run never selects anything out; it only says what a push would do.
    return result.dryRun
      ? {
          replay: false,
          reason: `Dry run, nothing selected out. ${result.reason}`,
          wouldReplay: true,
        }
      : result;
  } catch (error) {
    return none(error instanceof Refusal ? error.message : `unexpected failure: ${error.message}`);
  }
}

/** Select the replayed suites out of the classifier outputs. Typecheck and native gates stay. */
function applyMainTreeReplay(outputs, decision) {
  const result = { ...outputs, main_tree_replay: decision.replay === true ? "true" : "false" };
  if (decision.replay !== true) return result;
  for (const gate of REPLAYED_GATES) result[gate] = false;
  // Standalone checks still run; only the affected-package batch is replayed. A full scope says
  // every gate was on, not that every package was selected, and nobody asked whether its base
  // passed, so main keeps the batch.
  if (decision.scope !== "full") result.test_packages = "[]";
  return result;
}

function main() {
  const { execFileSync } = require("node:child_process");
  if (process.argv[2] !== "marker") throw new Error("Expected: main-tree-replay.cjs marker");
  const env = process.env;
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const results = JSON.parse(env.RESULTS);
  let marker;
  try {
    marker = buildTestedTreeMarker({
      env,
      event,
      results,
      run: (command, args) =>
        execFileSync(command, args, {
          encoding: "utf8",
          timeout: 15_000,
          env: {
            PATH: env.PATH,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_NO_REPLACE_OBJECTS: "1",
          },
        }),
    });
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.log(`No tested-tree marker: ${error.message}`);
    return;
  }
  const directory = `${env.RUNNER_TEMP}/tested-tree`;
  fs.mkdirSync(directory, { recursive: true });
  const path = `${directory}/marker.json`;
  fs.writeFileSync(path, JSON.stringify(marker.payload, null, 2) + "\n", { flag: "wx" });
  fs.appendFileSync(env.GITHUB_OUTPUT, `marker_name=${marker.name}\nmarker_path=${path}\n`);
  console.log(`Recorded ${marker.name}`);
}

module.exports = {
  CANONICAL_REPOSITORY,
  REPLAYED_GATES,
  SCOPE_GATES,
  applyMainTreeReplay,
  buildTestedTreeMarker,
  evaluateMainTreeReplay,
  markerName,
  parseMarkerName,
};
if (require.main === module) main();
