import { assert, it } from "@effect/vitest";
import type { PullRequestCheckObservation } from "@t3tools/contracts/jones/pullRequestCheckObservation";
import type { PullRequestCheck } from "@t3tools/contracts/pullRequest";
import {
  baselineIsNews,
  classifyCheckObservation,
  evaluateObservedChecks,
  LATE_BASELINE_MS,
  observationInFlight,
  startsAwaitingChecks,
} from "./checkObservation.ts";

const observation: PullRequestCheckObservation = {
  headSha: "head",
  enumerationComplete: true,
  workflowState: "complete",
  requiredSetKnown: false,
  requiredState: "unknown",
  requiredChecks: [],
};
const check = (
  name: string,
  status: PullRequestCheck["status"],
  required = false,
): PullRequestCheck => ({ name, status, required, description: null, url: null });
const initial = {
  headSha: "head",
  checks: [] as ReadonlyArray<PullRequestCheck>,
  observation,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  owedChecks: [],
};

it("never treats skipped-only, neutral-only, active-workflow or unknown enumeration as completion", () => {
  for (const checks of [
    [check("a", "skipped"), check("b", "skipped"), check("c", "skipped")],
    [check("a", "neutral")],
  ])
    assert.isFalse(classifyCheckObservation("head", checks, observation).ready);
  for (const override of [
    { workflowState: "pending" as const },
    { enumerationComplete: false },
    { headSha: "older" },
  ])
    assert.isFalse(
      classifyCheckObservation("head", [check("advisory", "success")], {
        ...observation,
        ...override,
      }).ready,
    );
});

it("requires the complete bound gate even when every visible row is required and successful", () => {
  const bound = { ...observation, requiredSetKnown: true, requiredChecks: ["Check"] };
  for (const requiredState of ["unknown", "missing", "pending", "failure"] as const)
    assert.isFalse(
      classifyCheckObservation("head", [check("classifier", "success", true)], {
        ...bound,
        requiredState,
      }).ready,
    );
  assert.isTrue(
    classifyCheckObservation("head", [check("Check", "success", false)], {
      ...bound,
      requiredState: "success",
    }).ready,
  );
});

it("wakes once for a later successful name even if required is false", () => {
  const first = evaluateObservedChecks({ ...initial, checks: [check("advisory", "success")] });
  const later = {
    ...initial,
    ...first,
    checks: [check("advisory", "success"), check("Check", "success", false)],
  };
  const second = evaluateObservedChecks(later);
  assert.isDefined(first.pass);
  assert.isDefined(second.pass);
  assert.isUndefined(evaluateObservedChecks({ ...later, ...second }).pass);
});

it("wakes again after a positively observed rerun while preserving partial-read dedupe", () => {
  const green = { ...initial, checks: [check("test", "success")] };
  const first = evaluateObservedChecks(green);
  const rerun = evaluateObservedChecks({
    ...green,
    ...first,
    checks: [check("test", "pending")],
    observation: { ...observation, workflowState: "pending" },
  });
  assert.isFalse(rerun.passed);
  assert.isDefined(evaluateObservedChecks({ ...green, ...rerun }).pass);
});

it("reports a new failed attempt after a partial read, keeping the same job quiet otherwise", () => {
  const failure = {
    ...check("build", "failure"),
    jonesWatchKey: "check:1:2:build",
    attemptId: "one",
  };
  const first = evaluateObservedChecks({ ...initial, checks: [failure] });
  const partial = evaluateObservedChecks({
    ...initial,
    ...first,
    checks: [check("test", "success")],
    observation: { ...observation, enumerationComplete: false },
  });
  assert.deepEqual(partial.failedAttemptIds, ["one"]);
  const retry = { ...failure, attemptId: "two" };
  const again = evaluateObservedChecks({ ...initial, ...partial, checks: [retry] });
  assert.deepEqual(again.newlyFailed, [retry]);
  assert.deepEqual(
    evaluateObservedChecks({ ...initial, ...again, checks: [retry] }).newlyFailed,
    [],
  );
});

it("rearms only failures contradicted by a same-head partial read", () => {
  const failed = [check("lint", "failure"), check("test", "failure")];
  const first = evaluateObservedChecks({ ...initial, checks: failed });
  const partial = evaluateObservedChecks({
    ...initial,
    ...first,
    observation: { ...observation, enumerationComplete: false },
    checks: [check("test", "success")],
  });
  assert.deepEqual(partial.changes, []);
  const again = evaluateObservedChecks({ ...initial, ...partial, checks: failed });
  assert.deepEqual(again.newlyFailed, [failed[1]]);
});

