import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { GitHubRest } from "../server/GitHubRest.ts";
import { makeCheckObservationReader } from "./pullRequestCheckObservation.ts";

const sha = "a".repeat(40);
const input = {
  host: "github.com",
  repository: "Jones-Systems/Jones-Code",
  number: 610,
  headSha: sha,
  checks: [],
};
const head = (value = sha) => ({
  head: { sha: value, ref: "topic" },
  base: { ref: "main", repo: { full_name: input.repository } },
});
const run = (overrides = {}) => ({
  id: 1,
  workflow_id: 1,
  check_suite_id: 10,
  run_number: 1,
  run_attempt: 1,
  head_sha: sha,
  head_branch: "topic",
  path: ".github/workflows/ci.yml",
  name: "CI",
  event: "pull_request",
  status: "completed",
  conclusion: "success",
  ...overrides,
});
const check = (overrides = {}) => ({
  id: 1,
  name: "Check",
  head_sha: sha,
  status: "completed",
  conclusion: "success",
  details_url: "https://example.test/check",
  check_suite: { id: 10 },
  app: { id: 1, slug: "github-actions" },
  ...overrides,
});
const credential = () =>
  Effect.succeed({ token: Redacted.make("token"), fingerprint: "fingerprint" });
const fixture = (answer: (path: string) => unknown) =>
  Layer.mock(GitHubRest)({
    credential,
    rest: ({ path }) =>
      Effect.sync(() => ({
        status: 200,
        headers: {},
        body: JSON.stringify(answer(path)),
        truncated: false,
        invalidUtf8: false,
      })),
  });
const defaultAnswer = (path: string) =>
  path.includes("/pulls/")
    ? head()
    : path.includes("/check-runs")
      ? { total_count: 1, check_runs: [check()] }
      : path.includes("/statuses")
        ? []
        : { total_count: 1, workflow_runs: [run()] };

it.effect("paginates all workflow runs before proving the bound gate complete", () =>
  Effect.gen(function* () {
    const reader = yield* makeCheckObservationReader.pipe(
      Effect.provide(
        fixture((path) => {
          if (!path.includes("/actions/runs")) return defaultAnswer(path);
          return path.endsWith("page=1")
            ? {
                total_count: 101,
                workflow_runs: Array.from({ length: 100 }, (_, index) =>
                  run({
                    id: index + 1000,
                    workflow_id: index + 1000,
                    check_suite_id: index + 1000,
                    path: ".github/workflows/advisory.yml",
                    name: "Advisory",
                  }),
                ),
              }
            : { total_count: 101, workflow_runs: [run()] };
        }),
      ),
    );
    const result = yield* reader(input);
    assert.isTrue(result.jonesCheckObservation.enumerationComplete);
    assert.equal(result.jonesCheckObservation.requiredState, "success");
  }),
);

it.effect("keeps a changing check total or an overlapping page incomplete", () =>
  Effect.gen(function* () {
    for (const problem of ["changed total", "overlap"]) {
      const reader = yield* makeCheckObservationReader.pipe(
        Effect.provide(
          fixture((path) => {
            if (!path.includes("/check-runs")) return defaultAnswer(path);
            return path.endsWith("page=1")
              ? {
                  total_count: problem === "changed total" ? 103 : 102,
                  check_runs: Array.from({ length: 100 }, (_, i) =>
                    i === 0 ? check() : check({ id: i + 1, name: `job-${i}` }),
                  ),
                }
              : {
                  total_count: 102,
                  check_runs: [
                    check({ id: problem === "overlap" ? 100 : 101, name: "job-99" }),
                    check({ id: 102, name: "late failure", conclusion: "failure" }),
                  ],
                };
          }),
        ),
      );
      const result = yield* reader(input);
      assert.isFalse(result.jonesCheckObservation.enumerationComplete, problem);
      assert.equal(result.jonesCheckObservation.requiredState, "unknown", problem);
      assert.equal(result.checks.find((row) => row.name === "late failure")?.status, "failure");
    }
  }),
);

it.effect("rejects overlapping commit statuses even without a reported total", () =>
  Effect.gen(function* () {
    const statuses = Array.from({ length: 100 }, (_, id) => ({
      id,
      context: `status-${id}`,
      state: "success",
      description: null,
      target_url: null,
    }));
    const reader = yield* makeCheckObservationReader.pipe(
      Effect.provide(
        fixture((path) =>
          !path.includes("/statuses")
            ? defaultAnswer(path)
            : path.endsWith("page=1")
              ? statuses
              : [statuses[99]],
        ),
      ),
    );
    assert.isFalse((yield* reader(input)).jonesCheckObservation.enumerationComplete);
  }),
);

