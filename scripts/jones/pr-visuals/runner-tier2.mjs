import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { buildCompareHtml } from "./compare-html.mjs";
import { checkLaptopGuard, exportRevisionTree } from "./export-tree.mjs";
import {
  buildManifest,
  computeFileSha256,
  computeManifestDigest,
  serializeManifest,
} from "./manifest.mjs";
import { prepareMp4Recording } from "./video.mjs";

const TIER = "tier2-full-e2e";
const PROOF_MODES = Object.freeze(["diff", "bug-proof"]);
const VIDEO_SIDES = Object.freeze(["before", "after"]);
const REPORT_SCHEMA_VERSION = "report-1";
const SCRATCH_PREFIX = "jones-pr-visuals-tier2-";
const SCRATCH_MARKER = ".jones-pr-visuals-tier2-owner";
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
// An all-zero id is never a commit, so exportRevisionTree takes its working-tree copy.
const NOT_A_COMMIT = "0".repeat(40);
const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const DEFAULT_THEME = "default";
const TAIL_LIMIT = 16_384;
const LOG_TAIL_LINES = 25;
const MESSAGE_LIMIT = 500;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const BROWSER_INSTALL_TIMEOUT_MS = 10 * 60_000;
const E2E_TIMEOUT_MS = 30 * 60_000;
const GIT_TIMEOUT_MS = 120_000;
const PARITY_FIELDS = ["chromiumVersion", "dpr", "locale", "timezone"];
const CLEAN_CLEANUP_STATUSES = new Set([
  "completed",
  "complete",
  "passed",
  "ok",
  "succeeded",
  "success",
  "clean",
  "finished",
]);

const TIER2_COVERAGE_LIMITS = Object.freeze([
  "Tier 2 drives the full app, a real server and web client, with a Playwright e2e scenario on each revision. Only the states the scenario screenshots are covered.",
  "Both revisions ran one after the other on one machine with one e2e runner, so their pixels compare. The desktop shell, native clients and live provider output are not covered.",
  "Seed data comes from the scenario, so layout and copy are real but production data and timing are not.",
]);

