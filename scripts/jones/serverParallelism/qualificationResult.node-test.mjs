import { nativeBlockTestProof } from "./native-block-proof-fixture.mjs";
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import {
  aggregateQualification,
  commandsSucceeded,
  outcomePredicate,
  qualificationDecision,
  requiredNativePredicates,
  nativeBlockMatrixDecision,
} from "./qualificationResult.mjs";

NodeTest.test("baseline cleanup requires retirement of the requested macOS sampler", async (t) => {
  const runner = await NodeFSP.readFile(new URL("./ci-run.mjs", import.meta.url), "utf8");
  const baselineFunctions = runner.match(
    /function requireRetirement\([\s\S]*?(?=\/\/ Score the second baseline)/,
  );
  NodeAssert.ok(baselineFunctions);
  const cases = [
    {
      name: "uncaptured exit",
      exit: { capturedExit: false, code: null, signal: null },
      cleanupProved: false,
      outcome: "failed",
    },
    {
      name: "captured exit code 2",
      exit: { capturedExit: true, code: 2, signal: null },
      cleanupProved: true,
      outcome: "failed",
    },
    { name: "missing receipt", cleanupProved: false, outcome: "failed" },
    {
      name: "clean exit",
      exit: { capturedExit: true, code: 0, signal: null },
      cleanupProved: true,
      outcome: "passed",
    },
    { name: "no helper requested", requested: false, cleanupProved: true, outcome: "passed" },
  ];
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "baseline-cleanup-test-"));
  t.after(() => NodeFSP.rm(root, { recursive: true }));
  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      const output = await NodeFSP.mkdtemp(NodePath.join(root, "report-"));
      const scratch = await NodeFSP.realpath(
        await NodeFSP.mkdtemp(NodePath.join(root, "jones-sp-baseline-")),
      );
      const results = [];
      const predicates = {};
      const runBaseline = NodeVM.runInNewContext(
        `${baselineFunctions[0]}\nrunBaseline`,
        {
          NodeFSP,
          NodePath,
          outcomePredicate,
          output,
          env: { JONES_SP_MAC_RESOURCE_SAMPLER: fixture.requested === false ? undefined : "1" },
          process: { env: { TMPDIR: root } },
          writerTiming: false,
          admissionClosed: false,
          results,
          reports: [],
          predicates,
          async node(name, args) {
            await NodeFSP.writeFile(
              args[1],
              JSON.stringify({
                scratch,
                outcome: "passed",
                observer: fixture.exit ? { exit: fixture.exit } : null,
              }),
            );
            results.push({ name, code: 0, capturedExit: true });
          },
        },
        { timeout: 1000 },
      );
      if (fixture.cleanupProved) {
        await runBaseline("laptop");
        await NodeAssert.rejects(NodeFSP.stat(scratch), { code: "ENOENT" });
        NodeAssert.equal(predicates.nativeRetirement, undefined);
      } else {
        await NodeAssert.rejects(runBaseline("laptop"), /retirement unproved.*closing admission/);
        NodeAssert.equal((await NodeFSP.stat(scratch)).isDirectory(), true);
        NodeAssert.equal(predicates.nativeRetirement, "unknown");
      }
      const report = JSON.parse(
        await NodeFSP.readFile(NodePath.join(output, "baseline-laptop.json"), "utf8"),
      );
      NodeAssert.equal(report.cleanupProved, fixture.cleanupProved);
      NodeAssert.equal(report.outcome, fixture.outcome);
      NodeAssert.equal(predicates["baseline-laptop"], fixture.outcome === "passed");
    });
  }
});

NodeTest.test("a failed resource sample after valid overlap fails the entry gate", () => {
  NodeAssert.equal(
    qualificationDecision({
      productiveOverlap: true,
      resourcesComplete: false,
      childRssWithinBudget: "unknown",
    }).passed,
    false,
  );
});
NodeTest.test("complete but over-budget samples fail and absent comparisons remain unknown", () => {
  NodeAssert.equal(
    qualificationDecision({ resourcesComplete: true, childRssWithinBudget: false }).outcome,
    "failed",
  );
  NodeAssert.equal(
    qualificationDecision({ resourcesComplete: true, writerTarget: "unknown" }).outcome,
    "unknown",
  );
  NodeAssert.equal(qualificationDecision({}).passed, false);
  NodeAssert.equal(
    qualificationDecision({ resourcesComplete: true, childRssWithinBudget: true }).passed,
    true,
  );
});