it("reports recovery when a partial read shows a previous pass running again", () => {
  const green = { ...initial, checks: [check("test", "success"), check("lint", "success")] };
  const first = evaluateObservedChecks(green);
  const partial = evaluateObservedChecks({
    ...green,
    ...first,
    observation: { ...observation, enumerationComplete: false },
    checks: [check("test", "pending")],
  });
  assert.deepEqual(partial.passedChecks, ["lint"]);
  const recovered = evaluateObservedChecks({ ...green, ...partial });
  assert.isDefined(recovered.pass);
  assert.isUndefined(evaluateObservedChecks({ ...green, ...recovered }).pass);
});

it("deduplicates a renamed failure without hiding a failing namesake", () => {
  const job = { ...check("test", "failure"), jonesWatchKey: "suite-1:test" };
  const sibling = { ...check("test (other)", "failure"), jonesWatchKey: "suite-2:test" };
  const first = evaluateObservedChecks({ ...initial, checks: [job] });
  const both = evaluateObservedChecks({
    ...initial,
    ...first,
    checks: [{ ...job, name: "test (CI)" }, sibling],
  });
  assert.deepEqual(both.newlyFailed, [sibling]);
  const partial = evaluateObservedChecks({
    ...initial,
    ...both,
    observation: { ...observation, enumerationComplete: false },
    checks: [job],
  });
  assert.deepEqual(partial.changes, []);
});

it("keeps a known failure quiet across older watch data and a GraphQL-only fallback", () => {
  const row = check("lint", "failure");
  const keyed = { ...row, jonesWatchKey: "check:10:1:lint" };
  const saved = evaluateObservedChecks({ ...initial, checks: [row] });
  const rest = evaluateObservedChecks({ ...initial, ...saved, checks: [keyed] });
  assert.deepEqual(rest.changes, []);
  const fallback = evaluateObservedChecks({
    ...initial,
    ...rest,
    observation: { ...observation, enumerationComplete: false },
    checks: [row],
  });
  assert.deepEqual(fallback.changes, []);
  assert.deepEqual(fallback.failedChecks, rest.failedChecks);
});

it("owes a later completion after the bound gate passes with pending advisory checks", () => {
  const bound = {
    ...observation,
    requiredSetKnown: true,
    requiredState: "success" as const,
    requiredChecks: ["Check"],
  };
  const first = evaluateObservedChecks({
    ...initial,
    observation: { ...bound, workflowState: "pending" },
    checks: [check("Check", "success"), check("advisory", "pending")],
  });
  const settled = evaluateObservedChecks({
    ...initial,
    ...first,
    observation: bound,
    checks: [check("Check", "success"), check("advisory", "success")],
  });
  assert.isDefined(first.pass);
  assert.isDefined(settled.pass);
  assert.isFalse(observationInFlight({ ...bound, requiredState: "failure" }));
  assert.isTrue(observationInFlight({ ...bound, requiredState: "missing" }));
});

it("does not spend the advisory completion wake on a failure before recovery", () => {
  const bound = {
    ...observation,
    requiredSetKnown: true,
    requiredState: "success" as const,
    requiredChecks: ["Check"],
  };
  const checks = (status: PullRequestCheck["status"]) => [
    check("Check", "success"),
    check("advisory", status),
  ];
  const first = evaluateObservedChecks({
    ...initial,
    observation: { ...bound, workflowState: "pending" },
    checks: checks("pending"),
  });
  const failed = evaluateObservedChecks({
    ...initial,
    ...first,
    observation: bound,
    checks: checks("failure"),
  });
  assert.deepEqual(
    failed.changes.map(({ kind }) => kind),
    ["checks-failed"],
  );
  const green = { ...initial, observation: bound, checks: checks("success") };
  const recovered = evaluateObservedChecks({ ...green, ...failed });
  assert.isDefined(recovered.pass);
  assert.deepEqual(evaluateObservedChecks({ ...green, ...recovered }).changes, []);
});

it("separates successful, skipped and neutral counts in observed-only completion", () => {
  const result = evaluateObservedChecks({
    ...initial,
    checks: [check("a", "success"), check("b", "skipped"), check("c", "neutral")],
  });
  assert.deepEqual(result.pass?.observed, { successful: 1, skipped: 1, neutral: 1 });
  assert.isFalse(result.pass?.required);
});