export class Tier2CaptureError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "Tier2CaptureError";
    this.code = options.code ?? "TIER2_CAPTURE_FAILED";
    if (options.diagnostics !== undefined) this.diagnostics = options.diagnostics;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function truncate(text, limit = MESSAGE_LIMIT) {
  const collapsed = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}...` : collapsed;
}

function appendTail(current, text) {
  const next = current + text;
  return next.length > TAIL_LIMIT ? next.slice(next.length - TAIL_LIMIT) : next;
}

function stdoutOf(result) {
  if (typeof result === "string") return result;
  if (Buffer.isBuffer(result)) return result.toString("utf8");
  const stdout = result?.stdout;
  if (typeof stdout === "string") return stdout;
  return Buffer.isBuffer(stdout) ? stdout.toString("utf8") : "";
}

function gitEnvironment(env) {
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}

function defaultExecFile(command, args, options = {}) {
  const { cwd, env, timeout, mirror = false } = options;
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout = appendTail(stdout, chunk.toString("utf8"));
      if (mirror) process.stderr.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = appendTail(stderr, chunk.toString("utf8"));
      if (mirror) process.stderr.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const reason = signal ? `signal ${signal}` : `exit code ${code}`;
      const error = new Error(`${command} ${args.join(" ")} failed (${reason}).\n${stderr}`);
      error.code = code;
      error.signal = signal;
      error.stdout = stdout;
      error.stderr = stderr;
      reject(error);
    });
  });
}

function normalizeHostArchitecture(machine) {
  const aliases = { x86_64: "x64", aarch64: "arm64" };
  return aliases[machine] ?? machine;
}

function describeHost() {
  return { os: NodeOS.type().toLowerCase(), arch: normalizeHostArchitecture(NodeOS.machine()) };
}

async function lstatOrNull(target) {
  try {
    return await NodeFSP.lstat(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function posixRelative(from, to) {
  return NodePath.relative(from, to).split(NodePath.sep).join("/");
}

function isInside(root, target) {
  const prefix = root.endsWith(NodePath.sep) ? root : root + NodePath.sep;
  return target !== root && target.startsWith(prefix);
}

function readString(...candidates) {
  return candidates.find((value) => typeof value === "string" && value.length > 0);
}

function parseJsonText(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Tier2CaptureError("The e2e report is not valid JSON.", {
      code: "REPORT_MALFORMED",
      cause: error,
    });
  }
}

function normalizeFilePath(value) {
  return String(value).replaceAll("\\", "/").replace(/^\.\//, "");
}

function filesMatch(candidate, expected) {
  const left = normalizeFilePath(candidate);
  const right = normalizeFilePath(expected);
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

function resultFiles(result) {
  return [
    result.file,
    result.testFile,
    result.path,
    result.location?.file,
    result.test?.file,
    result.source?.file,
  ].filter((value) => typeof value === "string" && value.length > 0);
}

function resultTarget(result) {
  const target = result.target;
  return readString(isRecord(target) ? target.name : target, result.targetName);
}

function isExecuted(result) {
  return Array.isArray(result.attempts) && result.attempts.length > 0;
}

function selectCandidateResults(results, { expectedFile, expectedTarget }) {
  if (expectedFile === undefined) return results.filter((result) => isExecuted(result));
  return results.filter((result) => {
    const files = resultFiles(result);
    const target = resultTarget(result);
    if (target !== undefined && expectedTarget !== undefined && target !== expectedTarget) {
      return false;
    }
    // A result that names no file can only be picked out by having run.
    if (files.length === 0) return isExecuted(result);
    return files.some((file) => filesMatch(file, expectedFile));
  });
}

function normalizeArtifact(raw) {
  if (!isRecord(raw)) return null;
  const rawHash = typeof raw.sha256 === "string" ? raw.sha256.replace(/^sha256:/i, "") : "";
  const sha256 = SHA256_PATTERN.test(rawHash.toLowerCase()) ? rawHash.toLowerCase() : undefined;
  const rawSize = raw.size ?? raw.bytes;
  return {
    id: readString(raw.id, raw.artifactId) ?? null,
    kind: typeof raw.kind === "string" ? raw.kind : "",
    path: typeof raw.path === "string" && raw.path.length > 0 ? raw.path : null,
    sha256,
    size: Number.isSafeInteger(rawSize) && rawSize >= 0 ? rawSize : undefined,
    mediaType: readString(raw.mediaType, raw.contentType, raw.mimeType),
  };
}

function locateArtifact(resultsDir, artifact, description) {
  if (artifact.path === null || artifact.path.includes("\0")) {
    throw new Tier2CaptureError(`The e2e report gives ${description} no usable path.`, {
      code: "REPORT_ARTIFACT_PATH",
    });
  }
  const root = NodePath.resolve(resultsDir);
  const resolvedPath = NodePath.resolve(root, artifact.path);
  if (!isInside(root, resolvedPath)) {
    throw new Tier2CaptureError(`The path of ${description} escapes the e2e results directory.`, {
      code: "REPORT_ARTIFACT_ESCAPES",
    });
  }
  return { resolvedPath, relativePath: posixRelative(root, resolvedPath) };
}

function describeArtifact(artifact, location, mediaType) {
  return {
    relativePath: location.relativePath,
    resolvedPath: location.resolvedPath,
    ...(artifact.sha256 === undefined ? {} : { sha256: artifact.sha256 }),
    ...(artifact.size === undefined ? {} : { size: artifact.size }),
    mediaType: artifact.mediaType ?? mediaType,
  };
}

function stepArtifactIds(step) {
  const raw = Array.isArray(step.artifacts)
    ? step.artifacts
    : Array.isArray(step.artifactIds)
      ? step.artifactIds
      : [];
  return raw
    .map((entry) => (isRecord(entry) ? readString(entry.id, entry.artifactId) : entry))
    .filter((id) => typeof id === "string");
}

function readError(raw) {
  if (!isRecord(raw)) return null;
  return {
    code: typeof raw.code === "string" && raw.code.length > 0 ? raw.code : "UNKNOWN",
    message: typeof raw.message === "string" ? raw.message : "",
  };
}

function readCleanupStatus(...sources) {
  for (const source of sources) {
    if (typeof source === "string" && source.length > 0) return source;
    if (!isRecord(source)) continue;
    if (typeof source.status === "string" && source.status.length > 0) return source.status;
    for (const key of ["completed", "ok", "succeeded"]) {
      if (typeof source[key] === "boolean") return source[key] ? "completed" : "failed";
    }
  }
  return null;
}

function readEnvironment(report) {
  const raw = report.environment ?? report.run?.environment ?? report.run?.env;
  if (!isRecord(raw)) return {};
  const browser = isRecord(raw.browser) ? raw.browser : {};
  const dpr = [raw.dpr, raw.deviceScaleFactor].find(
    (value) => typeof value === "number" && Number.isFinite(value) && value > 0,
  );
  const viewport =
    isRecord(raw.viewport) &&
    Number.isInteger(raw.viewport.width) &&
    Number.isInteger(raw.viewport.height) &&
    raw.viewport.width > 0 &&
    raw.viewport.height > 0
      ? { width: raw.viewport.width, height: raw.viewport.height }
      : undefined;
  const fields = {
    os: readString(raw.os, raw.platform),
    arch: readString(raw.arch),
    chromiumVersion: readString(raw.chromiumVersion, raw.browserVersion, browser.version),
    dpr,
    locale: readString(raw.locale),
    timezone: readString(raw.timezone, raw.timezoneId),
    viewport,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function redactStepLabel(label) {
  if (typeof label !== "string") return undefined;
  return label.includes("token=") ? "<pairing link>" : label;
}

/**
 * Reads the parts of an e2e `report-1` report that a visual capture needs:
 * the one attempt's status, error, cleanup, the labeled screenshots its passed
 * `app.screenshot` steps took, and its video segments in recorded order.
 * Automatic failure screenshots are linked to no passed step, so they stay out.
 */
export function parseE2eReport(reportJson, options = {}) {
  const { resultsDir, expectedFile, expectedTarget = "web" } = options;
  if (typeof resultsDir !== "string" || resultsDir.length === 0) {
    throw new TypeError("parseE2eReport needs resultsDir.");
  }
  const report = typeof reportJson === "string" ? parseJsonText(reportJson) : reportJson;
  if (!isRecord(report)) {
    throw new Tier2CaptureError("The e2e report is not a JSON object.", {
      code: "REPORT_MALFORMED",
    });
  }
  if (report.schemaVersion !== REPORT_SCHEMA_VERSION) {
    throw new Tier2CaptureError(
      `The e2e report schemaVersion is ${JSON.stringify(report.schemaVersion)}, not ${REPORT_SCHEMA_VERSION}.`,
      { code: "REPORT_SCHEMA_UNSUPPORTED" },
    );
  }
  const results = report.run?.results ?? report.results;
  if (!Array.isArray(results)) {
    throw new Tier2CaptureError("The e2e report has no results list.", {
      code: "REPORT_MALFORMED",
    });
  }

  const candidates = selectCandidateResults(results.filter(isRecord), {
    expectedFile,
    expectedTarget,
  });
  if (candidates.length === 0) {
    throw new Tier2CaptureError(
      `The e2e report has no result for ${expectedFile ?? "the scenario"} on ${expectedTarget}.`,
      { code: "REPORT_NO_RESULT" },
    );
  }
  if (candidates.length > 1) {
    throw new Tier2CaptureError(
      `The e2e report has ${candidates.length} results for ${expectedFile ?? "the scenario"}; a capture needs exactly one test.`,
      { code: "REPORT_MULTIPLE_RESULTS" },
    );
  }
  const [result] = candidates;
  if (!isExecuted(result)) {
    throw new Tier2CaptureError(
      "The e2e report's result has no attempt, so the test did not run.",
      { code: "REPORT_NO_ATTEMPT" },
    );
  }
  if (result.attempts.length !== 1) {
    throw new Tier2CaptureError(
      `The e2e result has ${result.attempts.length} attempts; a capture runs with no retries.`,
      { code: "REPORT_MULTIPLE_ATTEMPTS" },
    );
  }
  const [attempt] = result.attempts;
  if (!isRecord(attempt) || typeof attempt.status !== "string" || attempt.status.length === 0) {
    throw new Tier2CaptureError("The e2e attempt has no status, so it did not complete.", {
      code: "REPORT_ATTEMPT_INCOMPLETE",
    });
  }

  const artifacts = (Array.isArray(attempt.artifacts) ? attempt.artifacts : [])
    .map(normalizeArtifact)
    .filter((artifact) => artifact !== null);
  const artifactsById = new Map(
    artifacts.filter((artifact) => artifact.id !== null).map((artifact) => [artifact.id, artifact]),
  );
  const steps = (Array.isArray(attempt.steps) ? attempt.steps : []).filter(isRecord);

  const screenshots = [];
  for (const [index, step] of steps.entries()) {
    if (step.api !== "app.screenshot" || step.status !== "passed") continue;
    const label = typeof step.label === "string" ? step.label.trim() : "";
    if (label === "") {
      throw new Tier2CaptureError(
        `Screenshot step ${index} has no label, so it cannot be paired across revisions.`,
        { code: "REPORT_SCREENSHOT_UNLABELED" },
      );
    }
    const linked = stepArtifactIds(step)
      .map((id) => artifactsById.get(id))
      .filter(
        (artifact) =>
          artifact !== undefined &&
          (artifact.kind === "screenshot" || NodePath.extname(artifact.path ?? "") === ".png"),
      );
    if (linked.length !== 1) {
      throw new Tier2CaptureError(
        `The screenshot "${label}" links ${linked.length} screenshot artifacts instead of one.`,
        { code: "REPORT_SCREENSHOT_ARTIFACT" },
      );
    }
    const [artifact] = linked;
    const location = locateArtifact(resultsDir, artifact, `the screenshot "${label}"`);
    screenshots.push({ label, ...describeArtifact(artifact, location, "image/png") });
  }

  const videos = [];
  for (const artifact of artifacts) {
    const extension = NodePath.extname(artifact.path ?? "").toLowerCase();
    if (artifact.kind !== "video" && extension !== ".webm" && extension !== ".mp4") continue;
    const location = locateArtifact(resultsDir, artifact, "a video segment");
    videos.push(
      describeArtifact(artifact, location, extension === ".mp4" ? "video/mp4" : "video/webm"),
    );
  }

  const failedStep = steps.find((step) => step.status === "failed");
  const cleanupStatus = readCleanupStatus(
    attempt.cleanup,
    attempt.cleanupStatus,
    result.cleanup,
    result.cleanupStatus,
    report.run?.cleanup,
    report.cleanup,
  );
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    title: Array.isArray(result.titlePath)
      ? result.titlePath.join(" > ")
      : (readString(result.title) ?? ""),
    status: attempt.status,
    error: readError(attempt.error),
    expectedFailure: Boolean(attempt.expectedFailure ?? result.expectedFailure ?? false),
    cleanupStatus,
    // A version that reports no cleanup state gives no evidence of a problem to act on.
    cleanupComplete: cleanupStatus === null || CLEAN_CLEANUP_STATUSES.has(cleanupStatus),
    failedStep:
      failedStep === undefined
        ? null
        : { api: readString(failedStep.api) ?? "", label: redactStepLabel(failedStep.label) ?? "" },
    screenshots,
    videos,
    environment: readEnvironment(report),
    resultsDir: NodePath.resolve(resultsDir),
  };
}

function rejection(code, reason) {
  return { ok: false, code, reason };
}

function sideWord(side) {
  return side === "before" ? "base" : "head";
}

function describeOutcome(report) {
  return report.error === null
    ? `status ${report.status}`
    : `${report.error.code}: ${truncate(report.error.message, 200)}`;
}

function checkPassedCleanly(report, side) {
  const word = sideWord(side);
  const prefix = side === "before" ? "BASE" : "HEAD";
  if (report.expectedFailure) {
    return rejection(
      `${prefix}_EXPECTED_FAILURE`,
      `The scenario is marked as an expected failure on ${word}, which proves nothing.`,
    );
  }
  if (report.status === "skipped") {
    return rejection(`${prefix}_SKIPPED`, `The scenario was skipped on ${word}.`);
  }
  if (report.status !== "passed" || report.error !== null) {
    return rejection(
      `${prefix}_NOT_PASSED`,
      `The scenario did not pass on ${word} (${describeOutcome(report)}).`,
    );
  }
  if (!report.cleanupComplete) {
    return rejection(
      `${prefix}_CLEANUP_INCOMPLETE`,
      `The ${word} run's cleanup did not complete (${report.cleanupStatus}).`,
    );
  }
  return null;
}

