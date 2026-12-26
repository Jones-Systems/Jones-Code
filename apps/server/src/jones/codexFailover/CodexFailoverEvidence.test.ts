import { assert, describe, it } from "@effect/vitest";
import {
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { V2CodexErrorInfo } from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { migrationManifest, runMigrations } from "../../persistence/Migrations.ts";
import migration from "../persistence/Migrations/129_JonesCodexFailover.ts";
import goalMigration from "../persistence/Migrations/217_JonesCodexGoalRestarts.ts";
import * as GoalRestart from "./CodexGoalRestart.ts";
import * as Evidence from "./CodexFailoverEvidence.ts";
import {
  codexFailoverContraryInfo,
  makeCodexFailoverNativeEvidence,
} from "./CodexFailoverNativeEvidence.ts";

const input: Evidence.CodexFailoverEvidenceInput = {
  providerTurnId: ProviderTurnId.make("turn:evidence"),
  threadId: ThreadId.make("thread:evidence"),
  runId: RunId.make("run:evidence"),
  attemptId: RunAttemptId.make("attempt:evidence"),
  providerThreadId: ProviderThreadId.make("provider-thread:evidence"),
  providerInstanceId: ProviderInstanceId.make("codex-evidence"),
  occurredAt: "2026-10-26T20:00:00.000Z",
  status: "failed",
  evidenceKind: "provider_result",
  rawErrorInfo: "usageLimitExceeded",
  capacityExhausted: false,
};
const memory = NodeSqliteClient.layer({ filename: ":memory:" });
const upstream = runMigrations({ toMigrationInclusive: migrationManifest.at(-1)![0] });

const seed = Effect.fn("CodexFailoverEvidence.test.seed")(function* (
  binding: Evidence.CodexFailoverEvidenceInput = input,
  ordinal = 1,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
      status, requested_at, payload_json)
    VALUES (${binding.runId}, ${binding.threadId}, ${ordinal}, 'codex',
      ${binding.providerInstanceId}, ${binding.providerThreadId}, 'running', ${binding.occurredAt}, '{}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
    (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
      provider_instance_id, provider_thread_id, status, payload_json)
    VALUES (${binding.attemptId}, ${binding.threadId}, ${binding.runId}, 1, 'node:evidence',
      'codex', ${binding.providerInstanceId}, ${binding.providerThreadId}, 'running', '{}')`;
});

const setup = Effect.gen(function* () {
  yield* upstream;
  yield* migration;
  yield* seed();
  return yield* Evidence.make;
});
const rows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT * FROM jones_codex_failover_evidence ORDER BY provider_turn_id`;
});

it.effect("records eligible native usage and HTTP 503 before a provider-turn row exists", () =>
  Effect.gen(function* () {
    const recorder = yield* setup;
    yield* recorder.record(input);
    yield* recorder.record({
      ...input,
      providerTurnId: ProviderTurnId.make("turn:unavailable"),
      rawErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
    });
    assert.deepEqual(yield* rows, [
      {
        provider_turn_id: input.providerTurnId,
        thread_id: input.threadId,
        run_id: input.runId,
        attempt_id: input.attemptId,
        provider_thread_id: input.providerThreadId,
        provider_instance_id: input.providerInstanceId,
        disposition: "usage_limit",
        occurred_at: input.occurredAt,
      },
      {
        provider_turn_id: "turn:unavailable",
        thread_id: input.threadId,
        run_id: input.runId,
        attempt_id: input.attemptId,
        provider_thread_id: input.providerThreadId,
        provider_instance_id: input.providerInstanceId,
        disposition: "unavailable",
        occurred_at: input.occurredAt,
      },
    ]);
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(yield* sql`SELECT * FROM orchestration_v2_projection_provider_turns`, []);
    assert.deepEqual(yield* sql`PRAGMA foreign_key_list(jones_codex_failover_evidence)`, []);
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "capacity exhaustion supplies unavailable only when native classification is absent",
  () =>
    Effect.gen(function* () {
      const recorder = yield* setup;
      yield* recorder.record({ ...input, rawErrorInfo: null, capacityExhausted: true });
      yield* recorder.record({
        ...input,
        providerTurnId: ProviderTurnId.make("turn:usage"),
        capacityExhausted: true,
      });
      assert.deepEqual(
        (yield* rows).map((row) => row.disposition),
        ["unavailable", "usage_limit"],
      );
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "ignores local failures, nonfailed terminals, authentication and ambiguous failures",
  () =>
    Effect.gen(function* () {
      const recorder = yield* setup;
      const negatives: ReadonlyArray<Partial<Evidence.CodexFailoverEvidenceInput>> = [
        { evidenceKind: "local_failure", capacityExhausted: true },
        { status: "completed", capacityExhausted: true },
        { status: "interrupted", capacityExhausted: true },
        { status: "cancelled" },
        { status: "inProgress" },
        { rawErrorInfo: "unauthorized" },
        { rawErrorInfo: "badRequest" },
        { rawErrorInfo: "other" },
        { rawErrorInfo: null },
        { rawErrorInfo: undefined },
        { rawErrorInfo: { responseTooManyFailedAttempts: {} } },
        ...[400, 401, 403, 404].map((httpStatusCode) => ({
          rawErrorInfo: { httpConnectionFailed: { httpStatusCode } },
        })),
      ];
      for (const negative of negatives) yield* recorder.record({ ...input, ...negative });
      assert.deepEqual(yield* rows, []);
    }).pipe(Effect.provide(memory)),
);

it.effect("preserves the first logical-turn binding, disposition and timestamp on duplicates", () =>
  Effect.gen(function* () {
    const recorder = yield* setup;
    yield* recorder.record(input);
    const first = yield* rows;
    yield* recorder.record({ ...input, rawErrorInfo: "serverOverloaded" });
    const other = {
      ...input,
      threadId: ThreadId.make("thread:other"),
      runId: RunId.make("run:other"),
      attemptId: RunAttemptId.make("attempt:other"),
      providerThreadId: ProviderThreadId.make("provider-thread:other"),
      providerInstanceId: ProviderInstanceId.make("codex-other"),
      occurredAt: "2026-10-26T20:01:00.000Z",
      rawErrorInfo: "serverOverloaded" as const,
    };
    yield* seed(other);
    yield* recorder.record(other);
    assert.deepEqual(yield* rows, first);
  }).pipe(Effect.provide(memory)),
);

it.effect("requires matching upstream run and attempt bindings", () =>
  Effect.gen(function* () {
    const recorder = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    for (const mismatch of [
      { runId: RunId.make("run:missing") },
      { attemptId: RunAttemptId.make("attempt:missing") },
      { threadId: ThreadId.make("thread:wrong") },
      { providerThreadId: ProviderThreadId.make("provider-thread:wrong") },
      { providerInstanceId: ProviderInstanceId.make("codex-wrong") },
    ])
      yield* recorder.record({ ...input, ...mismatch });
    // A valid run must not hide a mismatched attempt (and vice versa).
    yield* sql`UPDATE orchestration_v2_projection_run_attempts SET thread_id = 'thread:wrong'
      WHERE attempt_id = ${input.attemptId}`;
    yield* recorder.record(input);
    yield* sql`UPDATE orchestration_v2_projection_run_attempts SET thread_id = ${input.threadId},
      run_id = 'run:wrong' WHERE attempt_id = ${input.attemptId}`;
    yield* recorder.record(input);
    yield* sql`UPDATE orchestration_v2_projection_run_attempts SET run_id = ${input.runId},
      provider_thread_id = 'provider-thread:wrong' WHERE attempt_id = ${input.attemptId}`;
    yield* recorder.record(input);
    yield* sql`UPDATE orchestration_v2_projection_run_attempts SET provider_thread_id = ${input.providerThreadId},
      provider_instance_id = 'codex-wrong' WHERE attempt_id = ${input.attemptId}`;
    yield* recorder.record(input);
    assert.deepEqual(yield* rows, []);
  }).pipe(Effect.provide(memory)),
);

it.effect("absent Jones table is harmless and is observed when created later", () =>
  Effect.gen(function* () {
    yield* upstream;
    yield* seed();
    const recorder = yield* Evidence.make;
    assert.isUndefined(yield* recorder.record(input));
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(
      yield* sql`SELECT name FROM sqlite_master
      WHERE name = 'jones_codex_failover_evidence'`,
      [],
    );
    yield* migration;
    yield* recorder.record(input);
    assert.lengthOf(yield* rows, 1);
  }).pipe(Effect.provide(memory)),
);

it.live("write failure rolls back, never escapes, and permits a later successful record", () =>
  Effect.gen(function* () {
    const recorder = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TRIGGER jones_evidence_test_failure AFTER INSERT ON jones_codex_failover_evidence
      BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`;
    assert.isUndefined(yield* recorder.record(input));
    assert.deepEqual(yield* rows, []);
    yield* sql`DROP TRIGGER jones_evidence_test_failure`;
    yield* recorder.record(input);
    assert.lengthOf(yield* rows, 1);
  }).pipe(Effect.provide(memory)),
);

describe("goal restart ownership", () => {
  const nativeThreadId = "native";
  const goal = {
    threadId: nativeThreadId,
    createdAt: 1,
    updatedAt: 2,
    objective: "original",
    tokensUsed: 0,
    timeUsedSeconds: 0,
    tokenBudget: null,
    status: "usageLimited" as const,
  };
  const original = { ...input, nativeThreadId, goal };
  const newer = {
    ...original,
    runId: RunId.make("run:newer"),
    providerTurnId: ProviderTurnId.make("turn:newer"),
    attemptId: RunAttemptId.make("attempt:newer"),
    goal: { ...goal, updatedAt: 3 },
  };
  const turn = {
    nativeThreadId,
    threadId: input.threadId,
    runId: RunId.make("run:continue"),
    modelSelection: { instanceId: input.providerInstanceId },
  };

  it("does not attribute a different limited goal to the active goal's turn", () => {
    const goals = GoalRestart.makeLimitedGoals();
    const active = GoalRestart.withRevision(
      { objective: goal.objective, status: "active" },
      { ...goal, status: "active" },
    );
    const replacement = GoalRestart.withRevision(
      { objective: goal.objective, status: "usage_limited" },
      { ...goal, createdAt: 2 },
    );
    goals.observe(nativeThreadId, active, replacement);
    assert.isUndefined(
      goals.atFailure(nativeThreadId, replacement, {
        providerTurnId: input.providerTurnId,
        producer: {},
      }),
    );
  });

  const restartFixture = Effect.gen(function* () {
    const evidence = yield* setup;
    yield* goalMigration;
    yield* seed({ ...input, runId: newer.runId, attemptId: newer.attemptId }, 2);
    yield* seed(
      { ...input, runId: turn.runId, attemptId: RunAttemptId.make("attempt:continue") },
      3,
    );
    const sql = yield* SqlClient.SqlClient;
    const continueFrom = (runId: RunId) => sql`UPDATE orchestration_v2_projection_runs
      SET payload_json = json_object('usageLimitContinuationOfRunId', ${runId})
      WHERE run_id = ${turn.runId}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json =
      json_object('modelSelection', json_object('instanceId', ${input.providerInstanceId}))`;
    const record = (source: typeof original) =>
      evidence.record({
        ...source,
        goal: { nativeThreadId, revision: source.goal },
      });
    return { sql, continueFrom, record, store: GoalRestart.makeStore(sql) };
  });

  it.effect(
    "a save between claim validation and update cannot be acquired or settled by the stale claimant",
    () =>
      Effect.gen(function* () {
        const { sql, continueFrom, record, store } = yield* restartFixture;
        yield* record(original);
        yield* continueFrom(input.runId);
        // Interleave a second writer after the claimant has read the original restart.
        let intervened = false;
        const racing = GoalRestart.makeStore(
          new Proxy(sql, {
            apply(target, receiver, args) {
              const statement = Reflect.apply(target, receiver, args);
              if (intervened || !String(args[0]).includes("UPDATE jones_codex_goal_restarts"))
                return statement;
              intervened = true;
              const update: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError> = statement;
              return record(newer).pipe(Effect.andThen(update));
            },
          }),
        );
        const claimed = yield* racing.claim(turn);
        yield* store.settle(nativeThreadId, turn.runId);
        assert.isTrue(intervened);
        assert.isUndefined(claimed);
        yield* continueFrom(newer.runId);
        assert.deepEqual(yield* store.claim(turn), GoalRestart.revisionOf(newer.goal));
      }).pipe(Effect.provide(memory)),
  );

  it.effect("replaying old or duplicate evidence never replaces a newer claimed restart", () =>
    Effect.gen(function* () {
      const { continueFrom, record, store } = yield* restartFixture;
      yield* record(newer);
      yield* continueFrom(newer.runId);
      const expected = GoalRestart.revisionOf(newer.goal);
      assert.deepEqual(yield* store.claim(turn), expected);
      yield* record(original);
      yield* record(newer);
      // No new admission proof is available. Only the original owner can still claim.
      yield* continueFrom(input.runId);
      assert.deepEqual(yield* store.claim(turn), expected);
      yield* store.settle(nativeThreadId, turn.runId);
      yield* record(original);
      assert.isUndefined(yield* store.claim(turn));
    }).pipe(Effect.provide(memory)),
  );
});

describe("Codex failover native evidence", () => {
  it("uses completion info first, otherwise only a matching or absent message", () => {
    const memory = makeCodexFailoverNativeEvidence<object>();
    const owner = {};
    for (const status of [400, 401, 403]) {
      memory.observe("turn", owner, { message: "failed", codexErrorInfo: "usageLimitExceeded" });
      const info = { httpConnectionFailed: { httpStatusCode: status } };
      assert.deepEqual(
        memory.take("turn", owner, { message: "failed", codexErrorInfo: info }),
        info,
      );
    }
    for (const message of [undefined, "failed"]) {
      memory.observe("turn", owner, { message: "failed", codexErrorInfo: "usageLimitExceeded" });
      assert.equal(memory.take("turn", owner, { message }), "usageLimitExceeded");
    }
    memory.observe("turn", owner, { message: "failed", codexErrorInfo: "usageLimitExceeded" });
    assert.isUndefined(memory.take("turn", owner, { message: "replacement" }));
  });

  it("replaces earlier info even when the latest final notification has none", () => {
    const memory = makeCodexFailoverNativeEvidence<object>();
    const owner = {};
    memory.observe("turn", owner, { message: "failed", codexErrorInfo: "usageLimitExceeded" });
    memory.observe("turn", owner, { message: "failed" });
    assert.isUndefined(memory.take("turn", owner, { message: "failed" }));
  });

  it("consumes evidence once, fences owners, forgets cleanups, and bounds memory at 1024", () => {
    const memory = makeCodexFailoverNativeEvidence<object>();
    const owner = {};
    const error = { message: "failed", codexErrorInfo: "usageLimitExceeded" as const };
    memory.observe("turn", owner, error);
    assert.isUndefined(memory.take("turn", {}, {}));
    assert.isUndefined(memory.take("turn", owner, {}));
    for (let index = 0; index < 1024; index++) memory.observe(String(index), owner, error);
    memory.observe("0", owner, error);
    memory.observe("1024", owner, error);
    assert.isUndefined(memory.take("1", owner, {}));
    assert.equal(memory.take("0", owner, {}), "usageLimitExceeded");
    assert.isUndefined(memory.take("0", owner, {}));
    memory.forget("2");
    assert.isUndefined(memory.take("2", owner, {}));
    memory.clear();
    assert.isUndefined(memory.take("1024", owner, {}));
  });

  it("recognizes contrary HTTP variants and native authentication or bad-request info", () => {
    const variants = [
      "httpConnectionFailed",
      "responseStreamConnectionFailed",
      "responseStreamDisconnected",
      "responseTooManyFailedAttempts",
    ] as const;
    for (const variant of variants) {
      for (const httpStatusCode of [400, 401, 403, 429, 503]) {
        const info = { [variant]: { httpStatusCode } } as V2CodexErrorInfo;
        assert.equal(codexFailoverContraryInfo(info), [400, 401, 403].includes(httpStatusCode));
      }
    }
    assert.isTrue(codexFailoverContraryInfo("unauthorized"));
    assert.isTrue(codexFailoverContraryInfo("badRequest"));
    assert.isFalse(codexFailoverContraryInfo("other"));
  });
});
