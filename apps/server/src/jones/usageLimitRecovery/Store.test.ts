import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PauseRecord, type PauseRule, type PauseCopy } from "@t3tools/contracts/jones/usagePause";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { makePersistenceLayers } from "../../../testkit/PersistenceLayers.ts";
import {
  makeRun,
  makeMessage,
  messageUpdatedEvent,
  makeThread,
  runEvent,
  threadCreatedEvent,
  TEST_PROVIDER_INSTANCE_ID,
} from "../../../testkit/PersistenceFixtures.ts";
import * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import * as Config from "../../config.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as Settings from "../../serverSettings.ts";
import { StartHolds, holds } from "../usagePause/admission.ts";
import {
  actions,
  observe,
  pendingReleases,
  reconcile,
  sendAnyway,
} from "../usagePause/Enforcement.ts";
import { evaluate, inventory, staleKey } from "../usagePause/policy.ts";
import { makeLocalChecks } from "../usagePause/LocalChecks.ts";
import * as PauseStore from "../usagePause/Store.ts";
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

describe("Usage pause decisions and receipts", () => {
  const decodeRecord = Schema.decodeSync(Schema.fromJsonString(PauseRecord));
  const here = EnvironmentId.make("host-a");
  const driver = ProviderDriverKind.make("codex");
  const now = Date.parse("2026-12-29T12:00:00Z");
  const rule: PauseRule = {
    id: "codex",
    driver,
    expected: [],
    floor: 150,
    fallback: 50,
    mode: "on",
    allow: [],
  };
  function provider(id: string, left: number | null, email = id, at = now): ServerProvider {
    const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(at));
    return {
      instanceId: ProviderInstanceId.make(id),
      driver,
      enabled: true,
      displayName: id,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", email },
      models: [],
      skills: [],
      slashCommands: [],
      checkedAt,
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "primary",
            label: "5h",
            kind: "session",
            usedPercent: 100 - (left ?? 0),
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(at + 3_600_000)),
          },
        ],
        ...(left === null ? { unavailable: { reason: "probeFailed" as const } } : {}),
      },
    };
  }
  const read = (...values: (number | null)[]) =>
    inventory(
      here,
      values.map((value, i) => provider("account" + i, value)),
      [],
    );
  it("sums session points at the inclusive floor and counts aliases once, including a failed alias", () => {
    const input = inventory(
      here,
      [
        provider("one", 90, "A@example.com"),
        provider("alias", 90, "a@example.com"),
        provider("missing", null, "A@example.com"),
        provider("two", 60),
      ],
      [],
    );
    const record = evaluate(here, rule, input, now);
    expect(record.trigger?.reason).toBe("combined");
    expect(record.decision.readings).toHaveLength(2);
    expect(record.instances).toHaveLength(4);
    expect(evaluate(here, rule, read(90, 60.1), now).trigger).toBeNull();
  });
  it("never sums partial readings and uses a strict fallback only for incomplete coverage", () => {
    expect(evaluate(here, rule, read(49, 90, null), now).trigger?.reason).toBe("fallback");
    expect(evaluate(here, rule, read(50, 90, null), now).trigger).toBeNull();
    expect(evaluate(here, rule, read(49, 95, 95), now).trigger).toBeNull();
    expect(evaluate(here, rule, read(null, null), now).trigger).toBeNull();
    expect(staleKey(read(0).readings, now + 600_000)).toBe("");
    expect(staleKey(read(0).readings, now + 600_001)).not.toBe("");
    expect(evaluate(here, rule, read(0), now + 600_000).trigger?.reason).toBe("combined");
    expect(evaluate(here, rule, read(0), now + 600_001).trigger).toBeNull();
    const before = evaluate(here, rule, read(90, 90), now);
    expect(evaluate(here, rule, read(90), now, before).trigger).toBeNull();
    expect(
      evaluate(here, { ...rule, fallback: null }, read(50, 90, null), now).trigger?.reason,
    ).toBe("incomplete");
    expect(evaluate(here, { ...rule, fallback: null }, read(80, 90, null), now).trigger).toBeNull();
  });
  const run = {
    threadId: ThreadId.make("work"),
    runId: RunId.make("one"),
    instance: ProviderInstanceId.make("account0"),
    title: "Work",
    status: "running",
    latest: 1,
    pending: 0,
    owner: 0,
    ours: 0,
    manuallyHeld: 0,
  };
  it("counts one login on four machines once and only previews the decision", () => {
    const readings = ["a", "b", "c", "d"].flatMap(
      (id) =>
        inventory(EnvironmentId.make(id), [provider(id, 80, "same@example.com")], []).readings,
    );
    const preview = evaluate(here, { ...rule, mode: "preview" }, { ...read(80), readings }, now);
    expect(preview.decision.total).toBe(80);
    expect(preview.decision.reason).toBe("combined");
    expect(preview.trigger).toBeNull();
    expect(holds(here, [preview])).toEqual([]);
  });
  it("keeps machine-local hubs apart and counts one shared hub account once", () => {
    const total = (endpoint: string) => {
      const readings = ["a", "b"].flatMap((id) => {
        const { usageLimits } = provider("hub", 80);
        return inventory(
          EnvironmentId.make(id),
          [],
          [
            {
              id: UsageLimitSourceId.make("hub"),
              kind: "http",
              label: "Hub",
              endpoint,
              checkedAt: usageLimits!.checkedAt,
              accounts: [{ id: "pool", driver, usageLimits: usageLimits! }],
            },
          ],
        ).readings;
      });
      return evaluate(here, rule, { readings, bindings: [] }, now).decision.total;
    };
    expect(total("http://localhost:8317")).toBe(160);
    expect(total("https://hub.example.com")).toBe(80);
  });
  it("restores the original grace clock, rechecks long-running turns and releases only its own stops", () => {
    const record = evaluate(here, rule, read(60, 90), now);
    const [started] = reconcile([record], here, [run]);
    expect(actions([started!], [run], now).map((a) => a.kind)).toEqual(["save"]);
    const saved = decodeRecord(
      JSON.stringify({
        ...started,
        entries: [{ ...started!.entries[0], attempted: true, notified: true }],
      }),
    );
    const restored = evaluate(here, rule, read(null, null), now + 400_000, saved);
    expect(actions([restored], [run], now + 899_999)).toEqual([]);
    expect(actions([restored], [run], now + 900_000).map((a) => a.kind)).toEqual(["interrupt"]);
    expect(
      actions([evaluate(here, rule, read(50, 90), now + 1, saved)], [run], now + 1).map(
        (a) => a.kind,
      ),
    ).toEqual(["interrupt"]);
    const requested = { ...restored, entries: [{ ...restored.entries[0]!, requested: true }] };
    expect(reconcile([requested], here, [run])[0]?.entries[0]?.state).toBe("running");
    const done = { ...run, status: "interrupted", ours: 1 };
    const [receipt] = reconcile([requested], here, [done]);
    expect(receipt?.entries[0]?.state).toBe("interrupted");
    const resume = { ...receipt!, rule: { ...rule, mode: "off" as const } };
    expect(actions([resume], [done], now).map((a) => a.kind)).toEqual(["resume"]);
    expect(actions([resume], [{ ...done, ours: 0 }], now)).toEqual([]);
    expect(actions([resume, receipt!], [done], now)).toEqual([]);
  });
  it("holds only starts on an incomplete sum and lets exactly one owner turn through", () => {
    const fired = evaluate(here, { ...rule, fallback: null }, read(90, null), now);
    const starts = ["scheduled", "child", "owner", "follow-up"].map((id) => ({
      ...run,
      threadId: ThreadId.make(id),
      runId: RunId.make(id),
      pending: 1,
      status: "starting",
      owner: id === "owner" ? 1 : 0,
    }));
    const [record] = reconcile([fired], here, [
      ...starts,
      run,
      { ...run, runId: RunId.make("stopped"), status: "queued", manuallyHeld: 1 },
    ]);
    expect(record?.entries.map((e) => e.state)).toEqual(["held", "held", "held", "held"]);
    expect(holds(here, sendAnyway([record!], RunId.make("child")))[0]?.except).toEqual([]);
    expect(holds(here, sendAnyway([record!], RunId.make("owner")))[0]?.except).toEqual(["owner"]);
    const override = {
      ...record!,
      rule: { ...rule, allow: starts.map((r) => ({ environmentId: here, runId: r.runId })) },
    };
    expect(holds(here, [override])[0]?.except).toEqual(["owner"]);
    expect(holds(EnvironmentId.make("host-b"), [override])[0]?.except).toEqual([]);
    const resume = { ...record!, rule: { ...rule, mode: "off" as const } };
    expect(actions([resume], starts, now)).toHaveLength(2);
    const released = {
      ...resume,
      entries: resume.entries.map((e, i) => (i < 2 ? { ...e, releasedAt: now } : e)),
    };
    expect(actions([released], starts, now + 29_999)).toHaveLength(0);
    expect(actions([released], starts, now + 30_000)).toHaveLength(2);

    const next = evaluate(here, { ...rule, id: "fresh" }, read(90, 90), now + 1);
    const draining = pendingReleases([released], [next], now + 1);
    expect(next.trigger).toBeNull();
    expect(actions([next, ...draining], starts, now + 29_999)).toHaveLength(0);
    expect(actions([next, ...draining], starts, now + 30_000)).toHaveLength(2);
    // A disconnected peer might receive the new ID without ever seeing the off revision.
    const missedOff = pendingReleases([record!], [next], now + 1);
    expect(missedOff[0]?.rule.mode).toBe("off");
    expect(holds(here, [next, ...missedOff])[0]?.runs).toEqual(starts.map((r) => r.runId));
    expect(
      PauseStore.configuredRecords({
        here,
        copies: [
          {
            origin: here,
            revision: 3,
            rules: [next.rule],
            triggers: [],
            readings: [],
            session: null,
          },
        ],
        records: [next, ...missedOff],
      }),
    ).toEqual([next]);
  });
});