NodeTest.test("missing required predicates cannot qualify even after useful overlap", () => {
  const decision = qualificationDecision({ productiveOverlap: true }, requiredNativePredicates);
  NodeAssert.equal(decision.passed, false);
  NodeAssert.ok(decision.unknown.includes("resourcesComplete"));
});

NodeTest.test(
  "native block fan-in rejects successful subprocesses, skips, missing cases and duplicate bindings",
  () => {
    const bindings = ["linux-x64", "macos-arm64"].flatMap((os) =>
      ["source", "bundle", "electron", "sea"].flatMap((form) =>
        ["laptop", "vps"].map((profile) => ({ os, form, profile, build: "a".repeat(64) })),
      ),
    );
    NodeAssert.equal(bindings.length, 16);
    NodeAssert.equal(nativeBlockMatrixDecision([], bindings).predicate, "unknown");
    NodeAssert.equal(
      nativeBlockMatrixDecision([{ code: 0, outcome: "passed" }], bindings).predicate,
      "unknown",
    );
    const skips = bindings.map((binding) => ({
      proof: binding,
      skipped: true,
      artifactsVerified: false,
    }));
    NodeAssert.equal(nativeBlockMatrixDecision(skips, bindings).predicate, "unknown");
    NodeAssert.equal(nativeBlockMatrixDecision(skips.slice(1), bindings).predicate, "unknown");
    NodeAssert.equal(
      nativeBlockMatrixDecision([...skips, skips[0]], bindings).predicate,
      "unknown",
    );
    NodeAssert.equal(
      nativeBlockMatrixDecision(skips, [bindings[0], bindings[0]]).predicate,
      "unknown",
    );
    NodeAssert.equal(nativeBlockMatrixDecision([], []).predicate, "unknown");
    const os = bindings.filter((binding) => binding.os === "linux-x64");
    NodeAssert.equal(nativeBlockMatrixDecision([], os).cases.length, 8);
    NodeAssert.equal(nativeBlockMatrixDecision(skips, bindings).cases.length, 16);
  },
);

NodeTest.test(
  "native block requires verified explicit receipts in every per-OS and full-matrix cell",
  () => {
    const expected = ["linux-x64", "macos-arm64"].flatMap((os) =>
      ["source", "bundle", "electron", "sea"].flatMap((form) =>
        ["laptop", "vps"].map((profile) => ({ os, form, profile, build: "a".repeat(64) })),
      ),
    );
    const receipts = expected.map(({ build: _build, ...binding }) => {
      const proof = nativeBlockTestProof(binding);
      if (proof.profile === "vps") proof.allocation.registeredChildren.push(44);
      if (proof.os === "macos-arm64") proof.witness.method = "macos-native-stack";
      return { proof, artifactsVerified: true, outcome: "passed", predicate: true };
    });
    NodeAssert.equal(nativeBlockMatrixDecision(receipts, expected).predicate, true);
    for (const os of ["linux-x64", "macos-arm64"]) {
      const group = receipts.filter((value) => value.proof.os === os);
      NodeAssert.equal(group.length, 8);
      NodeAssert.equal(
        nativeBlockMatrixDecision(
          group,
          expected.filter((value) => value.os === os),
        ).predicate,
        true,
      );
    }
    NodeAssert.equal(nativeBlockMatrixDecision([receipts[0]], [expected[0]]).predicate, "unknown");
    NodeAssert.equal(
      nativeBlockMatrixDecision(
        receipts.map((value, i) => (i ? value : { ...value, skipped: true })),
        expected,
      ).predicate,
      "unknown",
    );
    NodeAssert.equal(nativeBlockMatrixDecision(receipts.slice(1), expected).predicate, "unknown");
    NodeAssert.equal(
      nativeBlockMatrixDecision([...receipts, receipts[0]], expected).predicate,
      "unknown",
    );
    NodeAssert.equal(
      nativeBlockMatrixDecision(
        receipts.map((value, i) => (i ? value : { ...value, artifactsVerified: false })),
        expected,
      ).predicate,
      "unknown",
    );
    receipts[0].proof.replacementUseful = false;
    NodeAssert.equal(nativeBlockMatrixDecision(receipts, expected).predicate, false);
  },
);

