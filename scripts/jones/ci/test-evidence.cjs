const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { SCHEMA_V2, executionModeFor, fileTimingsFromReport } = require("./test-receipt.cjs");

// `workspaceRoot` and `freshProducedAt` come from the caller; the rest of the context is recorded as given.
function receipt(report, { workspaceRoot, freshProducedAt, ...context }) {
  if (context.outcome === "success" && !report)
    throw new Error("Passing tests must produce a case report");
  const parsed = report ? JSON.parse(report) : null;
  // A pass with no cases proves nothing. Vitest reports a file it could not
  // collect (for example a node:test file) as a module with no cases.
  if (context.outcome === "success") {
    if (!Number.isSafeInteger(parsed?.numTotalTests) || parsed.numTotalTests < 1)
      throw new Error("Passing tests must report at least one case");
    const modules = parsed.testResults;
    if (!Array.isArray(modules) || !modules.length)
      throw new Error("Passing tests must report at least one test module");
    if (modules.some((module) => typeof module?.name !== "string" || !module.name.trim()))
      throw new Error("Passing test reports must name each test module");
    const empty = modules
      .filter(
        (module) => !Array.isArray(module?.assertionResults) || !module.assertionResults.length,
      )
      .map((module) => module.name);
    if (empty.length > 0)
      throw new Error("Passing test files must report cases: " + empty.join(", "));
    const collected = modules.reduce((total, module) => total + module.assertionResults.length, 0);
    if (collected !== parsed.numTotalTests)
      throw new Error(
        `Reported total ${parsed.numTotalTests} does not match ${collected} collected cases`,
      );
    const counts = { numPassedTests: 0, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0 };
    for (const module of modules) {
      for (const assertion of module.assertionResults) {
        switch (assertion?.status) {
          case "passed":
            counts.numPassedTests += 1;
            break;
          case "failed":
            counts.numFailedTests += 1;
            break;
          // Vitest includes skipped assertions in the pending counter.
          case "pending":
          case "skipped":
            counts.numPendingTests += 1;
            break;
          case "todo":
            counts.numTodoTests += 1;
            break;
          default:
            throw new Error(
              `Passing test report has an invalid assertion status in ${module.name}`,
            );
        }
      }
    }
    if (counts.numFailedTests > 0)
      throw new Error("Passing test reports must have no failed cases");
    if (counts.numPassedTests === 0)
      throw new Error("Passing test reports must have at least one passed case");
    for (const [counter, actual] of Object.entries(counts))
      if (parsed[counter] !== actual)
        throw new Error(`Reported ${counter} does not match ${actual} collected cases`);
  }
  // The receipt is written once and never refreshed, so freshProducedAt is when this evidence was
  // produced, not when anything later read or reused it.
  return Object.freeze({
    schema: SCHEMA_V2,
    ...context,
    reportSha256: report ? createHash("sha256").update(report).digest("hex") : null,
    totalTests: parsed?.numTotalTests ?? null,
    passedTests: parsed?.numPassedTests ?? null,
    failedTests: parsed?.numFailedTests ?? null,
    pendingTests: parsed?.numPendingTests ?? null,
    // Only a test_server receipt has a mode. Timing is null unless every file can be named.
    executionMode: executionModeFor(context.job, context.command),
    freshProducedAt: freshProducedAt ?? new Date().toISOString(),
    fileTimings: parsed ? fileTimingsFromReport(parsed, workspaceRoot ?? process.cwd()) : null,
  });
}

function main() {
  const reportPath = path.join(process.env.RUNNER_TEMP, "test-results.json");
  const receiptPath = path.join(process.env.RUNNER_TEMP, "test-receipt.json");
  if (process.argv[2] === "cleanup") {
    fs.rmSync(reportPath, { force: true });
    fs.rmSync(receiptPath, { force: true });
    return;
  }
  const report = fs.existsSync(reportPath) ? fs.readFileSync(reportPath, "utf8") : null;
  const context = {
    repository: process.env.GITHUB_REPOSITORY,
    commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    eventCommit: process.env.GITHUB_SHA,
    // Result reuse accepts a receipt only from a canonical main push.
    event: process.env.GITHUB_EVENT_NAME ?? null,
    ref: process.env.GITHUB_REF ?? null,
    run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
    job: process.env.GITHUB_JOB,
    command: process.env.TEST_COMMAND,
    serverEnvironmentDigest: process.env.JONES_SERVER_ENVIRONMENT_DIGEST,
    outcome: process.env.TEST_OUTCOME,
    node: process.version,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone CI receipt records the executing runner's actual platform without loading application services.
    platform: process.platform,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone CI receipt records the executing Node process architecture without loading application services.
    architecture: process.arch,
    weightsSourceRun: process.env.JONES_SERVER_SHARD_WEIGHTS_SOURCE_RUN_ID ?? null,
    weightsDigest: process.env.JONES_SERVER_SHARD_WEIGHTS_DIGEST ?? null,
  };
  const result = receipt(report, { ...context, workspaceRoot: process.env.GITHUB_WORKSPACE });
  // Exclusive creation keeps a receipt, and its freshProducedAt, from being rewritten in place.
  fs.writeFileSync(receiptPath, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify(result));
}

module.exports = { receipt };
if (require.main === module) main();
