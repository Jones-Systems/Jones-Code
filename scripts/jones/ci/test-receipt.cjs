// Test receipts name the run that produced a test report. v1 predates parallel
// server shards. v2 is additive: it records how server files ran, when this
// receipt's fresh evidence was produced, and each file's elapsed time. Every
// reader decodes both, so receipts from before v2 stay valid evidence.
const path = require("node:path");

const SCHEMA_V1 = "jones.ci-test-receipt/v1";
const SCHEMA_V2 = "jones.ci-test-receipt/v2";

// The weighted serial command and the hosted parallel lane runner are the only
// commands a server shard receipt may name.
const SERIAL_SERVER_COMMAND =
  /^vp run --filter t3 test --shard ([1-9]\d*)\/([1-9]\d*)(?: --reporter=[\w./-]+)+(?: --outputFile\.json="\$RUNNER_TEMP\/test-results\.json")?$/;
const PARALLEL_SERVER_COMMAND =
  /^node scripts\/jones\/ci\/server-hosted-run\.mjs --shard ([1-9]\d*)\/([1-9]\d*)$/;

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// A file cannot take longer than the longest job allows.
const MAX_FILE_ELAPSED_MS = 3 * 60 * 60 * 1000;
const MAX_TIMED_FILES = 20_000;

/** `{ mode, index, count }` for a server shard command, or null for any other command. */
function serverShardCommand(command) {
  if (typeof command !== "string") return null;
  for (const [mode, pattern] of [
    ["serial", SERIAL_SERVER_COMMAND],
    ["parallel", PARALLEL_SERVER_COMMAND],
  ]) {
    const match = pattern.exec(command);
    if (match) return { mode, index: Number(match[1]), count: Number(match[2]) };
  }
  return null;
}

/** How a `test_server` receipt's files ran; every other job has no execution mode. */
function executionModeFor(job, command) {
  return job === "test_server" ? (serverShardCommand(command)?.mode ?? null) : null;
}

function isTimestamp(value) {
  return (
    typeof value === "string" && TIMESTAMP.test(value) && new Date(value).toISOString() === value
  );
}

/**
 * Elapsed wall time per test file, keyed by workspace-relative path. Null when the report cannot
 * name every file inside the workspace exactly once, so a receipt never carries partial timing.
 */
function fileTimingsFromReport(report, root) {
  const modules = report?.testResults;
  if (!Array.isArray(modules) || modules.length > MAX_TIMED_FILES) return null;
  const timings = new Map();
  for (const module of modules) {
    if (typeof module?.name !== "string" || !path.isAbsolute(module.name)) return null;
    const { startTime, endTime } = module;
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime)
      return null;
    const relative = path.relative(root, module.name).split(path.sep).join("/");
    if (!relative || relative.startsWith("../") || path.isAbsolute(relative)) return null;
    if (timings.has(relative)) return null;
    timings.set(relative, Math.round(endTime - startTime));
  }
  return Object.fromEntries([...timings].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function plain(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validTimings(value) {
  if (value === null) return true;
  if (!plain(value) || Object.keys(value).length > MAX_TIMED_FILES) return false;
  return Object.entries(value).every(
    ([file, elapsed]) =>
      file !== "" &&
      !file.startsWith("/") &&
      !file.split("/").includes("..") &&
      !/[\r\n\0]/.test(file) &&
      Number.isSafeInteger(elapsed) &&
      elapsed >= 0 &&
      elapsed <= MAX_FILE_ELAPSED_MS,
  );
}

/**
 * Decode a receipt of either version into one shape. A v1 receipt has no recorded freshness or
 * timing, and its execution mode is read from its command. A v2 receipt must agree with its own
 * command. Throws on any other schema or a malformed v2 field.
 */
function decodeTestReceipt(value) {
  if (!plain(value)) throw new Error("Test receipt is not an object");
  const derived = executionModeFor(value.job, value.command);
  if (value.schema === SCHEMA_V1) {
    return { version: 1, executionMode: derived, freshProducedAt: null, fileTimings: null };
  }
  if (value.schema !== SCHEMA_V2) throw new Error("Unsupported test receipt schema");
  if (value.executionMode !== derived)
    throw new Error("Receipt execution mode disagrees with its command");
  if (!isTimestamp(value.freshProducedAt)) throw new Error("Receipt has no valid freshProducedAt");
  if (!validTimings(value.fileTimings)) throw new Error("Receipt has invalid file timings");
  return {
    version: 2,
    executionMode: derived,
    freshProducedAt: value.freshProducedAt,
    fileTimings: value.fileTimings,
  };
}

module.exports = {
  PARALLEL_SERVER_COMMAND,
  SCHEMA_V1,
  SCHEMA_V2,
  SERIAL_SERVER_COMMAND,
  decodeTestReceipt,
  executionModeFor,
  fileTimingsFromReport,
  isTimestamp,
  serverShardCommand,
};