const lifecycle = (profiles, forms, cleanupProved = true) =>
  profiles.flatMap((profile) => [
    { name: `baseline-${profile}`, cleanupProved },
    { name: `baseline-calibration-${profile}`, cleanupProved },
    { name: `calibration-${profile}`, eligible: false },
    ...forms.flatMap((form) => [
      { name: `packaging-${form}-${profile}`, cleanupProved },
      { name: `native-${form}-${profile}`, cleanupProved },
    ]),
  ]);
const scopedPassing = {
  "baseline-laptop": true,
  "aaCalibration-laptop": true,
  "native-source-laptop": true,
  commandsSucceeded: true,
  completed: true,
  nativeExecutionAtParentLoss: "unknown",
};
const sourceEvidence = (overrides = {}) =>
  aggregateQualification({
    scope: "source-evidence",
    profiles: ["laptop", "vps"],
    forms: ["source"],
    predicates: scopedPassing,
    reports: lifecycle(["laptop", "vps"], ["source"]),
    results: [],
    blockReceipts: [],
    blockExpected: [],
    admissionClosed: false,
    ...overrides,
  });

NodeTest.test(
  "source-evidence gates on its own scope and reports full-matrix predicates unknown",
  () => {
    const decision = sourceEvidence();
    NodeAssert.equal(decision.passed, true);
    NodeAssert.equal(decision.scopedCleanupProved, true);
    NodeAssert.equal(decision.predicates.scopedCleanupProved, true);
    NodeAssert.equal(decision.qualifiesFullMatrix, false);
    NodeAssert.deepEqual(decision.fullMatrixPredicates, {
      cleanupProved: "unknown",
      fullMatrix: "unknown",
      nativeExecutionAtParentLoss: "unknown",
    });
    for (const name of ["cleanupProved", "fullMatrix", "nativeExecutionAtParentLoss"])
      NodeAssert.equal(name in decision.predicates, false);
  },
);

NodeTest.test("source-evidence still fails on unproved scoped cleanup or a failed report", () => {
  NodeAssert.equal(
    sourceEvidence({ reports: lifecycle(["laptop", "vps"], ["source"], false) }).failed.includes(
      "scopedCleanupProved",
    ),
    true,
  );
  NodeAssert.equal(
    sourceEvidence({ reports: lifecycle(["laptop"], ["source"]) }).predicates.scopedCleanupProved,
    false,
  );
  NodeAssert.equal(sourceEvidence({ admissionClosed: true }).passed, false);
  const failed = sourceEvidence({
    predicates: { ...scopedPassing, "aaCalibration-laptop": false },
  });
  NodeAssert.equal(failed.passed, false);
  NodeAssert.deepEqual(failed.failed, ["aaCalibration-laptop"]);
});

NodeTest.test("full scope still requires every full-matrix predicate", () => {
  const forms = ["source", "bundle", "electron", "sea"];
  const cells = ["laptop", "vps"].flatMap((profile) => forms.map((form) => ({ form, profile })));
  const full = (overrides = {}) =>
    aggregateQualification({
      scope: "full",
      profiles: ["laptop", "vps"],
      forms,
      predicates: { ...scopedPassing, nativeExecutionAtParentLoss: true },
      reports: lifecycle(["laptop", "vps"], forms),
      results: cells.map(({ form, profile }) => ({
        name: `fault-${form}-${profile}`,
        outcome: "passed",
        capturedExit: true,
      })),
      blockReceipts: cells.map(() => ({ cleanupProved: true })),
      blockExpected: cells,
      admissionClosed: false,
      ...overrides,
    });
  const passing = full();
  NodeAssert.equal(passing.passed, true);
  NodeAssert.equal(passing.qualifiesFullMatrix, true);
  NodeAssert.equal(passing.predicates.cleanupProved, true);
  NodeAssert.equal(full({ blockReceipts: [] }).failed.includes("cleanupProved"), true);
  NodeAssert.equal(full({ blockExpected: cells.slice(1) }).failed.includes("fullMatrix"), true);
  NodeAssert.deepEqual(
    full({ predicates: { ...scopedPassing, nativeExecutionAtParentLoss: "unknown" } }).unknown,
    ["nativeExecutionAtParentLoss"],
  );
  NodeAssert.equal(
    full({ reports: lifecycle(["laptop", "vps"], ["source"]) }).predicates.cleanupProved,
    false,
  );
});

