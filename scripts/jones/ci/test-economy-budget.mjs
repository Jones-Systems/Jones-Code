// Test-economy guardrail: keeps Jones-owned test file counts, tiny-file sprawl,
// test-to-production LOC density and optional suite runtimes within the ceilings
// in test-economy-budget.json. Ownership follows the boundary accounting that
// scripts/jones/check-boundary.ts enforces (inventory.json plus fragments).
// The scan reads the filesystem directly and starts no subprocesses.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const configSchema = "jones.test-economy-budget/v1";
export const timingsSchema = "jones.test-economy-timings/v1";
export const suites = Object.freeze([
  "apps/server",
  "apps/web",
  "apps/desktop",
  "apps/mobile",
  "packages/client-runtime",
]);
export const metrics = Object.freeze([
  "jonesTestFiles",
  "jonesTinyTestFiles",
  "jonesTestToProdLocRatio",
]);
const budgetKeys = Object.freeze({
  jonesTestFiles: "maxJonesTestFiles",
  jonesTinyTestFiles: "maxJonesTinyTestFiles",
  jonesTestToProdLocRatio: "maxJonesTestToProdLocRatio",
});
export const guidance =
  "Consolidate new test cases into an existing sibling feature test file rather than adding a new micro-file, " +
  "or update scripts/jones/ci/test-economy-budget.json only with explicit justification in the pull request.";

// Vitest (.test.ts, .test.tsx, .browser.test.ts, .browser.test.tsx) and standalone node:test
// (.node-test.mjs, .node-test.cjs, .source-test.mjs) files, matching check-boundary.ts.
export const testFilePattern = /\.(?:node-|source-)?test\.[cm]?[jt]sx?$/;
const standaloneTestPattern = /\.(?:node-|source-)test\.[cm]?[jt]sx?$/;
const sourcePattern = /\.[cm]?[jt]sx?$/;
// Fixtures, snapshots, mocks, generated output and declarations are neither tests nor production.
const excludedPattern =
  /(?:^|\/)(?:fixtures?|__fixtures__|__snapshots__|__mocks__|generated|__generated__)\/|\.(?:gen|generated)\.[cm]?[jt]sx?$|\.d\.[cm]?tsx?$/;
// Test support (testkits, fixtures, harnesses, case tables) counts on the test side of the
// LOC ratio, never as production, so moving test code into helpers cannot lower the ratio.
const supportDirectoryPattern = /(?:^|\/)(?:test|tests|__tests__|testing|test-?utils?|testkit)\//;
const supportStemPatterns = [
  /(?:^|[._-])(?:testkit|cases|fixtures?|harness|support|testing|mocks?|stubs?)$/i,
  /^test(?:[A-Z_-]|$)/,
  /(?:Harness|Testkit|Fixtures?|TestUtils?|TestHelpers?)$/,
];
export function isTestSupport(name) {
  if (supportDirectoryPattern.test(name)) return true;
  const stem = NodePath.posix.basename(name).replace(sourcePattern, "");
  return supportStemPatterns.some((pattern) => pattern.test(stem));
}
const skippedDirectories = new Set([
  ".expo",
  ".git",
  ".next",
  ".output",
  ".tanstack",
  ".turbo",
  ".vite",
  "Pods",
  "build",
  "coverage",
  "dist",
  "dist-electron",
  "node_modules",
  "out",
]);
// One registration per it/test call, including Effect (it.effect) and node:test (NodeTest.test)
// forms. A preceding "." or identifier character rules out calls such as pattern.test(text).
const registrationPattern =
  /(?<![\w$.])(?:NodeTest\.)?(?:it|test)(?:\.[A-Za-z]+(?:\([^()]*\))?)*\s*\(/g;

function fail(message) {
  throw new Error(`test-economy-budget: ${message}`);
}

function exactObject(value, required, optional, where) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(`${where} must be an object`);
  for (const key of Object.keys(value))
    if (!required.includes(key) && !optional.includes(key)) fail(`${where} has unknown key ${key}`);
  for (const key of required) if (!(key in value)) fail(`${where} is missing ${key}`);
  return value;
}