describe("Usage pause admission", () => {
  it.effect(
    "keeps child and scheduled starts pending without burning attempts, then releases only the selected thread",
    () =>
      Effect.gen(function* () {
        const except: RunId[] = [];
        const layer = makePersistenceLayers().layerAll.pipe(
          Layer.provide(
            Layer.succeed(StartHolds, () => [
              { instances: [TEST_PROVIDER_INSTANCE_ID], runs: null, except },
            ]),
          ),
        );
        yield* Effect.gen(function* () {
          const sink = yield* Sink.EventSinkV2;
          const outbox = yield* Outbox.EffectOutboxV2;
          const now = yield* DateTime.now;
          // Recovery resends a workflow step cut off during setup while its run is still preparing.
          for (const id of ["child", "scheduled", "step"]) {
            const threadId = ThreadId.make(id);
            const runId = RunId.make(id);
            const commandId = CommandId.make(id);
            const message = makeMessage(threadId, MessageId.make("message:" + id), now, {
              role: "user",
              runId,
              ...(id === "scheduled"
                ? {
                    scheduledTaskId: ScheduledTaskId.make("daily"),
                    creationSource: "server" as const,
                  }
                : {
                    createdBy: "agent" as const,
                    creationSource: "mcp" as const,
                    senderThreadId: ThreadId.make("parent"),
                  }),
            });
            yield* sink.commitCommand({
              threadId,
              commandId,
              commandType: "message.dispatch",
              acceptedAt: now,
              events: [
                threadCreatedEvent("thread:" + id, makeThread(threadId, now)),
                messageUpdatedEvent("message:" + id, message),
                runEvent(
                  "run:" + id,
                  "run.created",
                  makeRun(threadId, runId, now, {
                    status: id === "step" ? "preparing" : "starting",
                  }),
                ),
              ],
              effects: [
                { id, threadId, commandId, request: { type: "provider-turn.start", runId } },
              ],
            });
          }
          expect((yield* observe([])).map((r) => [r.runId, r.pending, r.owner]).sort()).toEqual([
            ["child", 1, 0],
            ["scheduled", 1, 0],
            ["step", 1, 0],
          ]);
          const claim = outbox.claimNext({ workerId: "fixture", lane: "turns" });
          expect(Option.isNone(yield* claim)).toBe(true);
          expect(Option.isNone(yield* outbox.nextClaimableAt({ lane: "turns" }))).toBe(true);
          except.push(RunId.make("scheduled"));
          expect(Option.getOrThrow(yield* claim).id).toBe("scheduled");
          expect(Option.getOrThrow(yield* outbox.get("child"))).toMatchObject({
            status: "pending",
            attemptCount: 0,
          });
          except.push(RunId.make("child"));
          expect(Option.getOrThrow(yield* claim).id).toBe("child");
          expect(Option.isNone(yield* claim)).toBe(true);
          expect(Option.getOrThrow(yield* outbox.get("step"))).toMatchObject({
            status: "pending",
            attemptCount: 0,
          });
        }).pipe(Effect.provide(layer));
      }),
  );
});

