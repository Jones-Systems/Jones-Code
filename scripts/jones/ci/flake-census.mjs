import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import {
  archiveLimit,
  parseArtifactName,
  parseCaseArtifact,
  readArtifactEntries,
  unchangedFilesEvidence,
} from "./flake-census-artifact.mjs";
import {
  classifySchedule,
  classifyTests,
  hour,
  recoverCase,
  trackingFor,
  trackingKeyFor,
} from "./flake-census-classify.mjs";
import { expectedSchedule, workflowSchedules } from "./flake-census-schedule.mjs";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const day = 24 * hour;
const failedRun = (run) =>
  ["failure", "timed_out", "startup_failure", "action_required"].includes(run.conclusion);
const usage = `Usage: node scripts/jones/ci/flake-census.mjs [--repo Jones-Systems/Jones-Code] [--days 7] [--workflow ci.yml] [--max-runs 120] [--json]

Requires gh with repository read access. Prints one JSON object to stdout.
To track a verdict, label an issue ci-flake and include <!-- ci-flake: TRACKING_KEY -->
in its body. The census also lists open PRs whose body says Fixes #N for that issue.`;
const segment = encodeURIComponent;

export function censusOptions(args) {
  const { values } = NodeUtil.parseArgs({
    args,
    options: {
      repo: { type: "string", default: "Jones-Systems/Jones-Code" },
      days: { type: "string", default: "7" },
      workflow: { type: "string", default: "ci.yml" },
      "max-runs": { type: "string", default: "120" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const days = Number(values.days);
  const maxRuns = Number(values["max-runs"]);
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(values.repo) ||
    values.repo.split("/").some((part) => [".", ".."].includes(part))
  ) {
    throw new Error("--repo must be OWNER/REPO");
  }
  if (!/^[\w.-]+\.(?:yml|yaml)$|^\d+$/.test(values.workflow)) {
    throw new Error("--workflow must be a workflow filename or numeric ID");
  }
  if (!/^\d+$/.test(values.days) || days < 1 || days > 14) throw new Error("--days must be 1–14");
  if (!/^\d+$/.test(values["max-runs"]) || maxRuns < 1 || maxRuns > 1000) {
    throw new Error("--max-runs must be 1–1000");
  }
  return { repo: values.repo, workflow: values.workflow, days, maxRuns, help: values.help };
}

function github(repo) {
  return async (endpoint, params = {}, zip = false) => {
    const url = `repos/${repo}${endpoint}${Object.keys(params).length ? "?" + new URLSearchParams(params) : ""}`;
    const { stdout } = await exec("gh", ["api", "--method", "GET", url], {
      encoding: zip ? "buffer" : "utf8",
      timeout: 30_000,
      maxBuffer: zip ? archiveLimit : 24 * 1024 * 1024,
    });
    return zip ? stdout : JSON.parse(stdout);
  };
}

async function list(get, endpoint, key, params = {}, limit = 1000) {
  const rows = [];
  for (let page = 1; ; page += 1) {
    const response = await get(endpoint, { ...params, per_page: 100, page });
    const items = key ? response[key] : response;
    if (!Array.isArray(items)) throw new Error(`Unexpected GitHub list response for ${endpoint}`);
    rows.push(...items);
    const more =
      response.total_count === undefined
        ? items.length === 100
        : response.total_count > rows.length;
    if (rows.length >= limit || !more || !items.length) {
      return { rows: rows.slice(0, limit), truncated: more || rows.length > limit };
    }
  }
}

async function mapConcurrent(values, operation) {
  const results = new Array(values.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(6, values.length) }, async () => {
      while (next < values.length) {
        const index = next++;
        results[index] = await operation(values[index], index);
      }
    }),
  );
  return results;
}

function runRecord(run, branch) {
  return {
    id: run.id,
    url: run.html_url,
    sha: run.head_sha,
    attempt: run.run_attempt,
    main: run.event === "push" && run.head_branch === branch,
    conclusion: run.conclusion,
    createdAt: Date.parse(run.created_at),
  };
}

async function failedJobs(get, run, attempt) {
  const { rows: jobs, truncated } = await list(
    get,
    `/actions/runs/${run.id}/attempts/${attempt}/jobs`,
    "jobs",
  );
  if (truncated) throw new Error("Incomplete job listing");
  const failures = jobs.filter(failedRun);
  // The required Check job repeats failures of component jobs.
  return failures.length > 1 ? failures.filter((job) => job.name !== "Check") : failures;
}

const failureSteps = (job) => job.steps?.filter(failedRun).map((step) => step.name) ?? [];

function createArtifactReader(get, repo, run) {
  let listing;
  const reports = new Map();

  async function artifacts() {
    listing ??= list(get, `/actions/runs/${run.id}/artifacts`, "artifacts");
    const { rows, truncated } = await listing;
    if (truncated) throw new Error("Incomplete artifact listing");
    return rows;
  }

  async function download(artifact) {
    if (artifact.expired) return { unknown: "expired-test-case-artifact" };
    if (artifact.size_in_bytes > archiveLimit) return { unknown: "oversized-test-case-artifact" };
    try {
      const zip = await get(`/actions/artifacts/${artifact.id}/zip`, {}, true);
      const context = { repo, run, artifact };
      const report = parseCaseArtifact(zip, context);
      if (artifact.job !== "test_server" || !report.needsFreshProof) return report;
      // A server rollout may have replayed cached reports. Prove fresh
      // execution using this exact attempt and shard's producer records.
      const prefix = `server-timings-a${artifact.attempt}-s${artifact.shard + 1}-of-`;
      const timing = (await artifacts()).find((item) => item.name.startsWith(prefix));
      if (!timing || timing.expired || timing.size_in_bytes > archiveLimit) return report;
      try {
        const bytes = await get(`/actions/artifacts/${timing.id}/zip`, {}, true);
        const entries = readArtifactEntries(bytes, ["server-result-cache.json"]);
        const proof = JSON.parse(entries.get("server-result-cache.json") ?? "null");
        return parseCaseArtifact(zip, { ...context, laterExecution: proof });
      } catch {
        return report;
      }
    } catch {
      return { unknown: "unreadable-test-case-artifact" };
    }
  }

  return {
    async list() {
      return (await artifacts()).map(parseArtifactName).filter(Boolean);
    },
    read(artifact) {
      if (!reports.has(artifact.id)) reports.set(artifact.id, download(artifact));
      return reports.get(artifact.id);
    },
  };
}

function artifactMatchesJob(artifact, job, attempt) {
  const match = /^(.*?)(?: (\d+))?$/.exec(job.name);
  const name = match[1].toLowerCase().replaceAll(/[^\w-]+/g, "_");
  const shard = match[2] === undefined ? 0 : Number(match[2]) - 1;
  return artifact.attempt === attempt && artifact.job === name && artifact.shard === shard;
}

async function findRecovery(failure, reader, { sameRun, changedFiles, headSha }) {
  if (!sameRun && (!changedFiles || changedFiles.has(failure.file))) return null;
  const artifacts = await reader.list().catch(() => []);
  const candidates = artifacts
    .filter(
      (artifact) =>
        artifact.job === failure.job && (!sameRun || artifact.attempt > failure.attempt),
    )
    .sort(
      (a, b) =>
        (sameRun ? a.attempt - b.attempt : b.attempt - a.attempt) ||
        Number(b.shard === failure.shard) - Number(a.shard === failure.shard),
    );
  for (const artifact of candidates) {
    const report = await reader.read(artifact);
    if (report.unknown || (!sameRun && report.sha !== headSha)) continue;
    const recovery = recoverCase(failure, [report], { sameRun, changedFiles });
    if (recovery) return recovery;
  }
  return null;
}

async function inspectRun(get, repo, run, adjacent) {
  const failures = [];
  const jobsWithoutCases = [];
  if (!run.conclusion || (run.attempt === 1 && !failedRun(run)))
    return { failures, jobsWithoutCases };

  const reader = createArtifactReader(get, repo, run);
  for (let attempt = 1; attempt <= run.attempt; attempt += 1) {
    if (attempt === run.attempt && !failedRun(run)) break;
    const url = `${run.url}/attempts/${attempt}`;
    let jobs;
    try {
      jobs = await failedJobs(get, run, attempt);
    } catch {
      jobsWithoutCases.push({ runId: run.id, attempt, url, reason: "job-evidence-unavailable" });
      continue;
    }
    if (!jobs.length && attempt === run.attempt && failedRun(run)) {
      jobsWithoutCases.push({ runId: run.id, attempt, url, reason: "no-failed-job-evidence" });
    }
    for (const job of jobs) {
      const artifacts = await reader.list().catch(() => null);
      const artifact = artifacts?.find((item) => artifactMatchesJob(item, job, attempt));
      const report = artifact ? await reader.read(artifact) : null;
      if (report?.failed?.length) {
        failures.push(...report.failed);
      } else {
        jobsWithoutCases.push({
          runId: run.id,
          attempt,
          job: job.name,
          url: job.html_url ?? url,
          steps: failureSteps(job),
          reason:
            report?.unknown ??
            (!artifacts
              ? "artifact-list-unavailable"
              : artifact
                ? "no-failed-test-cases"
                : "missing-test-case-artifact"),
        });
      }
    }
  }

  const adjacentReader = adjacent && createArtifactReader(get, repo, adjacent);
  const comparisons = new Map();
  for (const failure of failures) {
    failure.recovery = await findRecovery(failure, reader, { sameRun: true });
    if (failure.recovery || !adjacentReader) continue;
    if (!comparisons.has(failure.sha)) {
      const comparison = get(`/compare/${failure.sha}...${adjacent.sha}`, { per_page: 1 })
        .then(unchangedFilesEvidence)
        .catch(() => null);
      comparisons.set(failure.sha, comparison);
    }
    failure.recovery = await findRecovery(failure, adjacentReader, {
      sameRun: false,
      headSha: adjacent.sha,
      changedFiles: await comparisons.get(failure.sha),
    });
  }
  return { failures, jobsWithoutCases };
}

async function scheduledWorkflow(get, workflow, branch, branchSha, since, now) {
  const base = {
    workflow: workflow.name,
    path: workflow.path,
    url: workflow.html_url,
    trackingKey: trackingKeyFor("schedule", workflow.path),
  };
  try {
    const path = workflow.path.split("/").map(segment).join("/");
    const source = await get(`/contents/${path}`, { ref: branchSha }).catch((error) => {
      // Actions can still list workflows whose files were removed from the default branch.
      if (/\bHTTP 404\b/.test(error.stderr ?? "")) return null;
      throw error;
    });
    if (!source) return null;
    if (source.encoding !== "base64") throw new Error("Workflow YAML content is unavailable");
    const rules = workflowSchedules(Buffer.from(source.content, "base64").toString("utf8"));
    if (!rules.length) return null;

    const [listing, changes] = await Promise.all([
      list(get, `/actions/workflows/${workflow.id}/runs`, "workflow_runs", {
        branch,
        event: "schedule",
        created: `>=${new Date(since).toISOString()}`,
      }),
      get("/commits", { sha: branchSha, path: workflow.path, per_page: 1 }).catch(() => null),
    ]);
    const runs = listing.rows.map((run) => ({ ...runRecord(run, branch), reasons: [] }));
    // The API supplies job and failed-step names without fetching unbounded logs.
    for (const run of runs) {
      if (!failedRun(run)) break;
      const jobs = await failedJobs(get, run, run.attempt).catch(() => []);
      run.reasons = jobs.flatMap((job) => {
        const [step] = failureSteps(job);
        return step ? [`${job.name} / ${step}`] : [];
      });
    }
    // Apply today's cron only where the default-branch workflow file is known unchanged.
    const changedAt = Date.parse(changes?.[0]?.commit?.committer?.date);
    const scheduleSince = Math.max(since, changedAt, Date.parse(workflow.created_at));
    const expected = Number.isFinite(scheduleSince)
      ? expectedSchedule(rules, scheduleSince, now)
      : [];
    const result = classifySchedule({
      runs,
      expected,
      now,
      missingKnown: !listing.truncated && Number.isFinite(scheduleSince),
    });
    return {
      ...base,
      ...result,
      rules,
      latestRun: runs[0]?.url ?? null,
      scheduleSince: Number.isFinite(scheduleSince) ? new Date(scheduleSince).toISOString() : null,
    };
  } catch (error) {
    // Keep output structured while a workflow or its schedule cannot be inspected.
    return {
      ...base,
      status: "unknown",
      reason: error.stderr ? "workflow-evidence-unavailable" : error.message,
    };
  }
}

async function attachTracking(get, verdicts) {
  if (!verdicts.length) return "complete";
  const { rows: issues, truncated: issueLimit } = await list(get, "/issues", null, {
    labels: "ci-flake",
    state: "open",
  }).catch((error) => {
    if (/label.*(not found|does not exist)/i.test(error.stderr ?? ""))
      return { rows: [], truncated: false };
    return { rows: [], truncated: true };
  });
  const trackedIssues = issues.filter((issue) => !issue.pull_request);
  const { rows: pulls, truncated: pullLimit } = trackedIssues.length
    ? await list(get, "/pulls", null, { state: "open" }).catch(() => ({
        rows: [],
        truncated: true,
      }))
    : { rows: [], truncated: false };
  for (const verdict of verdicts)
    Object.assign(verdict, trackingFor(verdict.trackingKey, trackedIssues, pulls));
  return issueLimit || pullLimit ? "partial" : "complete";
}

export async function runCensus(options, { get = github(options.repo), now = Date.now() } = {}) {
  const since = now - options.days * day;
  const { default_branch: branch } = await get("");
  const [listing, workflows, head] = await Promise.all([
    list(
      get,
      `/actions/workflows/${segment(options.workflow)}/runs`,
      "workflow_runs",
      {
        created: `>=${new Date(since).toISOString()}`,
      },
      options.maxRuns,
    ),
    list(get, "/actions/workflows", "workflows"),
    get(`/branches/${segment(branch)}`),
  ]);
  const runs = listing.rows.map((run) => runRecord(run, branch));
  const mainRuns = runs.filter((run) => run.main);
  const adjacentMain = new Map(mainRuns.slice(1).map((run, index) => [run.id, mainRuns[index]]));
  const cases = await mapConcurrent(runs, (run) => {
    const adjacent = adjacentMain.get(run.id);
    return inspectRun(get, options.repo, run, adjacent?.conclusion === "success" ? adjacent : null);
  });
  const testVerdicts = classifyTests(
    cases.flatMap((result) => result.failures),
    runs,
    cases.flatMap((result) => result.jobsWithoutCases),
  );
  const schedules = (
    await mapConcurrent(
      workflows.rows.filter((item) => item.state === "active"),
      (workflow) => scheduledWorkflow(get, workflow, branch, head.commit.sha, since, now),
    )
  )
    .filter(Boolean)
    .sort((a, b) => a.path.localeCompare(b.path));
  const tests = testVerdicts.tests.filter((test) => test.status !== "unknown");
  const unknown = testVerdicts.tests.filter((test) => test.status === "unknown");
  const examples = unknown.slice(0, 10);
  const tracking = await attachTracking(get, [...tests, ...examples, ...schedules]);
  return {
    repo: options.repo,
    workflow: options.workflow,
    branch,
    since: new Date(since).toISOString(),
    until: new Date(now).toISOString(),
    runs: {
      inspected: runs.length,
      truncated: listing.truncated,
      oldest: runs.length ? new Date(runs.at(-1).createdAt).toISOString() : null,
    },
    tests,
    unknownTests: { count: unknown.length, examples },
    infrastructure: testVerdicts.infrastructure,
    schedules,
    workflowListingTruncated: workflows.truncated,
    tracking,
  };
}

if (import.meta.main) {
  try {
    const options = censusOptions(process.argv.slice(2));
    console.log(options.help ? usage : JSON.stringify(await runCensus(options)));
  } catch (error) {
    console.error(`flake-census: ${error.stderr?.trim() || error.message}`);
    process.exitCode = 1;
  }
}