it.effect("retains confirmed same-head GraphQL failures when a REST page is truncated", () =>
  Effect.gen(function* () {
    const reader = yield* makeCheckObservationReader.pipe(
      Effect.provide(
        Layer.mock(GitHubRest)({
          credential,
          rest: ({ path }) =>
            Effect.succeed({
              status: 200,
              headers: {},
              body: JSON.stringify(defaultAnswer(path)),
              truncated: path.includes("/check-runs"),
              invalidUtf8: false,
            }),
        }),
      ),
    );
    const result = yield* reader({
      ...input,
      checks: [{ name: "known failure", status: "failure", description: null, url: null }],
    });
    assert.isFalse(result.jonesCheckObservation.enumerationComplete);
    assert.equal(result.checks.find((row) => row.name === "known failure")?.status, "failure");
  }),
);

it.effect("keeps the workflow search ceiling explicitly incomplete", () =>
  Effect.gen(function* () {
    const reader = yield* makeCheckObservationReader.pipe(
      Effect.provide(
        fixture((path) => {
          if (!path.includes("/actions/runs")) return defaultAnswer(path);
          const page = Number(new URL(`https://example.test/${path}`).searchParams.get("page"));
          return {
            total_count: 1000,
            workflow_runs: Array.from({ length: 100 }, (_, index) =>
              run({
                id: (page - 1) * 100 + index + 1,
                workflow_id: (page - 1) * 100 + index + 1,
                check_suite_id: (page - 1) * 100 + index + 1,
              }),
            ),
          };
        }),
      ),
    );
    const result = yield* reader(input);
    assert.isFalse(result.jonesCheckObservation.enumerationComplete);
    assert.equal(result.jonesCheckObservation.requiredState, "unknown");
  }),
);

it.effect(
  "pins REST failures despite an empty GraphQL rollup and paginates checks and statuses",
  () =>
    Effect.gen(function* () {
      const paths: Array<string> = [];
      const reader = yield* makeCheckObservationReader.pipe(
        Effect.provide(
          fixture((path) => {
            paths.push(path);
            if (path.includes("/check-runs"))
              return path.endsWith("page=1")
                ? {
                    total_count: 101,
                    check_runs: Array.from({ length: 100 }, (_, id) =>
                      check({ id, name: `job-${id}` }),
                    ),
                  }
                : {
                    total_count: 101,
                    check_runs: [check({ id: 101, name: "late-failure", conclusion: "failure" })],
                  };
            if (path.includes("/statuses"))
              return path.endsWith("page=1")
                ? Array.from({ length: 100 }, (_, id) => ({
                    id,
                    context: `status-${id}`,
                    state: "success",
                    description: null,
                    target_url: null,
                  }))
                : [
                    {
                      id: 101,
                      context: "late-status",
                      state: "failure",
                      description: null,
                      target_url: null,
                    },
                  ];
            return defaultAnswer(path);
          }),
        ),
      );
      const result = yield* reader(input);
      assert.equal(result.checks.find((row) => row.name === "late-failure")?.status, "failure");
      assert.equal(result.checks.find((row) => row.name === "late-status")?.status, "failure");
      assert.isTrue(result.jonesCheckObservation.enumerationComplete);
      assert.isTrue(paths.some((path) => path.includes("check-runs") && path.endsWith("page=2")));
      assert.isTrue(paths.some((path) => path.includes("statuses") && path.endsWith("page=2")));
    }),
);

it.effect("rejects a head that moves during enumeration", () =>
  Effect.gen(function* () {
    let reads = 0;
    const reader = yield* makeCheckObservationReader.pipe(
      Effect.provide(
        fixture((path) =>
          path.includes("/pulls/")
            ? head(++reads === 1 ? sha : "b".repeat(40))
            : defaultAnswer(path),
        ),
      ),
    );
    assert.equal((yield* reader(input).pipe(Effect.flip))._tag, "CheckObservationChanged");
  }),
);

it.effect("rejects a target that changed since the GraphQL detail was read", () =>
  Effect.gen(function* () {
    const reader = yield* makeCheckObservationReader.pipe(Effect.provide(fixture(defaultAnswer)));
    assert.equal(
      (yield* reader({ ...input, baseBranch: "release" }).pipe(Effect.flip))._tag,
      "CheckObservationChanged",
    );
  }),
);

it.effect("never qualifies truncated, malformed, stale-head or capped observations", () =>
  Effect.gen(function* () {
    for (const broken of ["malformed", "stale", "capped"]) {
      const reader = yield* makeCheckObservationReader.pipe(
        Effect.provide(
          fixture((path) => {
            if (!path.includes("/check-runs")) return defaultAnswer(path);
            return broken === "malformed"
              ? {}
              : {
                  total_count: broken === "capped" ? 2001 : 1,
                  check_runs: [check(broken === "stale" ? { head_sha: "b".repeat(40) } : {})],
                };
          }),
        ),
      );
      const result = yield* reader(input);
      assert.isFalse(result.jonesCheckObservation.enumerationComplete, broken);
      assert.equal(result.jonesCheckObservation.requiredState, "unknown");
    }
  }),
);

