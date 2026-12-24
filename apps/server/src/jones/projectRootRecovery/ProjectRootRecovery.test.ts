// oxlint-disable effecttsgo/node-builtin-import -- Disposable repositories and an in-memory database exercise the turn-start recovery path.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { command } from "../workspaceRetirement/Conformance.testkit.ts";
import { exists } from "../workspaceRetirement/Filesystem.ts";
import { acquireRepos, releaseRepos } from "./Checkout.testkit.ts";
import { ensureProjectRoot, noticeEvent } from "./ProjectRootRecovery.ts";

const repos = Effect.acquireRelease(Effect.promise(acquireRepos), (repos) =>
  Effect.promise(() => releaseRepos(repos)),
);

const registerProject = Effect.fn("test.registerProject")(function* (
  projectId: string,
  workspaceRoot: string,
  options: { readonly deleted?: boolean } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const timestamp = "2026-12-01T00:00:00.000Z";
  yield* sql`INSERT INTO projection_projects ${sql.insert({
    project_id: projectId,
    title: projectId,
    workspace_root: workspaceRoot,
    scripts_json: "[]",
    created_at: timestamp,
    updated_at: timestamp,
    deleted_at: options.deleted === true ? timestamp : null,
  })}`;
});

const factsRow = Effect.fn("test.factsRow")(function* (projectId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    checkout_kind: string;
    git_common_dir: string;
    branch: string | null;
    origin_url: string | null;
  }>`SELECT checkout_kind, git_common_dir, branch, origin_url
    FROM jones_project_root_facts WHERE project_id = ${projectId}`;
  return rows[0] ?? null;
});

const recoveryRow = Effect.fn("test.recoveryRow")(function* (projectId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ state: string; run_id: string; outcome: string | null }>`
    SELECT state, run_id, outcome FROM jones_project_root_recoveries WHERE project_id = ${projectId}`;
  return rows[0] ?? null;
});

const start = (projectId: string, workspaceRoot: string, remote: string | null = null) =>
  ensureProjectRoot({
    projectId,
    runId: `run-${projectId}`,
    workspaceRoot,
    repositoryRemoteUrl: remote,
  });