function count(value, where) {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${where} must be a non-negative integer`);
  return value;
}

function decimal(value, where) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    fail(`${where} must be a non-negative number`);
  return value;
}

function suiteMap(value, where, parse) {
  exactObject(value, [...suites], [], where);
  return Object.fromEntries(
    suites.map((suite) => [suite, parse(value[suite], `${where}.${suite}`)]),
  );
}

export function roundRatio(value) {
  return Math.round(value * 1000) / 1000;
}

// Initial and ratcheted ceilings: counts get whole-file headroom; the ratio rounds up to 2 decimals.
export function ceilingFor(metric, actual, headroom) {
  if (metric !== "jonesTestToProdLocRatio") return actual + headroom;
  // Round away binary noise (1.54 * 100 is 154.00000000000003) before rounding up.
  return Math.ceil(Math.round((actual + headroom) * 100_000) / 1000) / 100;
}

export function parseConfig(value) {
  const input = exactObject(
    value,
    ["schema", "description", "policy", "baseline", "headroom", "budgets", "tinyFileExceptions"],
    [],
    "config",
  );
  if (input.schema !== configSchema) fail(`config.schema must be ${configSchema}`);
  if (typeof input.description !== "string" || !input.description.trim())
    fail("config.description must be a non-empty string");
  const policy = exactObject(
    input.policy,
    ["tinyTestFile", "runtimeSeconds", "ratchet"],
    [],
    "config.policy",
  );
  const tiny = exactObject(
    policy.tinyTestFile,
    ["maxNonEmptyLinesExclusive", "maxRegistrations"],
    [],
    "config.policy.tinyTestFile",
  );
  count(tiny.maxNonEmptyLinesExclusive, "config.policy.tinyTestFile.maxNonEmptyLinesExclusive");
  count(tiny.maxRegistrations, "config.policy.tinyTestFile.maxRegistrations");
  for (const key of ["runtimeSeconds", "ratchet"])
    if (typeof policy[key] !== "string" || !policy[key].trim())
      fail(`config.policy.${key} must be a non-empty string`);
  const baseline = exactObject(input.baseline, ["commit", "date", "suites"], [], "config.baseline");
  if (typeof baseline.commit !== "string" || !/^[a-f0-9]{40}$/.test(baseline.commit))
    fail("config.baseline.commit must be a full commit SHA");
  if (typeof baseline.date !== "string" || Number.isNaN(Date.parse(baseline.date)))
    fail("config.baseline.date must be an ISO 8601 date");
  const baselineSuites = suiteMap(baseline.suites, "config.baseline.suites", (entry, where) => {
    exactObject(
      entry,
      [
        "jonesTestFiles",
        "jonesTinyTestFiles",
        "jonesTestLoc",
        "jonesProdLoc",
        "jonesTestToProdLocRatio",
      ],
      [],
      where,
    );
    for (const key of ["jonesTestFiles", "jonesTinyTestFiles", "jonesTestLoc", "jonesProdLoc"])
      count(entry[key], `${where}.${key}`);
    decimal(entry.jonesTestToProdLocRatio, `${where}.jonesTestToProdLocRatio`);
    return entry;
  });
  const headroom = suiteMap(input.headroom, "config.headroom", (entry, where) => {
    exactObject(entry, [...metrics], [], where);
    count(entry.jonesTestFiles, `${where}.jonesTestFiles`);
    count(entry.jonesTinyTestFiles, `${where}.jonesTinyTestFiles`);
    decimal(entry.jonesTestToProdLocRatio, `${where}.jonesTestToProdLocRatio`);
    return entry;
  });
  const budgets = suiteMap(input.budgets, "config.budgets", (entry, where) => {
    exactObject(entry, [...Object.values(budgetKeys), "maxRuntimeSeconds"], [], where);
    count(entry.maxJonesTestFiles, `${where}.maxJonesTestFiles`);
    count(entry.maxJonesTinyTestFiles, `${where}.maxJonesTinyTestFiles`);
    decimal(entry.maxJonesTestToProdLocRatio, `${where}.maxJonesTestToProdLocRatio`);
    if (!Number.isSafeInteger(entry.maxRuntimeSeconds) || entry.maxRuntimeSeconds <= 0)
      fail(`${where}.maxRuntimeSeconds must be a positive integer`);
    return entry;
  });
  // A ceiling may ratchet down freely; raising it past baseline + headroom needs a new baseline.
  for (const suite of suites)
    for (const metric of metrics) {
      const allowed = ceilingFor(metric, baselineSuites[suite][metric], headroom[suite][metric]);
      if (budgets[suite][budgetKeys[metric]] > allowed)
        fail(
          `config.budgets.${suite}.${budgetKeys[metric]} exceeds baseline + headroom (${allowed}); record a new baseline with justification`,
        );
    }
  if (!Array.isArray(input.tinyFileExceptions)) fail("config.tinyFileExceptions must be an array");
  const exceptions = new Map();
  for (const [index, entry] of input.tinyFileExceptions.entries()) {
    const where = `config.tinyFileExceptions[${index}]`;
    exactObject(entry, ["path", "reason"], [], where);
    if (
      typeof entry.path !== "string" ||
      !suites.some((suite) => entry.path.startsWith(`${suite}/`))
    )
      fail(`${where}.path must name a file inside a tracked suite`);
    if (typeof entry.reason !== "string" || !entry.reason.trim())
      fail(`${where}.reason must be a non-empty string`);
    if (exceptions.has(entry.path)) fail(`${where}.path is duplicated`);
    exceptions.set(entry.path, entry.reason);
  }
  return {
    tinyTestFile: tiny,
    baseline: { commit: baseline.commit, date: baseline.date, suites: baselineSuites },
    headroom,
    budgets,
    tinyFileExceptions: exceptions,
  };
}

export function parseTimings(value) {
  const input = exactObject(value, ["schema", "suites"], ["source"], "timings");
  if (input.schema !== timingsSchema) fail(`timings.schema must be ${timingsSchema}`);
  if (!input.suites || typeof input.suites !== "object" || Array.isArray(input.suites))
    fail("timings.suites must be an object");
  const result = {};
  for (const [suite, seconds] of Object.entries(input.suites)) {
    if (!suites.includes(suite)) fail(`timings.suites has unknown suite ${suite}`);
    result[suite] = decimal(seconds, `timings.suites.${suite}`);
  }
  return result;
}

function readJson(path) {
  return JSON.parse(NodeFS.readFileSync(path, "utf8"));
}

// Mirrors categoryFor in scripts/jones/check-boundary.ts: fragment hooks first, then the
// inventory's explicit classification, then inventory and fragment ownership entries.
export function loadOwnership(root) {
  const boundary = NodePath.join(root, "scripts/jones/boundary");
  const inventory = readJson(NodePath.join(boundary, "inventory.json"));
  if (inventory?.schema !== "jones.boundary-inventory/v1" || !inventory.paths)
    fail("scripts/jones/boundary/inventory.json is not a boundary inventory");
  const owned = [...(inventory.jonesOwnedPaths ?? [])];
  const hooks = new Set();
  const fragmentRoot = NodePath.join(boundary, "fragments");
  // Fragment order does not affect classification.
  for (const name of NodeFS.readdirSync(fragmentRoot).filter((entry) => entry.endsWith(".json"))) {
    const fragment = readJson(NodePath.join(fragmentRoot, name));
    if (fragment?.schema !== "jones.boundary-fragment/v1")
      fail(`boundary fragment ${name} has an unexpected schema`);
    owned.push(...fragment.jonesOwnedPaths);
    for (const entry of fragment.hookPaths) hooks.add(entry);
  }
  // Directory entries end in "/", so each ancestor prefix of a name is one set lookup.
  const ownedSet = new Set(owned);
  const paths = inventory.paths;
  return (name) => {
    if (hooks.has(name)) return "hook";
    if (Object.hasOwn(paths, name)) return paths[name];
    if (ownedSet.has(name)) return "jones-owned";
    for (let slash = name.indexOf("/"); slash >= 0; slash = name.indexOf("/", slash + 1))
      if (ownedSet.has(name.slice(0, slash + 1))) return "jones-owned";
    return undefined;
  };
}

function* walk(root, relative) {
  let entries;
  try {
    entries = NodeFS.readdirSync(NodePath.join(root, relative), { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const name = `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name)) yield* walk(root, name);
    } else if (entry.isFile()) yield name;
  }
}