it.effect(
  "ignores old workflow runs and retains identically named jobs in distinct workflows",
  () =>
    Effect.gen(function* () {
      const reader = yield* makeCheckObservationReader.pipe(
        Effect.provide(
          fixture((path) => {
            if (path.includes("/actions/runs"))
              return {
                total_count: 3,
                workflow_runs: [
                  run(),
                  run({ id: 2, check_suite_id: 20, run_number: 2 }),
                  run({
                    id: 3,
                    workflow_id: 2,
                    check_suite_id: 30,
                    path: ".github/workflows/advisory.yml",
                    name: "Advisory",
                  }),
                ],
              };
            if (path.includes("/check-runs"))
              return {
                total_count: 3,
                check_runs: [
                  check({ conclusion: "failure" }),
                  check({ id: 2, check_suite: { id: 20 } }),
                  check({ id: 3, check_suite: { id: 30 }, conclusion: "neutral" }),
                ],
              };
            return defaultAnswer(path);
          }),
        ),
      );
      const result = yield* reader(input);
      assert.lengthOf(result.checks, 2);
      assert.equal(new Set(result.checks.map((row) => row.name)).size, 2);
      assert.notInclude(
        result.checks.map((row) => row.status),
        "failure",
      );
      assert.equal(result.jonesCheckObservation.requiredState, "success");
    }),
);

it.effect("waits for a missing aggregator and active same-repository workflows", () =>
  Effect.gen(function* () {
    const reader = yield* makeCheckObservationReader.pipe(
      Effect.provide(
        fixture((path) => {
          if (path.includes("/actions/runs"))
            return {
              total_count: 1,
              workflow_runs: [run({ status: "in_progress", conclusion: null })],
            };
          if (path.includes("/check-runs"))
            return {
              total_count: 3,
              check_runs: [1, 2, 3].map((id) =>
                check({ id, name: `advisory-${id}`, conclusion: "skipped" }),
              ),
            };
          return defaultAnswer(path);
        }),
      ),
    );
    const result = yield* reader(input);
    assert.equal(result.jonesCheckObservation.workflowState, "pending");
    assert.equal(result.jonesCheckObservation.requiredState, "missing");
  }),
);

it.effect("keeps each job's watch identity when a namesake appears on another suite", () =>
  Effect.gen(function* () {
    let sibling = false;
    const reader = yield* makeCheckObservationReader.pipe(
      Effect.provide(
        fixture((path) => {
          if (!sibling) return defaultAnswer(path);
          if (path.includes("/check-runs"))
            return {
              total_count: 2,
              check_runs: [check(), check({ id: 2, check_suite: { id: 20 } })],
            };
          if (path.includes("/actions/runs"))
            return {
              total_count: 2,
              workflow_runs: [
                run(),
                run({ id: 2, workflow_id: 2, check_suite_id: 20, path: "other.yml" }),
              ],
            };
          return defaultAnswer(path);
        }),
      ),
    );
    const alone = yield* reader(input);
    sibling = true;
    const together = yield* reader(input);
    const key = alone.checks[0]!.jonesWatchKey;
    assert.isDefined(key);
    assert.equal(together.checks[0]!.jonesWatchKey, key);
    assert.notEqual(together.checks[1]!.jonesWatchKey, key);
    assert.notEqual(together.checks[0]!.name, together.checks[1]!.name);
  }),
);

it.effect("revalidates every page, so an unchanged pull request costs no primary quota", () =>
  Effect.gen(function* () {
    const requests: Array<{ path: string; ifNoneMatch: string | undefined }> = [];
    let checkRunsEtag = '"checks-1"';
    const reader = yield* makeCheckObservationReader.pipe(
      Effect.provide(
        Layer.mock(GitHubRest)({
          credential,
          rest: ({ path, ifNoneMatch }) =>
            Effect.sync(() => {
              requests.push({ path, ifNoneMatch });
              const etag = path.includes("/check-runs") ? checkRunsEtag : `"${path}"`;
              return ifNoneMatch === etag
                ? { status: 304, headers: {}, body: "", truncated: false, invalidUtf8: false }
                : {
                    status: 200,
                    headers: { etag },
                    body: JSON.stringify(defaultAnswer(path)),
                    truncated: false,
                    invalidUtf8: false,
                  };
            }),
        }),
      ),
    );
    const first = yield* reader(input);
    const charged = requests.length;
    // The closing head read revalidates the opening one within the same observation.
    assert.equal(requests.filter((request) => request.ifNoneMatch === undefined).length, 4);

    const second = yield* reader(input);
    const repeated = requests.slice(charged);
    assert.isTrue(repeated.length > 0);
    assert.isTrue(repeated.every((request) => request.ifNoneMatch !== undefined));
    assert.deepEqual(second, first);

    // Only the page that changed is read again in full.
    checkRunsEtag = '"checks-2"';
    const before = requests.length;
    yield* reader(input);
    const changed = requests
      .slice(before)
      .filter((request) => request.path.includes("/check-runs"));
    assert.deepEqual(
      changed.map((request) => request.ifNoneMatch),
      ['"checks-1"'],
    );
  }),
);