function matchesExpectedAssertion(report, expected) {
  const needle = expected.trim();
  if (needle === "") return true;
  const haystacks = [
    report.error?.message,
    report.error?.code,
    report.failedStep?.label,
    report.failedStep?.api,
  ];
  return haystacks.some((text) => typeof text === "string" && text.includes(needle));
}

function checkFailedOnAssertion(report, expectedFailureAssertion) {
  if (report.expectedFailure) {
    return rejection(
      "BASE_EXPECTED_FAILURE",
      "The scenario is marked as an expected failure on base, which proves nothing.",
    );
  }
  if (report.status === "skipped") {
    return rejection("BASE_SKIPPED", "The scenario was skipped on base, so it proves nothing.");
  }
  if (report.status === "timedOut" || /TIMEOUT|TIMED_OUT/i.test(report.error?.code ?? "")) {
    return rejection("BASE_TIMED_OUT", "The scenario timed out on base before it could assert.");
  }
  if (report.status === "passed") {
    return rejection(
      "BASE_PASSED",
      "The scenario passes on base, so it does not reproduce the bug.",
    );
  }
  if (report.status !== "failed" || report.error?.code !== "ASSERTION_FAILED") {
    return rejection(
      "BASE_INFRASTRUCTURE_ERROR",
      `The scenario stopped on base without a failed assertion (${describeOutcome(report)}), so it does not show the bug.`,
    );
  }
  if (!report.cleanupComplete) {
    return rejection(
      "BASE_CLEANUP_INCOMPLETE",
      `The base run's cleanup did not complete (${report.cleanupStatus}).`,
    );
  }
  if (
    typeof expectedFailureAssertion === "string" &&
    !matchesExpectedAssertion(report, expectedFailureAssertion)
  ) {
    return rejection(
      "BASE_WRONG_ASSERTION",
      `The scenario failed on base, but not on the expected assertion "${expectedFailureAssertion}" (${describeOutcome(report)}).`,
    );
  }
  return null;
}

function duplicateLabels(labels) {
  const seen = new Set();
  const duplicates = new Set();
  for (const label of labels) {
    if (seen.has(label)) duplicates.add(label);
    seen.add(label);
  }
  return [...duplicates];
}

function listLabels(labels) {
  return labels.map((label) => `"${label}"`).join(", ");
}

function normalizeProofLabels(proofLabels) {
  if (!Array.isArray(proofLabels) || proofLabels.length === 0) return undefined;
  return [...new Set(proofLabels)];
}

/**
 * Decides whether two parsed reports qualify as visual evidence. A `diff`
 * needs both sides to pass with the same screenshots. A `bug-proof` needs the
 * base to fail on an assertion after taking the proof screenshots and the head
 * to pass and take them too. Anything else is rejected with a code and reason.
 */
