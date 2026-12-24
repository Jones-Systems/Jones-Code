import { assert, it } from "@effect/vitest";
import { CommandId, NodeId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { makeUsageLimitRecoveryStore } from "./Store.ts";

const threadId = ThreadId.make("usage-limit-thread");
const failedAt = "2026-11-20T10:00:00.000Z";
const resetAt = "2026-11-21T10:00:00.000Z";

const seedAttempt = Effect.fnUntraced(function* (name: string) {
  const sql = yield* SqlClient.SqlClient;
  const runId = RunId.make(`run:${name}`);
  const attemptId = RunAttemptId.make(`attempt:${name}`);
  const rootNodeId = NodeId.make(`root:${name}`);
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
    VALUES (${runId}, ${threadId}, (SELECT count(*) + 1 FROM orchestration_v2_projection_runs),
      'claude', 'failed', ${failedAt}, '{}')`;
  yield* sql`
    INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
    VALUES (${attemptId}, ${threadId}, ${runId}, 1, ${rootNodeId}, 'claude', 'native-thread', 'failed', '{}')`;
  return { threadId, runId, attemptId, rootNodeId };
});

it.effect(
  "keeps an attributed failure atomic with its caller and preserves a durable Stop fence",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = makeUsageLimitRecoveryStore(sql);
      const origin = yield* seedAttempt("original");
      const successor = yield* seedAttempt("successor");
      const failure = { ...origin, observedAt: failedAt, resetAt, evidenceId: "failure:original" };

      const failureResult = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            assert.isTrue(yield* store.recordFailure(failure));
            assert.equal((yield* store.getOpenForThread(threadId))?.evidenceId, failure.evidenceId);
            return yield* Effect.fail("roll back terminal write");
          }),
        )
        .pipe(Effect.flip);
      assert.equal(failureResult, "roll back terminal write");
      assert.isNull(yield* store.getOpenForThread(threadId));

      assert.isFalse(yield* store.recordFailure({ ...failure, rootNodeId: successor.rootNodeId }));
      assert.isTrue(yield* store.recordFailure(failure));
      assert.isFalse(yield* store.recordFailure({ ...failure, evidenceId: "duplicate" }));
      const original = yield* store.getOpenForThread(threadId);
      if (original === null) throw new Error("Expected the recorded failure");
      assert.equal(original.evidenceId, failure.evidenceId);
      assert.isTrue(
        yield* store.arm({
          ...origin,
          generation: original.generation,
          at: failedAt,
          nextEligibleAt: resetAt,
        }),
      );

      const armed = yield* store.getOpenForThread(threadId);
      if (armed === null) throw new Error("Expected the armed recovery");
      const claim = {
        ...origin,
        generation: armed.generation,
        successorRunId: successor.runId,
        commandId: CommandId.make("limit:claim"),
        at: resetAt,
      };
      assert.isFalse(yield* store.admit({ ...claim, at: failedAt }));
      assert.isTrue(yield* store.stopThread(threadId, resetAt));
      assert.isFalse(yield* store.admit({ ...claim, allowStoppedManual: true }));

      const reopened = makeUsageLimitRecoveryStore(sql);
      const stopped = yield* reopened.getOpenForThread(threadId);
      if (stopped === null) throw new Error("Expected the stopped recovery");
      assert.equal(stopped.reason, "stopped");
      assert.equal(stopped.stoppedAt, resetAt);
      const freshClaim = { ...claim, generation: stopped.generation };
      assert.isFalse(yield* reopened.admit({ ...freshClaim, allowEarlyAdmission: true }));
      assert.isTrue(yield* reopened.admit({ ...freshClaim, allowStoppedManual: true }));
      assert.isFalse(yield* reopened.admit({ ...freshClaim, allowStoppedManual: true }));

      const [admitted] = yield* reopened.listAdmitted();
      assert.include(admitted, {
        state: "admitted",
        stoppedAt: null,
        commandId: claim.commandId,
        successorRunId: successor.runId,
        admittedGeneration: stopped.generation,
      });
      const observation = {
        ...freshClaim,
        successorAttemptId: successor.attemptId,
        evidenceId: "provider:start",
      };
      assert.isFalse(
        yield* reopened.observeSuccessor({ ...observation, successorAttemptId: origin.attemptId }),
      );
      assert.isTrue(yield* reopened.observeSuccessor(observation));
      const disposition = {
        ...freshClaim,
        state: "resolved" as const,
        evidenceId: "checkpoint:done",
      };
      assert.isFalse(yield* reopened.resolve({ ...disposition, successorRunId: origin.runId }));
      assert.isTrue(yield* reopened.resolve(disposition));
      assert.isNull(yield* reopened.getOpenForThread(threadId));
      assert.equal(
        (yield* reopened.getForSuccessor(threadId, successor.runId))?.dispositionEvidenceId,
        disposition.evidenceId,
      );
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("arbitrates reset and failover claims after a transaction rolls back", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = makeUsageLimitRecoveryStore(sql);
    const origin = yield* seedAttempt("race-origin");
    yield* store.recordFailure({
      ...origin,
      observedAt: failedAt,
      resetAt,
      evidenceId: "limit:race",
    });
    const held = yield* store.getForRun(threadId, origin.runId);
    assert.isNotNull(held);
    yield* store.arm({
      ...origin,
      generation: held!.generation,
      at: failedAt,
      nextEligibleAt: resetAt,
    });
    const armed = yield* store.getForRun(threadId, origin.runId);
    assert.isNotNull(armed);
    yield* TestClock.setTime(Date.parse(resetAt));
    const at = yield* DateTime.now;
    const deadline = {
      ...origin,
      at,
      generation: armed!.generation,
      commandId: CommandId.make("deadline:race"),
      successorRunId: RunId.make("run:deadline-successor"),
    };
    const failover = {
      ...deadline,
      allowEarlyAdmission: true,
      commandId: CommandId.make("failover:race"),
      successorRunId: RunId.make("run:failover-successor"),
    };
    const rolledBack = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          assert.isTrue(yield* store.admit(failover));
          return yield* Effect.fail("lost before commit");
        }),
      )
      .pipe(Effect.flip);
    assert.equal(rolledBack, "lost before commit");
    const [resetWon, failoverWon] = yield* Effect.all(
      [sql.withTransaction(store.admit(deadline)), sql.withTransaction(store.admit(failover))],
      { concurrency: "unbounded" },
    );
    assert.notEqual(resetWon, failoverWon);
    assert.equal(
      (yield* store.getForRun(threadId, origin.runId))?.successorRunId,
      resetWon ? deadline.successorRunId : failover.successorRunId,
    );
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