it.effect("records a present root's facts and leaves the turn unchanged", () =>
  Effect.gen(function* () {
    const f = yield* repos;
    yield* registerProject("project-present", f.root);
    assert.isNull(yield* start("project-present", f.root));
    assert.deepEqual(yield* factsRow("project-present"), {
      checkout_kind: "linked_worktree",
      git_common_dir: f.bare,
      branch: "work/adoption",
      origin_url: f.origin,
    });
    assert.isNull(yield* recoveryRow("project-present"));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("records nothing for a project that is no longer registered at that root", () =>
  Effect.gen(function* () {
    const f = yield* repos;
    yield* registerProject("project-deleted", f.root, { deleted: true });
    yield* registerProject("project-moved", NodePath.join(f.base, "elsewhere"));
    assert.isNull(yield* start("project-deleted", f.root));
    assert.isNull(yield* start("project-moved", f.root));
    assert.isNull(yield* factsRow("project-deleted"));
    assert.isNull(yield* factsRow("project-moved"));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("recreates a deleted linked-worktree root from its recorded repository", () =>
  Effect.gen(function* () {
    const f = yield* repos;
    yield* registerProject("project-lift", f.root);
    assert.isNull(yield* start("project-lift", f.root));
    // The incident: a cleanup tool removed the worktree together with its registration.
    yield* Effect.promise(() => command(f.bare, ["worktree", "remove", "--force", f.root]));
    const notice = yield* start("project-lift", f.root);
    assert.deepEqual(notice, {
      signal: "project-root-recreated",
      title: "Project folder restored",
      level: "info",
      message: `Jones Code recreated the missing project folder ${f.root} as a Git worktree of ${f.bare} on its recorded branch work/adoption.`,
    });
    assert.strictEqual(
      yield* Effect.promise(() => command(f.root, ["symbolic-ref", "--short", "HEAD"])),
      "work/adoption",
    );
    assert.deepEqual(yield* recoveryRow("project-lift"), {
      state: "recreated",
      run_id: "run-project-lift",
      outcome: notice?.message ?? null,
    });
    // A second start finds the folder present and does nothing more.
    assert.isNull(yield* start("project-lift", f.root));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("clones from the project's repository identity when nothing was recorded", () =>
  Effect.gen(function* () {
    const f = yield* repos;
    const root = NodePath.join(f.base, "unrecorded");
    yield* registerProject("project-identity", root);
    const notice = yield* start("project-identity", root, f.origin);
    assert.strictEqual(notice?.signal, "project-root-recreated");
    assert.include(notice?.message ?? "", `by cloning ${f.origin} (the project's repository)`);
    assert.strictEqual(
      yield* Effect.promise(() => command(root, ["symbolic-ref", "--short", "HEAD"])),
      "main",
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("leaves an unrecoverable missing root to the existing missing-workspace error", () =>
  Effect.gen(function* () {
    const f = yield* repos;
    const root = NodePath.join(f.base, "never-recorded");
    yield* registerProject("project-unknown", root);
    assert.isNull(yield* start("project-unknown", root));
    assert.isFalse(yield* Effect.promise(() => exists(root)));
    assert.isNull(yield* recoveryRow("project-unknown"));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("reports a failed recovery and records why", () =>
  Effect.gen(function* () {
    const f = yield* repos;
    yield* registerProject("project-failed", f.root);
    assert.isNull(yield* start("project-failed", f.root));
    yield* Effect.promise(() => NodeFSP.rm(f.root, { recursive: true }));
    yield* Effect.promise(() => NodeFSP.rm(f.bare, { recursive: true }));
    yield* Effect.promise(() => NodeFSP.rm(f.origin, { recursive: true }));
    const notice = yield* start("project-failed", f.root);
    assert.strictEqual(notice?.signal, "project-root-recovery-failed");
    assert.strictEqual(notice?.level, "warning");
    assert.match(notice?.message ?? "", /could not recreate it \(git clone failed/);
    assert.match(notice?.message ?? "", /Restore the folder at this path before retrying\.$/);
    assert.strictEqual((yield* recoveryRow("project-failed"))?.state, "failed");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("ensureProjectRoot records a present root's facts, then recreates it once missing", () =>
  Effect.gen(function* () {
    const f = yield* repos;
    yield* registerProject("project-ensure", f.root);
    const ensure = ensureProjectRoot({
      projectId: "project-ensure",
      runId: "worktree-handoff:thread-1",
      workspaceRoot: f.root,
      repositoryRemoteUrl: null,
    });
    assert.isNull(yield* ensure);
    assert.deepEqual(yield* factsRow("project-ensure"), {
      checkout_kind: "linked_worktree",
      git_common_dir: f.bare,
      branch: "work/adoption",
      origin_url: f.origin,
    });
    assert.isNull(yield* recoveryRow("project-ensure"));
    yield* Effect.promise(() => command(f.bare, ["worktree", "remove", "--force", f.root]));
    const notice = yield* ensure;
    assert.strictEqual(notice?.signal, "project-root-recreated");
    assert.isTrue(yield* Effect.promise(() => exists(f.root)));
    assert.deepEqual(yield* recoveryRow("project-ensure"), {
      state: "recreated",
      run_id: "worktree-handoff:thread-1",
      outcome: notice?.message ?? null,
    });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("places the notice after the run's existing items", () => {
  const runId = RunId.make("run-1");
  const now = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");
  const items: Array<Pick<OrchestrationV2TurnItem, "runId" | "ordinal">> = [
    { runId, ordinal: 3 },
    { runId: RunId.make("run-0"), ordinal: 9 },
  ];
  const event = noticeEvent({
    run: {
      id: runId,
      threadId: ThreadId.make("thread-1"),
      providerInstanceId: ProviderInstanceId.make("claude"),
    },
    itemId: TurnItemId.make("item-1"),
    nodeId: null,
    providerThreadId: null,
    turnItems: items,
    now,
    notice: {
      signal: "project-root-recreated",
      title: "Project folder restored",
      level: "info",
      message: "restored",
    },
  });
  assert.strictEqual(event.payload.ordinal, 4);
  assert.deepInclude(event.payload, { type: "system_notice", level: "info", message: "restored" });
});
