import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import { layerReaderDatabase, traceSqlRouting } from "../../persistence/testkit/SqliteRouting.ts";
import mcpLaunchMigration from "../persistence/Migrations/112_JonesClientLaunchRequests.ts";
import migration from "../persistence/Migrations/176_JonesAutoAccountBindings.ts";
import routingPolicyMigration from "../persistence/Migrations/187_JonesAccountRoutingPolicies.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { accountIdentityDigest } from "./accountBinding.ts";
import { makeAccountBindingStore } from "./accountBindingStore.ts";
import type { FamilyRoutingPolicy, RoutingCandidate } from "./routingPolicy.ts";
import { makeRoutingPolicyStore } from "./routingPolicyStore.ts";

it.effect("routes standalone binding reads to SQLite readers and sees uncommitted bindings", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = makeAccountBindingStore(sql, makeJonesTablePresence(sql));
    const threadId = ThreadId.make("routing-thread");
    const instanceId = ProviderInstanceId.make("account-a");
    const digest = accountIdentityDigest("codex", "synthetic");
    const { queries, trace } = traceSqlRouting();
    assert.isUndefined(yield* store.read(threadId, instanceId).pipe(trace));
    assert.isUndefined(yield* store.readProvenance(threadId).pipe(trace));
    assert.isUndefined(
      yield* store.readKeyedLaunch(CommandId.make("mcp-launch:v1:unclaimed")).pipe(trace),
    );
    assert.deepEqual(yield* store.listAccountKeys([instanceId]).pipe(trace), []);
    assert.isAtLeast(queries.length, 4);
    assert.deepEqual([...new Set(queries.map((row) => row.connection))], ["reader"]);

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* store.commit({ instanceId, digest }, [
          { threadId, payload: { modelSelection: { instanceId, model: "synthetic" } } },
        ]);
        assert.equal(yield* store.read(threadId, instanceId), digest);
        assert.deepEqual(yield* store.listAccountKeys([instanceId]), [{ instanceId, digest }]);
      }),
    );
  }).pipe(Effect.provide(layerReaderDatabase)),
);