describe("Usage pause replication", () => {
  const here = EnvironmentId.make("build-box");
  const origin = EnvironmentId.make("studio");
  const now = Date.parse("2026-03-17T19:12:28Z");

  const driver = ProviderDriverKind.make("codex");
  const copy: PauseCopy = {
    origin,
    revision: 2,
    triggers: [],
    rules: [
      { id: "reserve", driver, expected: [], allow: [], mode: "on", floor: 150, fallback: 50 },
    ],
    readings: [{ key: "known", driver, label: "Garden", left: 49, checked: now, reset: null }],
  };

  it.effect(
    "retries a stale probe once, persists before confirmation and restores a disconnected machine's hold",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        let retries = 0;
        const store = PauseStore.layer.pipe(
          Layer.provide(
            Layer.succeed(Environment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(here),
            }),
          ),
        );
        const runtime = Layer.merge(makePersistenceLayers().layerAll, Settings.layerTest()).pipe(
          Layer.provideMerge(store),
        );
        const checks = makeLocalChecks(
          Effect.succeed({
            readings: [
              {
                driver,
                key: "stale",
                label: "Studio",
                left: 99,
                checked: now - 600_001,
                reset: null,
              },
            ],
            bindings: [{ driver, instanceId: TEST_PROVIDER_INSTANCE_ID }],
          }),
          Effect.sync(() => {
            retries++;
          }),
          () => [],
        );
        yield* Effect.gen(function* () {
          const { tick } = yield* checks;
          const holds = yield* StartHolds;
          const probe = yield* tick({ copy: { ...copy, probe: true }, session: "link" });
          expect(probe?.records).toEqual([]);
          expect(holds()).toEqual([]);
          expect(probe?.readings[0]?.left).toBeNull();
          const receipt = yield* tick({ copy, session: "link" });
          expect(receipt?.records[0]?.trigger).toMatchObject({
            at: now,
            total: 49,
            reason: "fallback",
          });
          expect(retries).toBe(1);
          expect(holds()[0]?.instances).toEqual([TEST_PROVIDER_INSTANCE_ID]);
          for (const [revision, session] of [
            [1, "link"],
            [3, "different-link"],
          ] as const) {
            yield* Effect.flip(tick({ copy: { ...copy, revision, rules: [] }, session }));
            expect(holds()).toHaveLength(1);
          }
        }).pipe(Effect.provide(runtime));
        yield* TestClock.adjust(60_000);
        yield* Effect.gen(function* () {
          expect((yield* StartHolds)()).toHaveLength(1);
          expect((yield* PauseStore.Store).read().records[0]?.trigger?.at).toBe(now);
          const { tick } = yield* checks;
          yield* tick({
            copy: {
              ...copy,
              revision: 3,
              rules: copy.rules.map((rule) => ({ ...rule, mode: "off" as const })),
            },
            session: "link",
          });
          expect((yield* StartHolds)()).toEqual([]);
        }).pipe(Effect.provide(runtime));
      }).pipe(
        Effect.provide(
          Config.layerTest(process.cwd(), { prefix: "pause-fixture-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );
});