export function countRegistrations(text) {
  return text.match(registrationPattern)?.length ?? 0;
}

export function nonEmptyLines(text) {
  let lines = 0;
  for (const line of text.split("\n")) if (/\S/.test(line)) lines += 1;
  return lines;
}

export function scanRepository(root, config) {
  const categoryFor = loadOwnership(root);
  const result = {};
  for (const suite of suites) {
    const tinyFiles = [];
    let jonesTestFiles = 0;
    let jonesTestLoc = 0;
    let jonesProdLoc = 0;
    for (const name of walk(root, suite)) {
      if (!sourcePattern.test(name) || excludedPattern.test(name)) continue;
      const category = categoryFor(name);
      const isTest = testFilePattern.test(name);
      const jonesTest =
        isTest && (category === "jones-owned" || category === "jones-tests-in-upstream");
      if (!jonesTest && category !== "jones-owned") continue;
      const text = NodeFS.readFileSync(NodePath.join(root, name), "utf8");
      const lines = nonEmptyLines(text);
      if (!isTest) {
        if (isTestSupport(name)) jonesTestLoc += lines;
        else jonesProdLoc += lines;
        continue;
      }
      jonesTestFiles += 1;
      jonesTestLoc += lines;
      if (standaloneTestPattern.test(name) || config.tinyFileExceptions.has(name)) continue;
      const registrations = countRegistrations(text);
      if (
        lines < config.tinyTestFile.maxNonEmptyLinesExclusive &&
        registrations <= config.tinyTestFile.maxRegistrations
      )
        tinyFiles.push({ path: name, lines, registrations });
    }
    tinyFiles.sort((a, b) => a.lines - b.lines || a.path.localeCompare(b.path));
    result[suite] = {
      jonesTestFiles,
      jonesTinyTestFiles: tinyFiles.length,
      jonesTestLoc,
      jonesProdLoc,
      // No production lines leaves the ratio undefined; any test lines then breach the budget.
      jonesTestToProdLocRatio:
        jonesProdLoc > 0 ? roundRatio(jonesTestLoc / jonesProdLoc) : jonesTestLoc > 0 ? null : 0,
      tinyFiles,
    };
  }
  return result;
}