it("hides a baseline's results unless checks ran at the start or the read came late", () => {
  const failing = { ...initial, checks: [check("test", "failure")], baseline: true };
  assert.deepEqual(evaluateObservedChecks(failing).changes, []);
  assert.deepEqual(
    evaluateObservedChecks({ ...failing, baselineIsNews: true }).changes.map(({ kind }) => kind),
    ["checks-failed"],
  );
  const green = { ...initial, checks: [check("test", "success")], baseline: true };
  assert.deepEqual(evaluateObservedChecks(green).changes, []);
  assert.deepEqual(
    evaluateObservedChecks({ ...green, baselineIsNews: true }).changes.map(({ kind }) => kind),
    ["checks-passed"],
  );
  // A gate that passed while optional checks still run was not what the watch waited for.
  const bound = {
    ...observation,
    requiredSetKnown: true,
    requiredState: "success" as const,
    requiredChecks: ["Check"],
    workflowState: "pending" as const,
  };
  assert.deepEqual(
    evaluateObservedChecks({
      ...initial,
      observation: bound,
      checks: [check("Check", "success"), check("advisory", "pending")],
      baseline: true,
      baselineIsNews: true,
    }).changes,
    [],
  );
});

it("reads a baseline as news only when checks ran at the start or the read was delayed", () => {
  const startedAt = "2026-12-01T00:00:00.000Z";
  const at = Date.parse(startedAt);
  assert.isFalse(baselineIsNews({ startedAt }, at + 1_000));
  assert.isTrue(baselineIsNews({ startedAt, checksPending: true }, at + 1_000));
  assert.isTrue(baselineIsNews({ startedAt, checksPending: false }, at + LATE_BASELINE_MS));
});

it("reports a failed gate once more when every check has finished", () => {
  const running = evaluateObservedChecks({
    ...initial,
    observation: { ...observation, workflowState: "pending" },
    checks: [check("lint", "failure"), check("test", "pending")],
  });
  assert.deepEqual(
    running.changes.map(({ kind }) => kind),
    ["checks-failed"],
  );
  assert.deepEqual(running.owedChecks, ["lint"]);
  // A partial read proves nothing finished, so the wake stays owed.
  const partial = evaluateObservedChecks({
    ...initial,
    ...running,
    observation: { ...observation, enumerationComplete: false },
    checks: [check("lint", "failure"), check("test", "success")],
  });
  assert.deepEqual(partial.changes, []);
  assert.deepEqual(partial.owedChecks, ["lint"]);
  const finished = evaluateObservedChecks({
    ...initial,
    ...partial,
    checks: [check("lint", "failure"), check("test", "success")],
  });
  assert.deepEqual(finished.changes, [
    { kind: "checks-finished", passed: 1, failing: [check("lint", "failure")] },
  ]);
  assert.deepEqual(finished.owedChecks, []);
  assert.deepEqual(evaluateObservedChecks({ ...initial, ...finished }).changes, []);
});

it("does not repeat a failure that finished in the read that first saw it", () => {
  const result = evaluateObservedChecks({
    ...initial,
    checks: [check("lint", "failure"), check("test", "success")],
  });
  assert.deepEqual(
    result.changes.map(({ kind }) => kind),
    ["checks-failed"],
  );
  assert.deepEqual(result.owedChecks, []);
});

it("keeps a held check unresolved until it has a result", () => {
  const failed = check("lint", "failure");
  const held = check("deploy", "action-required");
  const first = evaluateObservedChecks({ ...initial, checks: [failed, held] });
  assert.deepEqual(first.changes, [{ kind: "checks-failed", failed: [failed] }]);
  assert.deepEqual(first.failedChecks, ["lint"]);
  assert.deepEqual(first.owedChecks, ["lint"]);
  assert.isFalse(
    classifyCheckObservation("head", [check("lint", "success"), held], observation).ready,
  );

  const finished = { ...initial, ...first, checks: [failed, check("deploy", "success")] };
  const next = evaluateObservedChecks(finished);
  assert.deepEqual(next.changes, [{ kind: "checks-finished", passed: 1, failing: [failed] }]);
  assert.deepEqual(evaluateObservedChecks({ ...finished, ...next }).changes, []);
});

