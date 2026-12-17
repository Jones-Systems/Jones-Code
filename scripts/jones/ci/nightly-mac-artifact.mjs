import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const repository = "Jones-Systems/Jones-Code";
const repositoryId = 1394424242;
const producer = { file: "artifact-desktop-mac.yml", id: 369852145 };
const picker = { file: "jones-packaged-picker.yml", id: 420551288 };
const dmgJob = "Unsigned Apple Silicon DMG";
const preflightJob = "Check for a qualified push DMG";
const markerStep = "Record duplicate nightly";
const pickerJob = "Native packaged picker (diagnostic)";
const hour = 60 * 60 * 1000;
const validId = (value) => Number.isSafeInteger(value) && value > 0;
const validSha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);

function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value))
    return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace(/Z$/, ".000Z")
    ? time
    : NaN;
}

function requireProof(condition, reason) {
  if (!condition) throw new Error(reason);
}

function one(items, predicate, reason) {
  const matches = items.filter(predicate);
  requireProof(matches.length === 1, reason);
  return matches[0];
}

function completeList(result, key) {
  const items = result?.[key];
  requireProof(
    Array.isArray(items) && result.total_count === items.length,
    "Incomplete GitHub Actions list",
  );
  return items;
}

function matchesRun(run, workflow, event, sha) {
  return (
    validId(run?.id) &&
    validId(run.run_attempt) &&
    run.workflow_id === workflow.id &&
    run.path === `.github/workflows/${workflow.file}` &&
    run.event === event &&
    run.head_sha === sha &&
    run.head_branch === "main" &&
    [run.repository, run.head_repository].every(
      (repo) => repo?.id === repositoryId && repo.full_name === repository,
    )
  );
}

function successful(run) {
  return run.status === "completed" && run.conclusion === "success";
}

function sameAttempt(run, expected) {
  return run?.id === expected.id && run.run_attempt === expected.run_attempt;
}

const runPath = (run) => `actions/runs/${run.id}`;
const attemptPath = (run) => `${runPath(run)}/attempts/${run.run_attempt}`;
const listPath = (workflow, event, sha) =>
  `actions/workflows/${workflow.file}/runs?branch=main&event=${event}&head_sha=${sha}&per_page=100`;

async function jobs(api, run) {
  return completeList(await api(`${attemptPath(run)}/jobs?per_page=100`), "jobs");
}

function namedJob(items, run, name) {
  const job = one(items, (item) => item.name === name, `Missing or ambiguous job: ${name}`);
  requireProof(
    job.run_id === run.id &&
      job.run_attempt === run.run_attempt &&
      job.head_sha === run.head_sha &&
      job.status === "completed",
    "Job does not bind to the completed attempt",
  );
  return job;
}

async function verifyCurrent(api, expected, workflow, event) {
  for (const endpoint of [attemptPath(expected), runPath(expected)]) {
    const observed = await api(endpoint);
    requireProof(
      sameAttempt(observed, expected) &&
        matchesRun(observed, workflow, event, expected.head_sha) &&
        successful(observed) &&
        observed.run_started_at === expected.run_started_at &&
        observed.updated_at === expected.updated_at &&
        observed.display_title === expected.display_title,
      "Run or current attempt changed",
    );
  }
}

export async function nightlyDecision(input, api, now = Date.now()) {
  if (input.event !== "schedule" || input.repo !== repository || input.ref !== "refs/heads/main")
    return { skip: false, reason: "Not a canonical main schedule" };
  try {
    requireProof(
      validSha(input.sha) && validId(input.id) && validId(input.run_attempt),
      "Invalid nightly identity",
    );
    const nightly = await api(attemptPath(input));
    const cutoff = timestamp(nightly?.run_started_at);
    requireProof(
      sameAttempt(nightly, input) &&
        matchesRun(nightly, producer, "schedule", input.sha) &&
        cutoff <= now,
      "Unverified nightly start",
    );
    const runs = completeList(await api(listPath(producer, "push", input.sha)), "workflow_runs");
    const run = one(runs, () => true, "Missing or ambiguous exact-source push");
    const started = timestamp(run.run_started_at);
    const completed = timestamp(run.updated_at);
    requireProof(
      matchesRun(run, producer, "push", input.sha) &&
        successful(run) &&
        started >= now - 24 * hour &&
        started <= completed &&
        completed <= cutoff,
      "Push attempt is stale, incomplete, or mismatched",
    );

    const artifacts = completeList(
      await api(`${runPath(run)}/artifacts?per_page=100`),
      "artifacts",
    );
    const prefix = `desktop-mac-arm64-${run.id}-${run.run_attempt}--`;
    const artifact = one(
      artifacts,
      (item) => typeof item.name === "string" && item.name.startsWith(prefix),
      "Missing or ambiguous DMG artifact",
    );
    const version = artifact.name.slice(prefix.length);
    const stamp =
      /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-preview\.(\d{4})(\d{2})(\d{2})\./.exec(
        version,
      );
    const uploaded = timestamp(artifact.created_at);
    requireProof(
      stamp &&
        version === `${stamp[0]}${run.id}.${run.run_attempt}` &&
        Number.isFinite(timestamp(`${stamp[1]}-${stamp[2]}-${stamp[3]}T00:00:00Z`)) &&
        validId(artifact.id) &&
        validId(artifact.size_in_bytes) &&
        typeof artifact.digest === "string" &&
        /^sha256:[a-f0-9]{64}$/.test(artifact.digest) &&
        artifact.expired === false &&
        uploaded >= started &&
        uploaded <= completed &&
        // A fall-back DST transition can make the next daily cadence 25 hours away.
        timestamp(artifact.expires_at) > now + 25 * hour &&
        artifact.workflow_run?.id === run.id &&
        artifact.workflow_run.head_sha === input.sha &&
        artifact.workflow_run.head_branch === "main" &&
        artifact.workflow_run.repository_id === repositoryId &&
        artifact.workflow_run.head_repository_id === repositoryId,
      "Unverified DMG identity or retention",
    );

    const pickerRuns = completeList(
      await api(listPath(picker, "workflow_run", input.sha)),
      "workflow_runs",
    );
    // The push-only run name carries the triggering producer run and attempt.
    const checked = one(
      pickerRuns,
      (candidate) =>
        candidate.display_title === `Jones packaged picker · push ${run.id}/${run.run_attempt}`,
      "Missing or ambiguous picker for the push attempt",
    );
    requireProof(
      matchesRun(checked, picker, "workflow_run", input.sha) &&
        successful(checked) &&
        timestamp(checked.run_started_at) >= completed &&
        timestamp(checked.updated_at) >= timestamp(checked.run_started_at) &&
        timestamp(checked.updated_at) <= cutoff,
      "Picker did not complete successfully before the nightly",
    );
    const native = namedJob(await jobs(api, checked), checked, pickerJob);
    requireProof(
      native.conclusion === "success" &&
        timestamp(native.started_at) >= uploaded &&
        timestamp(native.completed_at) >= timestamp(native.started_at) &&
        timestamp(native.completed_at) <= cutoff,
      "Native picker success is unproved",
    );
    await verifyCurrent(api, checked, picker, "workflow_run");
    await verifyCurrent(api, run, producer, "push");
    return {
      skip: true,
      reason: `Push ${run.id}/${run.run_attempt}, DMG ${artifact.id}, picker ${checked.id}/${checked.run_attempt}`,
    };
  } catch (error) {
    return { skip: false, reason: error instanceof Error ? error.message : "Lookup failed" };
  }
}

