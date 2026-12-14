import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import {
  ceilingFor,
  checkBudgets,
  countRegistrations,
  formatReport,
  guidance,
  isTestSupport,
  parseConfig,
  parseTimings,
  run,
  scanRepository,
  suites,
} from "./test-economy-budget.mjs";

const script = NodeURL.fileURLToPath(new URL("./test-economy-budget.mjs", import.meta.url));
const temporary = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "test-economy-budget-"));
NodeTest.after(() => NodeFS.rmSync(temporary, { recursive: true, force: true }));
let fixtureIndex = 0;

const tests = (count, extra = "") =>
  `${Array.from({ length: count }, (_, index) => `it("case ${index}", () => {});`).join("\n")}\n${extra}`;
const lines = (count) =>
  Array.from({ length: count }, (_, index) => `export const v${index} = ${index};`).join("\n");

// A minimal repository: boundary inventory and fragments plus suite sources.
function fixture({ files, paths = {}, owned = [], fragments = [] }) {
  const root = NodePath.join(temporary, `repo-${fixtureIndex++}`);
  const write = (name, text) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, name)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, name), text);
  };
  write(
    "scripts/jones/boundary/inventory.json",
    JSON.stringify({ schema: "jones.boundary-inventory/v1", paths, jonesOwnedPaths: owned }),
  );
  NodeFS.mkdirSync(NodePath.join(root, "scripts/jones/boundary/fragments"), { recursive: true });
  for (const [index, fragment] of fragments.entries())
    write(
      `scripts/jones/boundary/fragments/f${index}.json`,
      JSON.stringify({
        schema: "jones.boundary-fragment/v1",
        feature: `f${index}`,
        jonesOwnedPaths: [],
        hookPaths: [],
        tombstones: [],
        allowedImports: [],
        ...fragment,
      }),
    );
  for (const [name, text] of Object.entries(files)) write(name, text);
  return root;
}

// Budgets default to generous limits; baseline equals the budgets with zero headroom.
function config(overrides = {}, extra = {}) {
  const budgets = {};
  const baseline = {};
  const headroom = {};
  for (const suite of suites) {
    budgets[suite] = {
      maxJonesTestFiles: 10,
      maxJonesTinyTestFiles: 10,
      maxJonesTestToProdLocRatio: 5,
      maxRuntimeSeconds: 600,
      ...overrides[suite],
    };
    baseline[suite] = {
      jonesTestFiles: budgets[suite].maxJonesTestFiles,
      jonesTinyTestFiles: budgets[suite].maxJonesTinyTestFiles,
      jonesTestLoc: 0,
      jonesProdLoc: 0,
      jonesTestToProdLocRatio: budgets[suite].maxJonesTestToProdLocRatio,
    };
    headroom[suite] = { jonesTestFiles: 0, jonesTinyTestFiles: 0, jonesTestToProdLocRatio: 0 };
  }
  return {
    schema: "jones.test-economy-budget/v1",
    description: "fixture",
    policy: {
      tinyTestFile: { maxNonEmptyLinesExclusive: 80, maxRegistrations: 3 },
      runtimeSeconds: "fixture",
      ratchet: "fixture",
    },
    baseline: { commit: "a".repeat(40), date: "2026-12-14T00:00:00Z", suites: baseline },
    headroom,
    budgets,
    tinyFileExceptions: [],
    ...extra,
  };
}

function writeJson(name, value) {
  const path = NodePath.join(temporary, name);
  NodeFS.writeFileSync(path, JSON.stringify(value));
  return path;
}

const serverFiles = {
  // Jones production (100 non-empty lines) and one substantial test (90 lines, 4 tests).
  "apps/server/src/jones/feature/Service.ts": lines(100),
  "apps/server/src/jones/feature/Service.test.ts": `${tests(4)}${lines(86)}`,
  // Upstream sources are ignored entirely.
  "apps/server/src/upstream/Thing.ts": lines(500),
  "apps/server/src/upstream/Thing.test.ts": tests(1),
};
const serverPaths = {
  "apps/server/src/jones/feature/Service.ts": "jones-owned",
  "apps/server/src/jones/feature/Service.test.ts": "jones-owned",
};