export function checkBudgets(config, measured, timings) {
  const breaches = [];
  for (const suite of suites) {
    const actual = measured[suite];
    const budget = config.budgets[suite];
    for (const metric of metrics) {
      const limit = budget[budgetKeys[metric]];
      const value = actual[metric];
      if (value === null || value > limit)
        breaches.push({
          suite,
          metric,
          actual: value === null ? "unbounded (no Jones production LOC)" : value,
          budget: limit,
          offenders: metric === "jonesTinyTestFiles" ? actual.tinyFiles.slice(0, 10) : [],
        });
    }
    if (timings && suite in timings && timings[suite] > budget.maxRuntimeSeconds)
      breaches.push({
        suite,
        metric: "runtimeSeconds",
        actual: timings[suite],
        budget: budget.maxRuntimeSeconds,
        offenders: [],
      });
  }
  return breaches;
}

export function formatBreaches(breaches) {
  const lines = [];
  for (const breach of breaches) {
    lines.push(
      `FAIL suite=${breach.suite} metric=${breach.metric} actual=${breach.actual} budget=${breach.budget}`,
    );
    if (breach.offenders.length) {
      lines.push("  Smallest tiny test files (non-empty lines, it/test registrations):");
      for (const file of breach.offenders)
        lines.push(`    ${file.path} (${file.lines} lines, ${file.registrations} tests)`);
    }
    if (breach.metric === "runtimeSeconds")
      lines.push("  Reduce the suite's critical-path runtime or justify a new maxRuntimeSeconds.");
  }
  if (breaches.length) lines.push(`Guidance: ${guidance}`);
  return lines.join("\n");
}