export function evaluateTier2Outcome({
  mode,
  beforeReport,
  afterReport,
  expectedFailureAssertion,
  proofLabels,
} = {}) {
  if (!PROOF_MODES.includes(mode)) {
    throw new Tier2CaptureError(`mode must be one of ${PROOF_MODES.join(", ")}.`, {
      code: "TIER2_INVALID_MODE",
    });
  }
  if (!isRecord(beforeReport)) return rejection("BASE_REPORT_MISSING", "There is no base report.");
  if (!isRecord(afterReport)) return rejection("HEAD_REPORT_MISSING", "There is no head report.");

  const baseProblem =
    mode === "diff"
      ? checkPassedCleanly(beforeReport, "before")
      : checkFailedOnAssertion(beforeReport, expectedFailureAssertion);
  if (baseProblem !== null) return baseProblem;
  const headProblem = checkPassedCleanly(afterReport, "after");
  if (headProblem !== null) return headProblem;

  const beforeLabels = beforeReport.screenshots.map((shot) => shot.label);
  const afterLabels = afterReport.screenshots.map((shot) => shot.label);
  const duplicates = [...duplicateLabels(beforeLabels), ...duplicateLabels(afterLabels)];
  if (duplicates.length > 0) {
    return rejection(
      "DUPLICATE_LABELS",
      `Screenshot labels must be unique per run; repeated: ${listLabels([...new Set(duplicates)])}.`,
    );
  }
  const beforeSet = new Set(beforeLabels);
  const afterSet = new Set(afterLabels);
  const requestedProof = normalizeProofLabels(proofLabels);

  let proofSet;
  if (mode === "diff") {
    if (beforeLabels.length === 0 || afterLabels.length === 0) {
      return rejection("NO_SCREENSHOTS", "Both runs must take at least one app.screenshot.");
    }
    const onlyBefore = beforeLabels.filter((label) => !afterSet.has(label));
    const onlyAfter = afterLabels.filter((label) => !beforeSet.has(label));
    if (onlyBefore.length > 0 || onlyAfter.length > 0) {
      return rejection(
        "LABEL_MISMATCH",
        `The runs took different screenshots. Only on base: ${listLabels(onlyBefore) || "none"}. Only on head: ${listLabels(onlyAfter) || "none"}.`,
      );
    }
    proofSet = requestedProof ?? [];
  } else {
    proofSet = requestedProof ?? beforeLabels;
    if (proofSet.length === 0) {
      return rejection(
        "NO_PROOF_SCREENSHOTS",
        "The base run took no screenshot before the failing assertion, so there is nothing to compare.",
      );
    }
  }
  const missingOnBase = proofSet.filter((label) => !beforeSet.has(label));
  if (missingOnBase.length > 0) {
    return rejection(
      "PROOF_LABEL_MISSING_ON_BASE",
      `The base run did not take the proof screenshots ${listLabels(missingOnBase)} before it failed.`,
    );
  }
  const missingOnHead = proofSet.filter((label) => !afterSet.has(label));
  if (missingOnHead.length > 0) {
    return rejection(
      "PROOF_LABEL_MISSING_ON_HEAD",
      `The head run did not take the proof screenshots ${listLabels(missingOnHead)}.`,
    );
  }

  const pairedLabels = afterLabels.filter((label) => beforeSet.has(label));
  const baseOnlyLabels = beforeLabels.filter((label) => !afterSet.has(label));
  const headOnlyLabels = afterLabels.filter((label) => !beforeSet.has(label));
  const verdict =
    mode === "diff"
      ? {
          mode,
          passed: true,
          failsOnBase: false,
          passesOnHead: true,
          detail: `The scenario passes on both revisions and took ${pairedLabels.length} matching screenshot(s).`,
          baseStatus: beforeReport.status,
          headStatus: afterReport.status,
          proofLabels: proofSet,
          pairedLabels,
        }
      : {
          mode,
          passed: true,
          failsOnBase: true,
          passesOnHead: true,
          ...(typeof expectedFailureAssertion === "string" && expectedFailureAssertion.trim() !== ""
            ? { expectedAssertion: expectedFailureAssertion.trim() }
            : {}),
          detail: `The scenario fails on base (${describeOutcome(beforeReport)}) and passes on head. Proof screenshots: ${listLabels(proofSet)}.`,
          baseStatus: beforeReport.status,
          headStatus: afterReport.status,
          failingAssertion: {
            code: beforeReport.error.code,
            message: truncate(beforeReport.error.message),
            ...(beforeReport.failedStep === null ? {} : { step: beforeReport.failedStep }),
          },
          proofLabels: proofSet,
          pairedLabels,
        };
  return { ok: true, verdict, pairedLabels, baseOnlyLabels, headOnlyLabels };
}

