// oxlint-disable effecttsgo/node-builtin-import -- Synthetic Git repository and exact fixture teardown.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../../config.ts";
import Migration from "../persistence/Migrations/139_JonesConversationWorkspace.ts";
import * as Policy from "./ConversationPolicy.ts";

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "init.defaultBranch=main",
      "-c",
      "user.name=Folder Fixture",
      "-c",
      "user.email=folder@example.invalid",
      ...args,
    ],
    {
      cwd,
      timeout: 3000,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  );

/** The real policy over SQLite and folders on disk, with one allocated conversation. */
export const makeConversationFolderFixture = Effect.fn("makeConversationFolderFixture")(function* (
  threadId: string,
) {
  const root = yield* Effect.acquireRelease(
    Effect.promise(async () => {
      // The policy refuses folders inside the system temporary directory.
      const cache = NodePath.join(NodeOS.homedir(), "Library", "Caches");
      await NodeFSP.mkdir(cache, { recursive: true });
      return NodeFSP.mkdtemp(NodePath.join(cache, "jones-conversation-folder-"));
    }),
    (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
  );
  const repo = NodePath.join(root, "repo");
  const state = NodePath.join(root, "state");
  yield* Effect.promise(async () => {
    await NodeFSP.mkdir(repo);
    await NodeFSP.mkdir(state);
    git(repo, "init", "--template=");
    git(repo, "commit", "--allow-empty", "-qm", "source");
  });
  const services = yield* Layer.build(
    Policy.layer.pipe(
      Layer.provideMerge(NodeSqlite.layer({ filename: ":memory:" })),
      Layer.provideMerge(ServerConfig.layerTest(root, state)),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  const sql = Context.get(services, SqlClient.SqlClient);
  const policy = Context.get(services, Policy.ConversationPolicy);
  const stateRoot = NodePath.join(
    Context.get(services, ServerConfig.ServerConfig).stateDir,
    "conversation-workspaces",
  );
  yield* Migration.pipe(Effect.provideService(SqlClient.SqlClient, sql));
  // Only the upstream columns the policy reads.
  yield* sql`CREATE TABLE projection_projects(workspace_root TEXT, deleted_at TEXT)`;
  yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, payload_json TEXT, deleted_at TEXT)`;
  yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL)`;
  const addThread = (id: string) =>
    sql`INSERT INTO orchestration_v2_projection_threads VALUES(${id},${JSON.stringify({ id, projectId: "project" })},NULL)`;
  yield* addThread(threadId);
  const binding = yield* policy.allocate({
    threadId,
    projectId: "project",
    projectRoot: repo,
    baseRef: "main",
  });
  return {
    policy,
    sql,
    binding,
    addThread,
    setRun: (id: string, runId: string, status: string) =>
      sql`INSERT INTO orchestration_v2_projection_runs VALUES(${runId},${id},${status})
        ON CONFLICT(run_id) DO UPDATE SET status=excluded.status`,
    obligations: sql<{ path: string; thread_id: string; reason: string }>`
      SELECT path, thread_id, reason FROM jones_conversation_obligations ORDER BY path`,
    folders: Effect.promise(() => NodeFSP.readdir(stateRoot)),
    write: (directory: string, name: string, content: string) =>
      Effect.promise(() => NodeFSP.writeFile(NodePath.join(directory, name), content)),
    read: (directory: string, name: string) =>
      Effect.promise(() => NodeFSP.readFile(NodePath.join(directory, name), "utf8")),
    list: (directory: string) => Effect.promise(() => NodeFSP.readdir(directory)),
  };
});