it("counts a held advisory check toward completion only after approval and success", () => {
  const required = check("Check", "success", true);
  const bound = {
    ...observation,
    requiredSetKnown: true,
    requiredState: "success" as const,
    requiredChecks: [required.name],
  };
  const first = evaluateObservedChecks({
    ...initial,
    observation: bound,
    checks: [required, check("deploy", "action-required")],
  });
  assert.isDefined(first.pass);
  assert.deepEqual(first.changes, [first.pass!]);
  assert.deepEqual(first.passedChecks, [required.name]);
  // A first read still reports the gate that passed while the watch waited; nothing later would.
  const late = evaluateObservedChecks({
    ...initial,
    observation: bound,
    checks: [required, check("deploy", "action-required")],
    baseline: true,
    baselineIsNews: true,
  });
  assert.deepEqual(late.changes, [first.pass!]);

  const next = evaluateObservedChecks({
    ...initial,
    ...first,
    observation: bound,
    checks: [required, check("deploy", "success")],
  });
  assert.deepEqual(next.pass?.observed, { successful: 2, skipped: 0, neutral: 0 });
});

it("treats a host with no check summary yet as awaiting checks, not as a known baseline", () => {
  assert.isTrue(startsAwaitingChecks(null, undefined));
  assert.isTrue(startsAwaitingChecks("pending", undefined));
  for (const known of ["passing", "failing", undefined] as const)
    assert.isFalse(startsAwaitingChecks(known, undefined));
  // A watch that already read its checks knows what it told, so an empty summary adds no wait.
  assert.isFalse(startsAwaitingChecks(null, {}));
  assert.isTrue(startsAwaitingChecks(null, { awaitingBaseline: "checks" }));
});

it.each(["complete", "partial", "partial without the remaining failure"])(
  "still owes one completion after a %s read shows one of two failures recovering",
  (read) => {
    const both = [check("lint", "failure"), check("test", "failure")];
    const settled = [check("lint", "success"), check("test", "failure")];
    const told = evaluateObservedChecks({ ...initial, checks: both });
    const recovering = evaluateObservedChecks({
      ...initial,
      ...told,
      observation:
        read === "complete"
          ? { ...observation, workflowState: "pending" }
          : { ...observation, enumerationComplete: false },
      checks: read === "partial without the remaining failure" ? settled.slice(0, 1) : settled,
    });
    assert.deepEqual(recovering.changes, []);
    const finished = evaluateObservedChecks({ ...initial, ...recovering, checks: settled });
    assert.deepEqual(finished.changes, [
      { kind: "checks-finished", passed: 1, failing: [settled[1]!] },
    ]);
    // The debt is spent: neither another partial read nor another full one repeats it.
    const partial = evaluateObservedChecks({
      ...initial,
      ...finished,
      observation: { ...observation, enumerationComplete: false },
      checks: settled,
    });
    assert.deepEqual(partial.changes, []);
    assert.deepEqual(
      evaluateObservedChecks({ ...initial, ...partial, checks: settled }).changes,
      [],
    );
  },
);

it("names the required checks a finished report has not seen, once", () => {
  const bound = { ...observation, requiredSetKnown: true, requiredChecks: ["Check"] };
  const running = evaluateObservedChecks({
    ...initial,
    observation: { ...bound, requiredState: "missing", workflowState: "pending" },
    checks: [check("lint", "failure"), check("test", "pending")],
  });
  const checks = [check("lint", "failure"), check("test", "success")];
  for (const requiredState of ["missing", "unknown"] as const) {
    const input = { ...initial, observation: { ...bound, requiredState }, checks };
    const finished = evaluateObservedChecks({ ...input, ...running });
    assert.deepEqual(finished.changes, [
      { kind: "checks-finished", passed: 1, failing: [checks[0]!], awaiting: ["Check"] },
    ]);
    assert.deepEqual(evaluateObservedChecks({ ...input, ...finished }).changes, []);
  }
  const reported = evaluateObservedChecks({
    ...initial,
    ...running,
    observation: { ...bound, requiredState: "failure" },
    checks,
  });
  assert.deepEqual(reported.changes, [
    { kind: "checks-finished", passed: 1, failing: [checks[0]!] },
  ]);
});

it("announces a first failure once after an empty start summary, never one the start reported", () => {
  const startedAt = "2026-12-01T00:00:00.000Z";
  const first = (summary: "failing" | null) =>
    evaluateObservedChecks({
      ...initial,
      checks: [check("test", "failure")],
      baseline: true,
      baselineIsNews: baselineIsNews(
        { startedAt, checksPending: startsAwaitingChecks(summary, undefined) },
        Date.parse(startedAt) + 1_000,
      ),
    });
  const unknown = first(null);
  assert.deepEqual(
    unknown.changes.map(({ kind }) => kind),
    ["checks-failed"],
  );
  assert.deepEqual(first("failing").changes, []);
  for (const seen of [unknown, first("failing")])
    assert.deepEqual(
      evaluateObservedChecks({ ...initial, ...seen, checks: [check("test", "failure")] }).changes,
      [],
    );
});