export async function scheduledPickerDecision(trigger, api) {
  requireProof(
    validSha(trigger?.head_sha) &&
      matchesRun(trigger, producer, "schedule", trigger.head_sha) &&
      successful(trigger),
    "Unverified scheduled producer trigger",
  );
  const items = await jobs(api, trigger);
  const build = namedJob(items, trigger, dmgJob);
  if (build.conclusion === "success") return "locate";
  requireProof(build.conclusion === "skipped", "Scheduled DMG job did not succeed");
  const preflight = namedJob(items, trigger, preflightJob);
  const record = one(
    preflight.steps ?? [],
    (step) => step.name === markerStep,
    "Missing skip marker",
  );
  requireProof(
    preflight.conclusion === "success" &&
      record.status === "completed" &&
      record.conclusion === "success",
    "Scheduled DMG skip is unproved",
  );
  return "skip";
}

export function verifyScheduledSelection(trigger, selection) {
  requireProof(
    validSha(trigger?.head_sha) &&
      matchesRun(trigger, producer, "schedule", trigger.head_sha) &&
      successful(trigger) &&
      sameAttempt(selection?.run, trigger) &&
      matchesRun(selection.run, producer, "schedule", trigger.head_sha),
    "Picker selection does not match the triggering scheduled attempt",
  );
}

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
async function api(path) {
  const { stdout } = await exec("gh", ["api", "--method", "GET", `repos/${repository}/${path}`], {
    timeout: 12_000,
    maxBuffer: 4 * 1024 * 1024,
  }).catch(() => {
    throw new Error("GitHub Actions lookup failed");
  });
  return JSON.parse(stdout);
}

async function runPreflightCommand(mode) {
  const env = process.env;
  if (mode === "nightly") {
    const decision = await nightlyDecision(
      {
        event: env.GITHUB_EVENT_NAME,
        repo: env.GITHUB_REPOSITORY,
        ref: env.GITHUB_REF,
        sha: env.GITHUB_SHA,
        id: Number(env.GITHUB_RUN_ID),
        run_attempt: Number(env.GITHUB_RUN_ATTEMPT),
      },
      api,
    );
    console.log(decision.reason);
    if (decision.skip) await NodeFSP.appendFile(env.GITHUB_OUTPUT, "duplicate=true\n");
  } else if (mode === "picker") {
    const event = JSON.parse(await NodeFSP.readFile(env.GITHUB_EVENT_PATH, "utf8"));
    const decision = await scheduledPickerDecision(event.workflow_run, api).catch(() => {
      console.warn("Scheduled skip proof unavailable; using the exact-attempt producer locator.");
      return "locate";
    });
    if (decision === "skip") {
      console.log("Scheduled DMG was intentionally skipped using a qualified push artifact.");
      await NodeFSP.appendFile(env.GITHUB_OUTPUT, "duplicate=true\n");
    }
  } else if (mode === "verify-selection") {
    const event = JSON.parse(await NodeFSP.readFile(env.GITHUB_EVENT_PATH, "utf8"));
    const selection = JSON.parse(await NodeFSP.readFile("picker-producer.json", "utf8"));
    verifyScheduledSelection(event.workflow_run, selection);
  } else {
    throw new Error("Expected nightly, picker, or verify-selection");
  }
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  await runPreflightCommand(process.argv[2]);
}