function cell(actual, budget) {
  const shown = actual === null ? "n/a" : actual;
  const headroom = actual === null ? "-" : roundRatio(budget - actual);
  return `${shown} / ${budget} (${headroom >= 0 ? "+" : ""}${headroom})`;
}

export function formatReport(config, measured, timings) {
  const lines = [
    "| Suite | Jones test files | Tiny test files | Test LOC | Prod LOC | Test:prod LOC | Runtime s |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  const ratchets = [];
  for (const suite of suites) {
    const actual = measured[suite];
    const budget = config.budgets[suite];
    const runtime =
      timings && suite in timings
        ? cell(timings[suite], budget.maxRuntimeSeconds)
        : `budget ${budget.maxRuntimeSeconds}`;
    lines.push(
      `| ${suite} | ${cell(actual.jonesTestFiles, budget.maxJonesTestFiles)} | ${cell(actual.jonesTinyTestFiles, budget.maxJonesTinyTestFiles)} | ${actual.jonesTestLoc} | ${actual.jonesProdLoc} | ${cell(actual.jonesTestToProdLocRatio, budget.maxJonesTestToProdLocRatio)} | ${runtime} |`,
    );
    for (const metric of metrics) {
      const value = actual[metric];
      const recorded = config.baseline.suites[suite][metric];
      if (value === null || value >= recorded) continue;
      const proposed = ceilingFor(metric, value, config.headroom[suite][metric]);
      if (proposed < budget[budgetKeys[metric]])
        ratchets.push(
          `Ratchet: ${suite} ${metric} is ${value}, below baseline ${recorded}; lower ${budgetKeys[metric]} from ${budget[budgetKeys[metric]]} to ${proposed} and record the new baseline.`,
        );
    }
  }
  lines.push(
    "",
    "Cells show actual / budget (headroom). Runtime is checked only with --timings.",
    `Baseline ${config.baseline.commit.slice(0, 12)} (${config.baseline.date}).`,
  );
  lines.push(
    ...(ratchets.length ? ratchets : ["No ratchet opportunity: no metric is below its baseline."]),
  );
  return lines.join("\n");
}

export const defaultRoot = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
export const defaultConfigPath = NodeURL.fileURLToPath(
  new URL("./test-economy-budget.json", import.meta.url),
);

export function run(args, { root = defaultRoot, configPath = defaultConfigPath } = {}) {
  let mode = "--check";
  let timingsPath;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--check" || arg === "--report") mode = arg;
    else if (arg === "--timings") {
      timingsPath = args[++index];
      if (!timingsPath) fail("--timings requires a path");
    } else if (arg === "--root") {
      root = args[++index];
      if (!root) fail("--root requires a path");
    } else if (arg === "--config") {
      configPath = args[++index];
      if (!configPath) fail("--config requires a path");
    } else fail(`unknown argument ${arg}`);
  }
  const config = parseConfig(readJson(configPath));
  const timings = timingsPath ? parseTimings(readJson(timingsPath)) : undefined;
  const measured = scanRepository(root, config);
  const breaches = checkBudgets(config, measured, timings);
  const output = [];
  if (mode === "--report") output.push(formatReport(config, measured, timings));
  if (breaches.length) output.push(formatBreaches(breaches));
  else if (mode === "--check")
    output.push(
      `test-economy-budget: OK (${suites.length} suites within budget${timings ? ", runtime checked" : ""})`,
    );
  return { exitCode: breaches.length ? 1 : 0, output: output.join("\n\n"), measured, breaches };
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  try {
    const result = run(process.argv.slice(2));
    (result.exitCode ? console.error : console.log)(result.output);
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