it.effect(
  "keeps the admission with the accepted creation across readers and rolls back with it",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("synthetic-new-thread");
      const instanceId = ProviderInstanceId.make("account-a");
      const another = ProviderInstanceId.make("account-b");
      const digest = accountIdentityDigest("codex", "synthetic-native-account");
      const store = makeAccountBindingStore(sql, makeJonesTablePresence(sql));
      const creation = {
        threadId,
        payload: { modelSelection: { instanceId, model: "synthetic-model" } },
      };
      assert.isUndefined(yield* store.read(threadId, instanceId));
      yield* mcpLaunchMigration;
      yield* migration;
      const aborted = yield* store
        .commit({ instanceId, digest }, [creation])
        .pipe(Effect.andThen(Effect.fail("rollback")), sql.withTransaction, Effect.exit);
      assert.equal(aborted._tag, "Failure");
      assert.isUndefined(yield* store.read(threadId, instanceId));
      const mismatched = yield* Effect.exit(
        store.commit({ instanceId: another, digest }, [creation]),
      );
      assert.equal(mismatched._tag, "Failure");
      yield* sql.withTransaction(store.commit({ instanceId, digest }, [creation]));

      const reopened = makeAccountBindingStore(sql, makeJonesTablePresence(sql));
      assert.equal(yield* reopened.read(threadId, instanceId), digest);
      assert.isUndefined(yield* reopened.read(threadId, another));
      assert.notEqual(digest, accountIdentityDigest("codex", "changed-native-account"));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("retains the physical root with an accepted public Auto launch", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* mcpLaunchMigration;
    yield* migration;
    const store = makeAccountBindingStore(sql, makeJonesTablePresence(sql));
    const commandId = CommandId.make("launch-with-root-alias");
    const projectId = ProjectId.make("synthetic-project");
    const threadId = ThreadId.make("synthetic-accepted-thread");
    const request = { commandId, projectId, threadId, digest: "synthetic-request" };
    const workspace = {
      projectRoot: "/checkouts/root-alias",
      physicalRoot: "/checkouts/root",
      worktreePath: null,
    };
    const acceptance = { sequence: 1, firstMessage: null };
    yield* store.recordLaunch({ request, workspace }, threadId, null, acceptance);
    assert.deepEqual(yield* store.readLaunch(commandId), {
      ...workspace,
      projectId,
      threadId,
      digest: request.digest,
      refusal: null,
      acceptance,
    });

    const olderCommandId = CommandId.make("older-launch-without-physical-root");
    const olderWorkspace = { projectRoot: workspace.projectRoot, worktreePath: null };
    yield* store.recordLaunch(
      { request: { ...request, commandId: olderCommandId }, workspace: olderWorkspace },
      null,
      "Synthetic refusal",
    );
    assert.deepEqual(yield* store.readLaunch(olderCommandId), {
      ...olderWorkspace,
      projectId,
      threadId: null,
      digest: request.digest,
      refusal: "Synthetic refusal",
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("retains a single preparation workspace for the initial Auto run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* mcpLaunchMigration;
    yield* migration;
    const store = makeAccountBindingStore(sql, makeJonesTablePresence(sql));
    const threadId = ThreadId.make("synthetic-auto-thread");
    const runId = RunId.make("synthetic-initial-run");
    const nextRunId = RunId.make("synthetic-next-run");
    const workspace = {
      projectRoot: "/checkouts/root-alias",
      physicalRoot: "/checkouts/root",
      worktreePath: null,
    };
    const instanceId = ProviderInstanceId.make("synthetic-account");
    yield* store.commit({ instanceId, digest: "synthetic" }, [
      { threadId, payload: { modelSelection: { instanceId, model: "synthetic-model" } } },
    ]);
    assert.isUndefined(yield* store.readPreparationWorkspace(threadId, runId));
    yield* store.recordPreparationWorkspace(threadId, runId, workspace);
    assert.equal(
      (yield* store
        .recordPreparationWorkspace(threadId, nextRunId, {
          ...workspace,
          physicalRoot: "/checkouts/other-root",
        })
        .pipe(Effect.exit))._tag,
      "Failure",
    );
    assert.deepEqual(yield* store.readPreparationWorkspace(threadId, runId), workspace);
    assert.isUndefined(yield* store.readPreparationWorkspace(threadId, nextRunId));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

describe("routing policy store", () => {
  const family = ProviderDriverKind.make("codex");
  const timestamp = Date.parse("2026-11-23T12:00:00Z");
  const reset = timestamp + 86_400_000;
  const edit = {
    schemaVersion: 1,
    family,
    agentPins: "honor",
    exclude: [],
    rules: [
      {
        id: "rule",
        label: "Burn-down",
        enabled: true,
        phases: [
          {
            id: "first",
            accounts: ["steven", "wallace"],
            strategy: "ordered",
            drainTo: "zero",
            until: "allHitWeeklyZero",
            whenStalled: "wait",
          },
        ],
        onComplete: "hold",
      },
    ],
  } as const satisfies Omit<FamilyRoutingPolicy, "revision" | "epoch" | "updatedAt">;

  const exhausted = (account: string, observedAt: number): RoutingCandidate => ({
    instanceId: ProviderInstanceId.make(account),
    accountIdentityDigest: account,
    allowance: { status: "blocked", resetsAt: reset },
    evidence: {
      observedAt,
      windows: [{ usedPercent: 100, resetsAt: reset, durationMs: 604_800_000, scope: "weekly" }],
    },
  });

  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });

  it.effect("uses revision CAS for edits and preserves progress across toggling a rule", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
      assert.isUndefined(yield* store.read(family, timestamp));
      assert.isUndefined(yield* store.readEpoch(family, timestamp));
      yield* routingPolicyMigration;
      assert.isUndefined(yield* store.read(family, timestamp));
      const first = yield* store.save(edit, 0, timestamp);
      assert.deepEqual([first.revision, first.epoch], [1, 1]);

      const results = yield* Effect.all(
        [
          store.save(edit, 1, timestamp + 1).pipe(Effect.result),
          store.save(edit, 1, timestamp + 1).pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      assert.deepEqual(results.map((outcome) => outcome._tag).sort(), ["Failure", "Success"]);
      const conflict = results.find((outcome) => outcome._tag === "Failure");
      assert.match(String(conflict?.failure), /RoutingPolicyRevisionConflict/);
      assert.equal((yield* store.read(family, timestamp + 1))?.policy.revision, 2);

      yield* TestClock.setTime(timestamp + 2);
      yield* store.evaluate({ family, candidates: [exhausted("wallace", timestamp + 2)] });
      const disabled = yield* store.save(
        { ...edit, rules: [{ ...edit.rules[0], enabled: false }] },
        2,
        timestamp + 3,
      );
      assert.deepEqual([disabled.revision, disabled.epoch], [3, 3]);
      const enabled = yield* store.save(edit, 3, timestamp + 4);
      assert.deepEqual([enabled.revision, enabled.epoch], [4, 4]);
      assert.deepEqual(
        (yield* store.read(family, timestamp + 4))?.latches.map(({ accountKey }) => accountKey),
        ["wallace"],
      );
      assert.isUndefined(yield* store.read(ProviderDriverKind.make("claudeAgent"), timestamp));
      const replacedPhase = { ...edit.rules[0].phases[0], accounts: ["steven"] };
      yield* store.save(
        { ...edit, rules: [{ ...edit.rules[0], phases: [replacedPhase] }] },
        4,
        timestamp + 5,
      );
      assert.deepEqual((yield* store.read(family, timestamp + 5))?.latches, []);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "commits exhaustion and phase advancement atomically, retains reset evidence and rearms",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* routingPolicyMigration;
        const store = makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
        yield* store.save(edit, 0, timestamp);
        yield* TestClock.setTime(timestamp + 1);
        const wallace = exhausted("wallace", timestamp + 1);
        yield* store.evaluate({ family, candidates: [wallace] });
        assert.equal((yield* store.read(family, timestamp + 1))?.policy.epoch, 1);

        yield* TestClock.setTime(timestamp + 2);
        const steven = exhausted("steven", timestamp + 2);
        const finish = store.evaluate({ family, candidates: [steven] });
        yield* finish.pipe(
          Effect.andThen(Effect.fail("rollback")),
          sql.withTransaction,
          Effect.result,
        );
        const reopened = makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
        const afterRollback = yield* reopened.read(family, timestamp + 2);
        assert.equal(afterRollback?.policy.epoch, 1);
        assert.deepEqual(
          afterRollback?.latches.map(({ accountKey }) => accountKey),
          ["wallace"],
        );

        const finished = yield* finish;
        assert.deepEqual(finished?.decision, { reason: "ruleComplete", nextReset: reset });
        assert.equal((yield* reopened.read(family, timestamp + 2))?.policy.epoch, 2);
        assert.deepEqual((yield* reopened.evaluate({ family, candidates: [] }))?.decision, {
          reason: "ruleComplete",
          nextReset: reset,
        });
        assert.equal((yield* reopened.read(family, timestamp + 2))?.policy.epoch, 2);
        const rearmed = yield* reopened.rearm(family, "rule", 1, timestamp + 3);
        assert.deepEqual([rearmed.revision, rearmed.epoch], [2, 3]);
        assert.deepEqual((yield* store.read(family, timestamp + 3))?.latches, []);
        yield* TestClock.setTime(timestamp + 4);
        const replayed = yield* reopened.evaluate({ family, candidates: [steven, wallace] });
        assert.deepEqual(replayed?.newLatches, []);
        assert.equal(replayed?.phaseIndex, 0);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("advances the epoch once at timed activation and once at read-time expiry", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* routingPolicyMigration;
      const store = makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
      const startsAt = DateTime.formatIso(DateTime.makeUnsafe(timestamp + 10));
      const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(timestamp + 20));
      yield* store.save(
        { ...edit, rules: [{ ...edit.rules[0], startsAt, expiresAt }] },
        0,
        timestamp,
      );
      assert.equal((yield* store.read(family, timestamp + 9))?.policy.epoch, 1);
      assert.equal((yield* store.read(family, timestamp + 10))?.policy.epoch, 2);

      yield* TestClock.setTime(timestamp + 20);
      const evaluated = yield* store.evaluate({
        family,
        candidates: [exhausted("steven", timestamp + 19)],
      });
      assert.isNull(evaluated?.ruleId);
      assert.deepEqual(evaluated?.newLatches, []);
      const expired = yield* store.read(family, timestamp + 20);
      assert.deepEqual([expired?.policy.revision, expired?.policy.epoch], [1, 3]);
      assert.equal((yield* store.read(family, timestamp + 21))?.policy.epoch, 3);
    }).pipe(Effect.provide(sqlite)),
  );
});
