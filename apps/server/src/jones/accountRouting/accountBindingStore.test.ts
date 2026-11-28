import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import mcpLaunchMigration from "../persistence/Migrations/112_JonesClientLaunchRequests.ts";
import migration from "../persistence/Migrations/169_JonesAutoAccountBindings.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { accountIdentityDigest } from "./accountBinding.ts";
import { makeAccountBindingStore } from "./accountBindingStore.ts";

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