NodeTest.test("passes a fixture within budget and ignores upstream sources", () => {
  const root = fixture({ files: serverFiles, paths: serverPaths });
  const result = run(["--check"], { root, configPath: writeJson("pass.json", config()) });
  NodeAssert.equal(result.exitCode, 0, result.output);
  NodeAssert.match(result.output, /OK \(5 suites within budget\)/);
  NodeAssert.deepEqual(
    { ...result.measured["apps/server"], tinyFiles: undefined },
    {
      jonesTestFiles: 1,
      jonesTinyTestFiles: 0,
      jonesTestLoc: 90,
      jonesProdLoc: 100,
      jonesTestToProdLocRatio: 0.9,
      tinyFiles: undefined,
    },
  );
  NodeAssert.equal(result.measured["apps/web"].jonesTestFiles, 0);
});

NodeTest.test("reports a test file-count breach with guidance", () => {
  const root = fixture({
    files: {
      ...serverFiles,
      "apps/server/src/jones/feature/Other.test.ts": `${tests(4)}${lines(90)}`,
    },
    paths: { ...serverPaths, "apps/server/src/jones/feature/Other.test.ts": "jones-owned" },
  });
  const result = run([], {
    root,
    configPath: writeJson("count.json", config({ "apps/server": { maxJonesTestFiles: 1 } })),
  });
  NodeAssert.equal(result.exitCode, 1);
  NodeAssert.match(
    result.output,
    /FAIL suite=apps\/server metric=jonesTestFiles actual=2 budget=1/,
  );
  NodeAssert.ok(result.output.includes(`Guidance: ${guidance}`));
});

NodeTest.test("counts tiny files by size and registrations and lists offenders", () => {
  const root = fixture({
    files: {
      ...serverFiles,
      // Tiny: under 80 non-empty lines with at most 3 tests; blank lines do not count.
      "apps/web/src/jones/a/Small.test.ts": tests(3, "\n\n\n"),
      "apps/web/src/jones/a/Smaller.browser.test.tsx": tests(1),
      // Not tiny: four registrations, or 80 non-empty lines.
      "apps/web/src/jones/a/Many.test.ts": tests(4),
      "apps/web/src/jones/a/Long.test.ts": `${tests(1)}${lines(79)}`,
      // Standalone node tests and documented exceptions are exempt.
      "apps/web/src/jones/a/Tool.node-test.mjs": tests(1),
      "apps/web/src/jones/a/Excepted.test.ts": tests(1),
      // Jones tests placed in upstream directories still count.
      "apps/web/src/components/Upstream.jones.test.tsx": tests(2),
    },
    paths: {
      ...serverPaths,
      "apps/web/src/components/Upstream.jones.test.tsx": "jones-tests-in-upstream",
    },
    owned: ["apps/web/src/jones/a/"],
  });
  const exception = { path: "apps/web/src/jones/a/Excepted.test.ts", reason: "fixture" };
  const result = run([], {
    root,
    configPath: writeJson(
      "tiny.json",
      config({ "apps/web": { maxJonesTinyTestFiles: 2 } }, { tinyFileExceptions: [exception] }),
    ),
  });
  NodeAssert.equal(result.exitCode, 1);
  const web = result.measured["apps/web"];
  NodeAssert.equal(web.jonesTestFiles, 7);
  NodeAssert.deepEqual(
    web.tinyFiles.map(({ path }) => path),
    [
      "apps/web/src/jones/a/Smaller.browser.test.tsx",
      "apps/web/src/components/Upstream.jones.test.tsx",
      "apps/web/src/jones/a/Small.test.ts",
    ],
  );
  NodeAssert.match(result.output, /metric=jonesTinyTestFiles actual=3 budget=2/);
  NodeAssert.match(result.output, /Smaller\.browser\.test\.tsx \(1 lines, 1 tests\)/);
  NodeAssert.match(result.output, /Consolidate new test cases into an existing sibling/);
});