it.effect("keeps the later copy of a job repeated across pages", () =>
  Effect.gen(function* () {
    const filler = Array.from({ length: 99 }, (_, i) => i + 1000);
    const reader = yield* makeCheckObservationReader.pipe(
      Effect.provide(
        fixture((path) => {
          const first = path.endsWith("page=1");
          if (path.includes("/check-runs"))
            return {
              total_count: 101,
              check_runs: first
                ? [
                    check({ id: 7, name: "test", status: "in_progress", conclusion: null }),
                    ...filler.map((id) => check({ id, name: `job-${id}` })),
                  ]
                : [check({ id: 7, name: "test", conclusion: "failure" })],
            };
          return defaultAnswer(path);
        }),
      ),
    );
    const result = yield* reader(input);
    assert.deepEqual(
      result.checks.filter((row) => row.name === "test").map((row) => row.status),
      ["failure"],
    );
    assert.isFalse(result.jonesCheckObservation.enumerationComplete);
  }),
);

it.effect("folds a GraphQL row into the REST job it names differently, by its Actions job", () =>
  Effect.gen(function* () {
    const job = (id: number) => `https://github.com/${input.repository}/actions/runs/1/job/${id}`;
    const shared = "https://ci.example.test/dashboard";
    const reader = yield* makeCheckObservationReader.pipe(
      Effect.provide(
        fixture((path) =>
          path.includes("/check-runs")
            ? {
                // One more than listed keeps the read partial, so GraphQL rows still count.
                total_count: 4,
                check_runs: [
                  check({ id: 1, name: "test", conclusion: "failure", details_url: job(1) }),
                  check({ id: 2, name: "test", details_url: job(2), check_suite: { id: 20 } }),
                  check({ id: 3, name: "external", details_url: shared }),
                ],
              }
            : defaultAnswer(path),
        ),
      ),
    );
    const failure = { status: "failure" as const, description: null };
    const result = yield* reader({
      ...input,
      checks: [
        { ...failure, name: "test (CI)", url: `${job(1)}?pr=610` },
        { ...failure, name: "test (Nightly)", url: job(11) },
        { ...failure, name: "external two", url: shared },
      ],
    });
    assert.isFalse(result.jonesCheckObservation.enumerationComplete);
    const failed = result.checks.filter((row) => row.status === "failure");
    // An unseen job, or another service's shared link, stays its own failure.
    assert.lengthOf(failed, 3);
    assert.isDefined(failed[0]?.jonesWatchKey);
    assert.deepEqual(
      failed.slice(1).map((row) => row.name),
      ["test (Nightly)", "external two"],
    );
  }),
);

it.effect("reports a job its environment's reviewers hold, and defers a hold it cannot see", () =>
  Effect.gen(function* () {
    const job = (id: number) => `https://github.com/${input.repository}/actions/runs/1/job/${id}`;
    const readerFor = (checkRuns: ReadonlyArray<unknown>) =>
      makeCheckObservationReader.pipe(
        Effect.provide(
          fixture((path) =>
            path.includes("/check-runs")
              ? { total_count: checkRuns.length, check_runs: checkRuns }
              : path.includes("/actions/runs")
                ? {
                    total_count: 1,
                    workflow_runs: [run({ node_id: "WFR_1", status: "waiting", conclusion: null })],
                  }
                : defaultAnswer(path),
          ),
        ),
      );
    const waiting = { status: "waiting", conclusion: null };
    const reader = yield* readerFor([
      check({ id: 1, name: "deploy", details_url: job(1), ...waiting }),
      check({ id: 2, name: "timer", details_url: job(2), ...waiting }),
    ]);
    const held = yield* reader({
      ...input,
      checks: [{ name: "deploy", status: "action-required", description: null, url: job(1) }],
    });
    assert.deepEqual(
      held.checks.map((row) => [row.name, row.status]),
      [
        ["deploy", "action-required"],
        ["timer", "pending"],
      ],
    );
    assert.lengthOf(held.unfinishedWorkflowRuns ?? [], 1);

    // With no job listed for the waiting run, the separate workflow run read decides.
    const unlisted = yield* (yield* readerFor([]))(input);
    assert.isUndefined(unlisted.unfinishedWorkflowRuns);
  }),
);