NodeTest.test("a loop comparison failure alone no longer fails qualification", () => {
  NodeAssert.equal(requiredNativePredicates.includes("loopComparison"), false);
  const gating = Object.fromEntries(requiredNativePredicates.map((name) => [name, true]));
  // Shape written by qualify.mjs: the loop comparison sits beside the gate.
  const report = { predicates: gating, informationalPredicates: { loopComparison: false } };
  const native = qualificationDecision(report.predicates, requiredNativePredicates);
  NodeAssert.equal(native.passed, true);
  NodeAssert.equal(
    sourceEvidence({ predicates: { ...scopedPassing, "native-source-laptop": native.passed } })
      .passed,
    true,
  );
  // Any other comparative failure still fails.
  NodeAssert.deepEqual(
    qualificationDecision({ ...gating, writerP95Target: false }, requiredNativePredicates).failed,
    ["writerP95Target"],
  );
});

NodeTest.test("inconclusive comparisons are reported apart from failures and never pass", () => {
  const decision = qualificationDecision({ normalTargets: true, writerP95Target: "inconclusive" }, [
    "churnThroughput",
  ]);
  NodeAssert.equal(decision.outcome, "inconclusive");
  NodeAssert.equal(decision.passed, false);
  NodeAssert.deepEqual(decision.inconclusive, ["writerP95Target"]);
  NodeAssert.deepEqual(decision.unknown, ["churnThroughput"]);
  NodeAssert.equal(
    qualificationDecision({ writerP95Target: "inconclusive", normalTargets: false }).outcome,
    "failed",
  );
  NodeAssert.deepEqual(
    ["passed", "failed", "inconclusive", "unknown", undefined].map(outcomePredicate),
    [true, false, "inconclusive", "unknown", "unknown"],
  );
});

NodeTest.test("commandsSucceeded does not count a failure its own report already records", () => {
  const exit = (name, code) => ({
    name,
    code,
    capturedExit: true,
    outcome: code === 0 ? "passed" : "failed",
  });
  const results = [exit("deterministic", 0), exit("native-source-vps", 1)];
  NodeAssert.equal(
    commandsSucceeded(results, [{ name: "native-source-vps", outcome: "failed" }]),
    true,
  );
  NodeAssert.equal(
    commandsSucceeded(results, [{ name: "native-source-vps", outcome: "inconclusive" }]),
    true,
  );
  // Unreadable or passing reports, other exit codes, uncaptured exits and
  // reportless commands still count.
  NodeAssert.equal(
    commandsSucceeded(results, [{ name: "native-source-vps", outcome: "unknown", error: "x" }]),
    false,
  );
  NodeAssert.equal(
    commandsSucceeded(results, [{ name: "native-source-vps", outcome: "passed" }]),
    false,
  );
  NodeAssert.equal(
    commandsSucceeded(
      [exit("native-source-vps", 2)],
      [{ name: "native-source-vps", outcome: "failed" }],
    ),
    false,
  );
  NodeAssert.equal(
    commandsSucceeded(
      [{ ...exit("native-source-vps", 1), capturedExit: false }],
      [{ name: "native-source-vps", outcome: "failed" }],
    ),
    false,
  );
  NodeAssert.equal(commandsSucceeded([exit("deterministic", 1)], []), false);
  NodeAssert.equal(commandsSucceeded([], []), false);
});
