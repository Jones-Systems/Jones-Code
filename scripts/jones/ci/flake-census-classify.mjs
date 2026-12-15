import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";

export const hour = 60 * 60 * 1000;

export function normalizeSignature(message) {
  return (
    NodeUtil.stripVTControlCharacters(message ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
      ?.replace(/\/home\/runner\/work\/[^/]+\/[^/]+\//g, "<repo>/")
      .replace(/\b(?:localhost|127\.0\.0\.1):\d+\b/g, "<loopback>:<port>")
      .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, "<uuid>")
      .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)(?=\b|$)/g, "<duration>")
      .replace(/(:\d+){2}(?=\b|$)/g, ":<line>:<column>")
      .replace(/\s+/g, " ")
      .slice(0, 300) ?? "Unknown test failure"
  );
}

const caseKey = ({ file, testName }) => JSON.stringify([file, testName]);
export const trackingKeyFor = (...fields) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex");

export function classifyTests(failures, runs, jobsWithoutCases) {
  const groups = new Map();
  for (const failure of failures) {
    const { file, testName, signature } = failure;
    const trackingKey = trackingKeyFor("test", file, testName, signature);
    let group = groups.get(trackingKey);
    if (!group) {
      group = { file, testName, signature, trackingKey, occurrences: new Map() };
      groups.set(trackingKey, group);
    }
    const key = JSON.stringify([failure.runId, failure.sha]);
    const previous = group.occurrences.get(key);
    // Prefer positive evidence when the same failure recurred within the run.
    if (!previous?.recovery || failure.recovery?.type === "same-sha") {
      group.occurrences.set(key, failure);
    }
  }

  const tests = [...groups.values()].map(({ occurrences, ...group }) => {
    const events = [...occurrences.values()];
    const independent = (a, b) => a.runId !== b.runId && a.sha !== b.sha;
    const strong = events.filter((event) => event.recovery);
    const confirmed =
      group.signature !== "Unknown test failure" &&
      strong.some((a) =>
        events.some(
          (b) =>
            independent(a, b) &&
            (a.recovery.type === "same-sha" || (a.main && a.recovery.type === "adjacent-main")),
        ),
      );
    const runCount = new Set(events.map((event) => event.runId)).size;
    const shaCount = new Set(events.map((event) => event.sha)).size;
    return {
      ...group,
      status: confirmed
        ? "confirmed"
        : group.signature !== "Unknown test failure" &&
            (strong.length || (runCount > 1 && shaCount === 1))
          ? "watch"
          : "unknown",
      runCount,
      shaCount,
      strongEvents: strong.length,
      occurrences: events.map(({ runId, sha, main, attempt, url, recovery }) => ({
        runId,
        sha,
        main,
        attempt,
        url,
        recovery,
      })),
    };
  });
  const statusOrder = { confirmed: 0, watch: 1, unknown: 2 };
  tests.sort(
    (a, b) =>
      statusOrder[a.status] - statusOrder[b.status] || a.trackingKey.localeCompare(b.trackingKey),
  );

  const completed = runs.filter((run) => run.conclusion);
  const reruns = completed.filter((run) => run.attempt > 1).length;
  const rerunRate = completed.length ? reruns / completed.length : null;
  const rateAlert =
    completed.length >= 60 &&
    reruns * 10 >= completed.length &&
    !tests.some((test) => test.status === "confirmed");
  return {
    tests,
    infrastructure: {
      status: rateAlert || jobsWithoutCases.length ? "alert" : "clear",
      completedRuns: completed.length,
      sameCommitReruns: reruns,
      rerunRate,
      rateAlert,
      jobsWithoutCases,
    },
  };
}

export function recoverCase(failure, reports, { sameRun, changedFiles }) {
  if (!sameRun && (!failure.main || !changedFiles || changedFiles.has(failure.file))) return null;
  const key = caseKey(failure);
  const later = reports
    .filter(
      (report) =>
        report.job === failure.job &&
        (sameRun
          ? report.runId === failure.runId &&
            report.attempt > failure.attempt &&
            report.sha === failure.sha
          : report.runId !== failure.runId),
    )
    .sort((a, b) => (sameRun ? a.attempt - b.attempt : b.attempt - a.attempt));
  for (const report of later) {
    if (report.passed.has(key)) {
      return {
        type: sameRun ? "same-sha" : "adjacent-main",
        runId: report.runId,
        attempt: report.attempt,
        sha: report.sha,
        url: report.url,
      };
    }
  }
  return null;
}

export function classifySchedule({ runs, expected, now, missingKnown = true }) {
  const latest = [...runs].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
  const failed = (run) =>
    ["failure", "timed_out", "startup_failure", "action_required"].includes(run.conclusion);
  const repeatedFailures = [];
  for (const reason of latest[0]?.reasons ?? []) {
    const end = latest.findIndex((run) => !failed(run) || !run.reasons.includes(reason));
    const evidence = end === -1 ? latest : latest.slice(0, end);
    if (evidence.length >= 2) {
      repeatedFailures.push({ reason, runs: evidence.map(({ id, url }) => ({ id, url })) });
    }
  }

  // GitHub does not report the cron entry that produced a run. Attribute each
  // arrival to its most recent eligible slot and use each slot at most once.
  const observed = new Set();
  let slot = -1;
  for (const run of [...latest].reverse()) {
    while (expected[slot + 1] <= run.createdAt) slot += 1;
    if (slot >= 0 && expected[slot] >= run.createdAt - 24 * hour) observed.add(slot);
  }
  const missing = expected.filter((time, index) => time <= now - 6 * hour && !observed.has(index));
  const missingCount = missingKnown ? missing.length : null;
  const broken = repeatedFailures.length > 0 || (missingCount ?? 0) >= 2;
  const recentFailureWithoutReason = latest
    .slice(0, 2)
    .some((run) => failed(run) && !run.reasons.length);
  return {
    status: broken ? "broken" : !missingKnown || recentFailureWithoutReason ? "unknown" : "clear",
    repeatedFailures,
    missingCount,
    missingSince: missingKnown && missing.length ? new Date(missing[0]).toISOString() : null,
  };
}

export function trackingFor(trackingKey, issues, pulls) {
  const marker = `<!-- ci-flake: ${trackingKey} -->`;
  const matches = issues.filter((issue) => issue.body?.includes(marker));
  const numbers = new Set(matches.map((issue) => issue.number));
  return {
    alreadyTracked: matches.length > 0,
    issues: matches.map((issue) => issue.html_url),
    pullRequests: pulls
      .filter((pull) =>
        [...(pull.body ?? "").matchAll(/\bfixes\s+#(\d+)\b/gi)].some((match) =>
          numbers.has(Number(match[1])),
        ),
      )
      .map((pull) => pull.html_url),
  };
}