NodeTest.test("reports a test-to-production LOC ratio breach", () => {
  const root = fixture({
    files: {
      "apps/desktop/src/jones/x/Core.ts": lines(10),
      "apps/desktop/src/jones/x/Core.test.ts": `${tests(4)}${lines(16)}`,
      // Testkits count on the test side; fixture directories and declarations count nowhere.
      "apps/desktop/src/jones/x/Core.testkit.ts": lines(10),
      "apps/desktop/src/jones/x/fixtures/data.ts": lines(400),
      "apps/desktop/src/jones/x/types.d.ts": lines(400),
      // A fragment hook is an upstream file, whatever the inventory says.
      "apps/desktop/src/Hooked.test.ts": tests(1),
    },
    paths: { "apps/desktop/src/Hooked.test.ts": "jones-owned" },
    fragments: [
      { jonesOwnedPaths: ["apps/desktop/src/jones/x/"] },
      { hookPaths: ["apps/desktop/src/Hooked.test.ts"] },
    ],
  });
  const result = run([], {
    root,
    configPath: writeJson(
      "ratio.json",
      config({ "apps/desktop": { maxJonesTestToProdLocRatio: 2.5 } }),
    ),
  });
  NodeAssert.equal(result.exitCode, 1);
  NodeAssert.equal(result.measured["apps/desktop"].jonesTestFiles, 1);
  NodeAssert.equal(result.measured["apps/desktop"].jonesTestLoc, 30);
  NodeAssert.equal(result.measured["apps/desktop"].jonesProdLoc, 10);
  NodeAssert.match(
    result.output,
    /suite=apps\/desktop metric=jonesTestToProdLocRatio actual=3 budget=2\.5/,
  );
});

NodeTest.test("checks runtime budgets only when timings are supplied", () => {
  const root = fixture({ files: serverFiles, paths: serverPaths });
  const configPath = writeJson(
    "runtime.json",
    config({ "apps/mobile": { maxRuntimeSeconds: 300 } }),
  );
  const timings = writeJson("timings.json", {
    schema: "jones.test-economy-timings/v1",
    source: "fixture",
    suites: { "apps/mobile": 301.5, "apps/server": 100 },
  });
  NodeAssert.equal(run([], { root, configPath }).exitCode, 0);
  const result = run(["--timings", timings], { root, configPath });
  NodeAssert.equal(result.exitCode, 1);
  NodeAssert.match(
    result.output,
    /suite=apps\/mobile metric=runtimeSeconds actual=301\.5 budget=300/,
  );
  NodeAssert.throws(
    () => parseTimings({ schema: "jones.test-economy-timings/v1", suites: { "apps/cli": 1 } }),
    /unknown suite apps\/cli/,
  );
  NodeAssert.throws(
    () => parseTimings({ schema: "jones.test-economy-timings/v1", suites: { "apps/web": -1 } }),
    /non-negative number/,
  );
  NodeAssert.throws(() => parseTimings({ suites: {} }), /missing schema/);
});

NodeTest.test("rejects malformed configuration", () => {
  const valid = config();
  const cases = [
    [{ ...valid, schema: "jones.test-economy-budget/v2" }, /schema must be/],
    [{ ...valid, extra: true }, /unknown key extra/],
    [
      { ...valid, budgets: { ...valid.budgets, "apps/server": undefined } },
      /budgets\.apps\/server must be an object/,
    ],
    [
      { ...valid, budgets: { ...valid.budgets, "apps/cli": valid.budgets["apps/web"] } },
      /unknown key apps\/cli/,
    ],
    [
      {
        ...valid,
        budgets: {
          ...valid.budgets,
          "apps/web": { ...valid.budgets["apps/web"], maxJonesTestFiles: 1.5 },
        },
      },
      /maxJonesTestFiles must be a non-negative integer/,
    ],
    [
      {
        ...valid,
        budgets: {
          ...valid.budgets,
          "apps/web": { ...valid.budgets["apps/web"], maxRuntimeSeconds: 0 },
        },
      },
      /maxRuntimeSeconds must be a positive integer/,
    ],
    [
      {
        ...valid,
        budgets: {
          ...valid.budgets,
          "apps/web": { ...valid.budgets["apps/web"], maxJonesTestFiles: 11 },
        },
      },
      /exceeds baseline \+ headroom \(10\)/,
    ],
    [{ ...valid, baseline: { ...valid.baseline, commit: "main" } }, /full commit SHA/],
    [{ ...valid, tinyFileExceptions: [{ path: "apps/web/a.test.ts" }] }, /missing reason/],
    [
      { ...valid, tinyFileExceptions: [{ path: "docs/a.test.ts", reason: "x" }] },
      /inside a tracked suite/,
    ],
  ];
  for (const [value, pattern] of cases) NodeAssert.throws(() => parseConfig(value), pattern);
  NodeAssert.doesNotThrow(() => parseConfig(valid));
});