function normalizeScenarioPath(scenario) {
  const fail = (reason) =>
    new Tier2CaptureError(`${JSON.stringify(scenario)} is not a usable scenario: ${reason}.`, {
      code: "TIER2_INVALID_SCENARIO",
    });
  if (typeof scenario !== "string" || scenario.length === 0) throw fail("it is empty");
  if (scenario.includes("\0") || scenario.includes("\\")) throw fail("it has unusual characters");
  const segments = scenario.replace(/^\.\//, "").split("/");
  if (scenario.startsWith("/") || segments.some((segment) => segment === ".." || segment === "")) {
    throw fail("it must be a path inside scripts/scenarios without traversal");
  }
  if (segments[0] === "scripts") segments.shift();
  if (segments[0] !== "scenarios" || segments.length < 2) {
    throw fail("it must live under scripts/scenarios");
  }
  const relative = segments.join("/");
  if (!relative.endsWith(".e2e.ts")) throw fail("it must be a .e2e.ts scenario file");
  return relative;
}

function validateCaptureOptions(options) {
  const { repoDir, mode, beforeSha, afterSha, cameraSha, outDir, videoSide } = options;
  if (typeof repoDir !== "string" || repoDir.length === 0) {
    throw new Tier2CaptureError("repoDir is required.", { code: "TIER2_INVALID_OPTIONS" });
  }
  if (typeof outDir !== "string" || outDir.length === 0) {
    throw new Tier2CaptureError("outDir is required.", { code: "TIER2_INVALID_OPTIONS" });
  }
  if (!PROOF_MODES.includes(mode)) {
    throw new Tier2CaptureError(`mode must be one of ${PROOF_MODES.join(", ")}.`, {
      code: "TIER2_INVALID_MODE",
    });
  }
  for (const [label, value] of [
    ["beforeSha", beforeSha],
    ["afterSha", afterSha],
  ]) {
    if (typeof value !== "string" || !FULL_SHA_PATTERN.test(value)) {
      throw new Tier2CaptureError(`${label} must be a full 40-character lowercase commit SHA.`, {
        code: "TIER2_INVALID_REVISION",
      });
    }
  }
  if (beforeSha === afterSha) {
    throw new Tier2CaptureError(
      "beforeSha and afterSha are the same commit; a Tier 2 capture compares two revisions.",
      { code: "TIER2_IDENTICAL_REVISIONS" },
    );
  }
  if (
    cameraSha !== undefined &&
    cameraSha !== "worktree" &&
    !(typeof cameraSha === "string" && FULL_SHA_PATTERN.test(cameraSha))
  ) {
    throw new Tier2CaptureError("cameraSha must be a full commit SHA or worktree.", {
      code: "TIER2_INVALID_REVISION",
    });
  }
  if (!VIDEO_SIDES.includes(videoSide)) {
    throw new Tier2CaptureError(`videoSide must be one of ${VIDEO_SIDES.join(", ")}.`, {
      code: "TIER2_INVALID_OPTIONS",
    });
  }
}

function laptopBlockedMessage({ scenarioRelative, beforeSha, afterSha }) {
  return [
    "Tier 2 PR visual capture runs the full app and headless Chromium and is blocked on this MacBook.",
    "Run it on a linked host (Mac mini first, then VPS or Test Server): use delegate_task with that host's target.environmentId and this command:",
    `  node scripts/jones/pr-visuals/cli.mjs capture-e2e --scenario scripts/${scenarioRelative} --before ${beforeSha} --after ${afterSha} --out <dir>`,
    "Or push the branch and let GitHub CI verify.",
  ].join("\n");
}

async function assertUsableOutDirectory(outDir) {
  const info = await lstatOrNull(outDir);
  if (info === null) return;
  if (!info.isDirectory() || (await NodeFSP.readdir(outDir)).length > 0) {
    throw new Tier2CaptureError(
      `The output directory ${outDir} already exists and is not empty. Choose another --out.`,
      { code: "TIER2_OUT_DIRECTORY_IN_USE" },
    );
  }
}

async function removeOwnedScratch(scratchRoot, ownerToken) {
  const marker = await NodeFSP.readFile(NodePath.join(scratchRoot, SCRATCH_MARKER), "utf8").catch(
    () => null,
  );
  if (marker !== ownerToken || !NodePath.basename(scratchRoot).startsWith(SCRATCH_PREFIX)) return;
  await NodeFSP.rm(scratchRoot, { recursive: true, force: true });
}

async function gitOutput(execFile, cwd, args, env) {
  const result = await execFile("git", ["-C", cwd, ...args], {
    env: gitEnvironment(env),
    timeout: GIT_TIMEOUT_MS,
  });
  return stdoutOf(result).trim();
}

async function resolveCamera({
  repoDir,
  afterSha,
  cameraSha,
  cameraSourceDir,
  scratchRoot,
  execFile,
  env,
  log,
}) {
  const directory = NodePath.join(scratchRoot, "camera");
  if (cameraSourceDir !== undefined || cameraSha === "worktree") {
    const source = NodePath.resolve(cameraSourceDir ?? repoDir);
    log(`Copying camera files from ${source}`);
    await exportRevisionTree({
      repoDir: source,
      sha: NOT_A_COMMIT,
      destDir: directory,
      workingTreeFallback: true,
    });
    const sha = await gitOutput(execFile, source, ["rev-parse", "--verify", "HEAD"], env).catch(
      () => null,
    );
    const status = await gitOutput(
      execFile,
      source,
      ["status", "--porcelain", "--untracked-files=all", "--", "scripts"],
      env,
    ).catch(() => null);
    return {
      dir: directory,
      source: "source-dir",
      sha: sha !== null && FULL_SHA_PATTERN.test(sha) ? sha : null,
      dirty: status === null || status.length > 0,
    };
  }
  const sha = cameraSha ?? afterSha;
  log(`Exporting camera files from ${sha.slice(0, 7)}`);
  await exportRevisionTree({ repoDir, sha, destDir: directory });
  return { dir: directory, source: "sha", sha, dirty: false };
}

async function runInstallStep(execFile, command, args, options, label) {
  try {
    await execFile(command, args, { ...options, mirror: true });
  } catch (error) {
    throw new Tier2CaptureError(`${label} failed: ${truncate(error?.message, 800)}`, {
      code: "TIER2_INSTALL_FAILED",
      cause: error,
    });
  }
}

async function prepareDependencies({ trees, cameraScripts, installDeps, execFile, env, log }) {
  if (!installDeps) {
    const targets = [
      ...trees.map((tree) => ({ name: tree.name, path: NodePath.join(tree.dir, "node_modules") })),
      { name: "camera e2e", path: NodePath.join(cameraScripts, "node_modules", ".bin", "e2e") },
    ];
    for (const target of targets) {
      if ((await lstatOrNull(target.path)) === null) {
        throw new Tier2CaptureError(
          `${target.path} is missing for the ${target.name} tree. Skipping the install only works when dependencies are already provisioned; omit --skip-install to run vp install --prefer-offline --frozen-lockfile.`,
          { code: "TIER2_DEPENDENCIES_MISSING" },
        );
      }
    }
    return;
  }
  for (const tree of trees) {
    log(`Installing dependencies for the ${tree.name} tree`);
    await runInstallStep(
      execFile,
      "vp",
      ["install", "--prefer-offline", "--frozen-lockfile"],
      { cwd: tree.dir, env, timeout: INSTALL_TIMEOUT_MS },
      `vp install (${tree.name})`,
    );
  }
  log("Provisioning Playwright Chromium for the camera");
  await runInstallStep(
    execFile,
    "node",
    ["node_modules/playwright-core/cli.js", "install", "chromium"],
    { cwd: cameraScripts, env, timeout: BROWSER_INSTALL_TIMEOUT_MS },
    "playwright install chromium",
  );
}

async function retainAppLog({ cameraScripts, diagnosticsDir, side }) {
  const logPath = NodePath.join(cameraScripts, ".e2e", "app.log");
  const text = await NodeFSP.readFile(logPath, "utf8").catch(() => null);
  if (text === null) return null;
  await NodeFSP.mkdir(diagnosticsDir, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(diagnosticsDir, `${side}-app.log`), text);
  // The camera's scripts directory serves both runs, so the next run needs a fresh log.
  await NodeFSP.rm(logPath, { force: true });
  return text.split("\n").slice(-LOG_TAIL_LINES).join("\n").trim();
}

function describeLogTail(tail) {
  return tail ? `\nLast app log lines:\n${tail}` : "";
}

async function runSide({
  side,
  appDir,
  cameraScripts,
  scenarioRelative,
  outRoot,
  diagnosticsDir,
  video,
  execFile,
  env,
  log,
}) {
  await NodeFSP.mkdir(outRoot, { recursive: true });
  const relativeOut = NodePath.relative(cameraScripts, outRoot);
  log(`Running ${scenarioRelative} against the ${side} app`);
  let execError = null;
  try {
    await execFile(
      "./node_modules/.bin/e2e",
      [
        "run",
        scenarioRelative,
        "--target",
        "web",
        "--workers",
        "1",
        "--retries",
        "0",
        "--output",
        relativeOut,
        `--video=${video ? "on" : "off"}`,
      ],
      {
        cwd: cameraScripts,
        env: { ...env, T3_SCENARIO_APP_DIR: appDir, E2E_TELEMETRY_DISABLED: "1" },
        timeout: E2E_TIMEOUT_MS,
        mirror: true,
      },
    );
  } catch (error) {
    execError = error;
  }
  const appLogTail = await retainAppLog({ cameraScripts, diagnosticsDir, side });
  const diagnostics = { side, appLogTail };
  if (execError !== null && execError?.code === "ENOENT") {
    throw new Tier2CaptureError(
      `Could not start ./node_modules/.bin/e2e in ${cameraScripts}. The camera dependencies are not installed.`,
      { code: "TIER2_E2E_NOT_FOUND", cause: execError, diagnostics },
    );
  }
  if (execError !== null && typeof execError?.code !== "number") {
    throw new Tier2CaptureError(
      `The e2e run for the ${side} app did not finish (${execError?.signal ?? truncate(execError?.message, 200)}).${describeLogTail(appLogTail)}`,
      { code: "TIER2_E2E_INTERRUPTED", cause: execError, diagnostics },
    );
  }
  const exitCode = execError === null ? 0 : execError.code;

  const reportText = await NodeFSP.readFile(NodePath.join(outRoot, "report.json"), "utf8").catch(
    () => null,
  );
  if (reportText === null) {
    throw new Tier2CaptureError(
      `The e2e run for the ${side} app wrote no report.json (exit code ${exitCode}). The app may not have started.${describeLogTail(appLogTail)}`,
      { code: "TIER2_NO_REPORT", diagnostics: { ...diagnostics, exitCode } },
    );
  }
  const resultsDir = NodePath.join(outRoot, "results");
  let report;
  try {
    report = parseE2eReport(reportText, {
      resultsDir,
      expectedFile: scenarioRelative,
      expectedTarget: "web",
    });
  } catch (error) {
    if (!(error instanceof Tier2CaptureError)) throw error;
    throw new Tier2CaptureError(`The ${side} e2e report is unusable: ${error.message}`, {
      code: error.code,
      cause: error,
      diagnostics: { ...diagnostics, exitCode },
    });
  }
  return { side, exitCode, report, resultsDir, appLogTail };
}

async function resolveRealFileInside(rootDir, filePath, description) {
  let realRoot;
  let realFile;
  try {
    realRoot = await NodeFSP.realpath(rootDir);
    realFile = await NodeFSP.realpath(filePath);
  } catch (error) {
    throw new Tier2CaptureError(`${description} is missing.`, {
      code: "TIER2_ARTIFACT_MISSING",
      cause: error,
    });
  }
  if (!isInside(realRoot, realFile)) {
    throw new Tier2CaptureError(`${description} resolves outside the directory it must stay in.`, {
      code: "TIER2_ARTIFACT_ESCAPES",
    });
  }
  const own = await NodeFSP.lstat(filePath);
  const info = await NodeFSP.lstat(realFile);
  if (own.isSymbolicLink() || !info.isFile()) {
    throw new Tier2CaptureError(`${description} is not a regular file.`, {
      code: "TIER2_ARTIFACT_NOT_FILE",
    });
  }
  return { realPath: realFile, bytes: info.size };
}

async function verifyScreenshot(shot, resultsDir, description) {
  const { realPath, bytes } = await resolveRealFileInside(
    resultsDir,
    shot.resolvedPath,
    description,
  );
  if (shot.size !== undefined && shot.size !== bytes) {
    throw new Tier2CaptureError(
      `${description} is ${bytes} bytes but the report recorded ${shot.size}.`,
      { code: "TIER2_SCREENSHOT_MISMATCH" },
    );
  }
  const sha256 = await computeFileSha256(realPath);
  if (shot.sha256 !== undefined && shot.sha256 !== sha256) {
    throw new Tier2CaptureError(`${description} does not match the SHA-256 the report recorded.`, {
      code: "TIER2_SCREENSHOT_MISMATCH",
    });
  }
  return { path: realPath, bytes, sha256 };
}

function frameIdForLabel(label, usedIds) {
  const slug = label
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 120);
  const base = slug === "" ? "frame" : slug;
  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

async function describeAsset(bundleDir, relativePath, tools) {
  const absolutePath = NodePath.join(bundleDir, relativePath);
  const info = await tools.readPngInfo(absolutePath, { allowFlat: true });
  return {
    relativePath,
    sha256: await computeFileSha256(absolutePath),
    bytes: info.bytes,
    width: info.width,
    height: info.height,
  };
}

async function buildFrameRecord({
  frameId,
  label,
  beforePng,
  afterPng,
  viewport,
  bundleDir,
  context,
  tools,
}) {
  const frameDirectory = `frames/${frameId}`;
  const absoluteDirectory = NodePath.join(bundleDir, frameDirectory);
  await NodeFSP.mkdir(absoluteDirectory, { recursive: true });
  const beforePath = NodePath.join(absoluteDirectory, "before.png");
  const afterPath = NodePath.join(absoluteDirectory, "after.png");
  const diffPath = NodePath.join(absoluteDirectory, "diff.png");
  await NodeFSP.copyFile(beforePng.path, beforePath);
  await NodeFSP.copyFile(afterPng.path, afterPath);

  let metrics;
  try {
    metrics = await tools.comparePngFiles(beforePath, afterPath, diffPath);
  } catch (error) {
    throw new Tier2CaptureError(`The screenshots for "${label}" could not be compared.`, {
      code: "TIER2_SCREENSHOT_UNUSABLE",
      cause: error,
    });
  }
  const outcome = metrics.changedPixels === 0 ? "unchanged" : "paired";
  const record = {
    frameId,
    baseFrameKey: label,
    title: label,
    theme: DEFAULT_THEME,
    viewport,
    anchorLabel: null,
    outcome,
    metrics: {
      changedPixels: metrics.changedPixels,
      totalPixels: metrics.totalPixels,
      diffRatio: metrics.diffRatio,
      dimensionsChanged: metrics.dimensionsChanged,
      beforeWidth: metrics.beforeWidth,
      beforeHeight: metrics.beforeHeight,
      afterWidth: metrics.afterWidth,
      afterHeight: metrics.afterHeight,
      bounds: metrics.bounds,
    },
    changedPixels: metrics.changedPixels,
    diffRatio: metrics.diffRatio,
  };
  if (outcome !== "unchanged") {
    await tools.composeComparisonSheet({
      beforePath,
      afterPath,
      outPath: NodePath.join(absoluteDirectory, "sheet.png"),
      title: label,
      frameId,
      theme: DEFAULT_THEME,
      viewport,
      dpr: context.dpr,
      tier: TIER,
      beforeSha: context.beforeSha,
      afterSha: context.afterSha,
      outcome,
      diffRatio: metrics.diffRatio,
      changedPixels: metrics.changedPixels,
    });
    record.sheet = await describeAsset(bundleDir, `${frameDirectory}/sheet.png`, tools);
  }
  record.before = await describeAsset(bundleDir, `${frameDirectory}/before.png`, tools);
  record.after = await describeAsset(bundleDir, `${frameDirectory}/after.png`, tools);
  if (metrics.diffWritten) {
    record.diff = {
      ...(await describeAsset(bundleDir, `${frameDirectory}/diff.png`, tools)),
      changedPixels: metrics.changedPixels,
      diffRatio: metrics.diffRatio,
    };
  }
  return record;
}

function assertEnvironmentParity(before, after) {
  for (const field of PARITY_FIELDS) {
    const left = before[field];
    const right = after[field];
    if (left !== undefined && right !== undefined && left !== right) {
      throw new Tier2CaptureError(
        `The two runs report different environments (${field}: ${before[field]} vs ${after[field]}), so their pixels are not comparable.`,
        { code: "TIER2_ENVIRONMENT_MISMATCH" },
      );
    }
  }
}

async function attachVideo({
  video,
  videoSide,
  videoFrameLabel,
  sideRun,
  frames,
  frameIdByLabel,
  bundleDir,
  execFile,
  notes,
  warnings,
}) {
  if (!video) return;
  const omit = (reason) => {
    const message = `Video omitted: ${reason}`;
    notes.push(message);
    warnings.push(message);
  };
  const segments = sideRun.report.videos;
  if (segments.length === 0) {
    omit(`the ${sideWord(videoSide)} run recorded no video.`);
    return;
  }
  const target =
    videoFrameLabel === undefined
      ? (frames.find((frame) => frame.outcome !== "unchanged") ?? frames[0])
      : frames.find((frame) => frameIdByLabel.get(videoFrameLabel) === frame.frameId);
  if (target === undefined) {
    omit(`no captured screenshot is labeled "${videoFrameLabel}".`);
    return;
  }
  let inputPath;
  try {
    inputPath = (
      await resolveRealFileInside(sideRun.resultsDir, segments[0].resolvedPath, "The video segment")
    ).realPath;
  } catch (error) {
    omit(error.message);
    return;
  }
  const relativePath = `frames/${target.frameId}/recording.mp4`;
  const prepared = await prepareMp4Recording({
    inputPath,
    outPath: NodePath.join(bundleDir, relativePath),
    execFile,
  });
  if (!prepared.ok) {
    omit(prepared.omittedReason);
    return;
  }
  target.video = { relativePath, ...prepared.video, side: videoSide };
  notes.push(
    `The video is the ${sideWord(videoSide)} run's recording, attached to the "${target.title}" frame.`,
  );
  if (segments.length > 1) {
    notes.push(`The run recorded ${segments.length} video segments; only the first is attached.`);
  }
}

function sideDiagnostics(sideRun) {
  return {
    status: sideRun.report.status,
    exitCode: sideRun.exitCode,
    errorCode: sideRun.report.error?.code ?? null,
    errorMessage: sideRun.report.error === null ? null : truncate(sideRun.report.error.message),
    appLogTail: sideRun.appLogTail,
  };
}

/**
 * Runs one e2e scenario on the before and after revisions and writes a
 * verified evidence bundle. Both revisions are exported with `git archive` into
 * one scratch directory this call creates and alone removes; no git worktree
 * is ever created, pruned or removed.
 */
export async function runTier2Capture(options) {
  const {
    repoDir,
    scenario,
    mode = "diff",
    beforeSha,
    afterSha,
    cameraSha,
    cameraSourceDir,
    outDir,
    video = false,
    videoSide = "after",
    videoFrameLabel,
    expectedFailureAssertion,
    proofLabels,
    installDeps = true,
    keepScratch = false,
    generatedAt,
    execFile = defaultExecFile,
    env = process.env,
    laptopGuard = checkLaptopGuard,
    log = (message) => process.stderr.write(`[pr-visuals] ${message}\n`),
  } = options ?? {};

  validateCaptureOptions({ repoDir, mode, beforeSha, afterSha, cameraSha, outDir, videoSide });
  const scenarioRelative = normalizeScenarioPath(scenario);
  const requestedProofLabels = normalizeProofLabels(proofLabels);
  if (requestedProofLabels?.some((label) => typeof label !== "string" || label.trim() === "")) {
    throw new Tier2CaptureError("proofLabels must be non-empty strings.", {
      code: "TIER2_INVALID_OPTIONS",
    });
  }

  if ((await laptopGuard({ env })) === true) {
    throw new Tier2CaptureError(
      laptopBlockedMessage({ scenarioRelative, beforeSha, afterSha }),
      { code: "TIER2_LAPTOP_BLOCKED" },
    );
  }
  // Loaded here so the pure helpers work before dependencies are installed.
  const { comparePngFiles, readPngInfo } = await import("./diff.mjs");
  const { composeComparisonSheet } = await import("./sheet.mjs");
  const tools = { comparePngFiles, readPngInfo, composeComparisonSheet };

  const finalDir = NodePath.resolve(outDir);
  const resolvedRepoDir = NodePath.resolve(repoDir);
  await assertUsableOutDirectory(finalDir);

  const scratchRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), SCRATCH_PREFIX));
  const ownerToken = NodeCrypto.randomUUID();
  await NodeFSP.writeFile(NodePath.join(scratchRoot, SCRATCH_MARKER), ownerToken);
  try {
    const camera = await resolveCamera({
      repoDir: resolvedRepoDir,
      afterSha,
      cameraSha,
      cameraSourceDir,
      scratchRoot,
      execFile,
      env,
      log,
    });
    const cameraScripts = NodePath.join(camera.dir, "scripts");
    const scenarioPath = NodePath.join(cameraScripts, ...scenarioRelative.split("/"));
    await resolveRealFileInside(cameraScripts, scenarioPath, `The scenario ${scenarioRelative}`);
    const scenarioSha256 = await computeFileSha256(scenarioPath);

    const trees = [
      { name: "before", sha: beforeSha, dir: NodePath.join(scratchRoot, "before") },
      { name: "after", sha: afterSha, dir: NodePath.join(scratchRoot, "after") },
    ];
    for (const tree of trees) {
      log(`Exporting ${tree.name} ${tree.sha.slice(0, 7)}`);
      await exportRevisionTree({ repoDir: resolvedRepoDir, sha: tree.sha, destDir: tree.dir });
    }
    await prepareDependencies({
      trees: [...trees, { name: "camera", dir: camera.dir }],
      cameraScripts,
      installDeps,
      execFile,
      env,
      log,
    });

    const diagnosticsDir = NodePath.join(scratchRoot, "diagnostics");
    const runs = {};
    for (const tree of trees) {
      runs[tree.name] = await runSide({
        side: tree.name,
        appDir: tree.dir,
        cameraScripts,
        scenarioRelative,
        outRoot: NodePath.join(cameraScripts, ".e2e", "tier2", tree.name),
        diagnosticsDir,
        video,
        execFile,
        env,
        log,
      });
    }

    const outcome = evaluateTier2Outcome({
      mode,
      beforeReport: runs.before.report,
      afterReport: runs.after.report,
      expectedFailureAssertion,
      proofLabels: requestedProofLabels,
    });
    if (!outcome.ok) {
      throw new Tier2CaptureError(`The scenario does not qualify as evidence: ${outcome.reason}`, {
        code: outcome.code,
        diagnostics: { before: sideDiagnostics(runs.before), after: sideDiagnostics(runs.after) },
      });
    }
    assertEnvironmentParity(runs.before.report.environment, runs.after.report.environment);

    const reported = { ...runs.before.report.environment, ...runs.after.report.environment };
    const viewport = reported.viewport ?? DEFAULT_VIEWPORT;
    const dpr = reported.dpr ?? 1;
    const bundleDir = NodePath.join(scratchRoot, "bundle");
    await NodeFSP.mkdir(bundleDir, { recursive: true });

    const shotsByLabel = {
      before: new Map(runs.before.report.screenshots.map((shot) => [shot.label, shot])),
      after: new Map(runs.after.report.screenshots.map((shot) => [shot.label, shot])),
    };
    const context = { dpr, beforeSha, afterSha };
    const usedFrameIds = new Set();
    const frameIdByLabel = new Map();
    const frames = [];
    for (const label of outcome.pairedLabels) {
      const frameId = frameIdForLabel(label, usedFrameIds);
      frameIdByLabel.set(label, frameId);
      const beforePng = await verifyScreenshot(
        shotsByLabel.before.get(label),
        runs.before.resultsDir,
        `The base screenshot "${label}"`,
      );
      const afterPng = await verifyScreenshot(
        shotsByLabel.after.get(label),
        runs.after.resultsDir,
        `The head screenshot "${label}"`,
      );
      frames.push(
        await buildFrameRecord({
          frameId,
          label,
          beforePng,
          afterPng,
          viewport,
          bundleDir,
          context,
          tools,
        }),
      );
    }

    const notes = [];
    const warnings = [];
    await attachVideo({
      video,
      videoSide,
      videoFrameLabel,
      sideRun: runs[videoSide],
      frames,
      frameIdByLabel,
      bundleDir,
      execFile,
      notes,
      warnings,
    });
    if (outcome.headOnlyLabels.length > 0) {
      notes.push(
        `Screenshots taken only on head, after the base stopped, are not in the comparison: ${listLabels(outcome.headOnlyLabels)}.`,
      );
    }
    if (outcome.baseOnlyLabels.length > 0) {
      notes.push(
        `Screenshots taken only on base are not in the comparison: ${listLabels(outcome.baseOnlyLabels)}.`,
      );
    }
    const unreported = [
      reported.chromiumVersion === undefined ? "the Chromium version" : null,
      reported.dpr === undefined ? "the device pixel ratio (assumed 1)" : null,
      reported.viewport === undefined
        ? `the viewport (assumed ${DEFAULT_VIEWPORT.width}x${DEFAULT_VIEWPORT.height})`
        : null,
    ].filter((entry) => entry !== null);
    if (unreported.length > 0) {
      notes.push(`The e2e report did not state ${unreported.join(", ")}.`);
    }

    const proofVerdict = {
      ...outcome.verdict,
      scenario: `scripts/${scenarioRelative}`,
      scenarioSha256,
    };
    const manifest = buildManifest({
      mode: "source-diff",
      tier: TIER,
      revisions: {
        before: { sha: beforeSha },
        after: { sha: afterSha },
        camera: { sha: camera.sha, source: camera.source, dirty: camera.dirty },
      },
      environment: {
        ...describeHost(),
        chromiumVersion: reported.chromiumVersion ?? "unknown",
        dpr,
        ...(reported.locale === undefined ? {} : { locale: reported.locale }),
        ...(reported.timezone === undefined ? {} : { timezone: reported.timezone }),
      },
      coverageLimits: [
        ...TIER2_COVERAGE_LIMITS,
        `Scenario scripts/${scenarioRelative} ran in ${mode} mode. Captured states: ${outcome.pairedLabels.join(", ")}.`,
        ...(mode === "bug-proof"
          ? [
              "The scenario fails at an assertion on the base revision and passes on the head revision.",
            ]
          : []),
        ...notes,
      ],
      frames,
      proofVerdict,
      generatedAt,
    });
    const manifestPath = NodePath.join(bundleDir, "manifest.json");
    await NodeFSP.writeFile(manifestPath, serializeManifest(manifest), "utf8");
    await buildCompareHtml({
      manifest,
      bundleDir,
      outPath: NodePath.join(bundleDir, "compare.html"),
    });

    await NodeFSP.mkdir(NodePath.dirname(finalDir), { recursive: true });
    await NodeFSP.cp(bundleDir, finalDir, { recursive: true });
    return {
      manifest,
      bundleDir: finalDir,
      manifestPath: NodePath.join(finalDir, "manifest.json"),
      compareHtmlPath: NodePath.join(finalDir, "compare.html"),
      proofVerdict: manifest.proofVerdict,
      digest: computeManifestDigest(manifest),
      warnings,
      scratchRoot: keepScratch ? scratchRoot : null,
    };
  } finally {
    if (keepScratch) log(`Kept scratch at ${scratchRoot}`);
    else await removeOwnedScratch(scratchRoot, ownerToken);
  }
}