NodeTest.test("counts registrations, classifies support files and rounds ceilings", () => {
  NodeAssert.equal(
    countRegistrations(
      [
        'it("a", () => {});',
        'it.effect("b", () => Effect.void);',
        'it.each([1, 2])("c %s", () => {});',
        'NodeTest.test("d", () => {});',
        "test.skipIf(process.platform === 'win32')('e', () => {});",
        'describe("group", () => { pattern.test("x"); submit(); });',
      ].join("\n"),
    ),
    5,
  );
  for (const name of [
    "apps/server/src/jones/a/Store.testkit.ts",
    "apps/server/src/jones/a/testFixtures.ts",
    "apps/server/src/jones/a/Store.cases.ts",
    "apps/web/src/test/reactHookHarness.ts",
    "apps/server/src/jones/a/Seam.node-test-support.mjs",
  ])
    NodeAssert.ok(isTestSupport(name), name);
  for (const name of [
    "apps/server/src/jones/a/OutputAttestation.ts",
    "apps/server/src/jones/a/platformSupport.ts",
    "apps/server/src/jones/a/testable.ts",
  ])
    NodeAssert.ok(!isTestSupport(name), name);
  NodeAssert.equal(ceilingFor("jonesTestToProdLocRatio", 1.5, 0.04), 1.54);
  NodeAssert.equal(ceilingFor("jonesTestToProdLocRatio", 2.695, 0.04), 2.74);
  NodeAssert.equal(ceilingFor("jonesTestFiles", 1014, 6), 1020);
});

NodeTest.test("report shows headroom and ratchet opportunities", () => {
  const parsed = parseConfig(
    config({ "apps/server": { maxJonesTestFiles: 4, maxJonesTinyTestFiles: 2 } }),
  );
  const root = fixture({ files: serverFiles, paths: serverPaths });
  const measured = scanRepository(root, parsed);
  NodeAssert.deepEqual(checkBudgets(parsed, measured), []);
  const report = formatReport(parsed, measured, { "apps/server": 90 });
  NodeAssert.match(
    report,
    /\| apps\/server \| 1 \/ 4 \(\+3\) \| 0 \/ 2 \(\+2\) \| 90 \| 100 \| 0\.9 \/ 5 \(\+4\.1\) \| 90 \/ 600 \(\+510\) \|/,
  );
  NodeAssert.match(
    report,
    /Ratchet: apps\/server jonesTestFiles is 1, below baseline 4; lower maxJonesTestFiles from 4 to 1/,
  );
});

NodeTest.test("CLI exits 1 on a breach and 2 on invalid input", () => {
  const root = fixture({ files: serverFiles, paths: serverPaths });
  const breach = NodeChildProcess.spawnSync(
    process.execPath,
    [
      script,
      "--report",
      "--root",
      root,
      "--config",
      writeJson("cli.json", config({ "apps/server": { maxJonesTestFiles: 0 } })),
    ],
    { encoding: "utf8" },
  );
  NodeAssert.equal(breach.status, 1, breach.stderr);
  NodeAssert.match(breach.stderr, /\| apps\/server \| 1 \/ 0 \(-1\)/);
  NodeAssert.match(
    breach.stderr,
    /FAIL suite=apps\/server metric=jonesTestFiles actual=1 budget=0/,
  );
  const invalid = NodeChildProcess.spawnSync(process.execPath, [script, "--unknown"], {
    encoding: "utf8",
  });
  NodeAssert.equal(invalid.status, 2);
  NodeAssert.match(invalid.stderr, /unknown argument --unknown/);
});

// The live repository must stay within the committed budgets in test-economy-budget.json.
NodeTest.test("live repository is within the committed test-economy budget", () => {
  const result = run(["--check"]);
  NodeAssert.equal(result.exitCode, 0, result.output);
  for (const suite of suites) NodeAssert.ok(result.measured[suite].jonesTestFiles > 0, suite);
});
