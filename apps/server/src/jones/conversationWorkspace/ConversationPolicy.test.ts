/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import {
  readRuntimeUseTarget,
  revalidateRuntimeUseConversation,
} from "../cleanup/RuntimeUseConversation.ts";
import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
// oxlint-disable effecttsgo/node-builtin-import -- Small synthetic repositories and exact cleanup belong to this fixture.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as ServerConfig from "../../config.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { traceSqlRouting } from "../../persistence/testkit/SqliteRouting.ts";
import * as ServerSettings from "../../serverSettings.ts";
import Migration from "../persistence/Migrations/139_JonesConversationWorkspace.ts";
import { readerPoolOptions } from "../serverParallelism/persistenceOptions.ts";
import WorktreeLookupIndex from "../../persistence/Migrations/142_ThreadWorktreeLookupIndex.ts";
import { describeBackgroundBlocker } from "./backgroundBlocker.ts";
import { makeConversationFolderFixture } from "./ConversationFolder.testkit.ts";
import * as Policy from "./ConversationPolicy.ts";

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "init.defaultBranch=main",
      "-c",
      "user.name=C9 Fixture",
      "-c",
      "user.email=c9@example.invalid",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  ).trim();

it.effect(
  "routes standalone conversation lookups to SQLite readers and sees uncommitted bindings",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* Policy.ConversationPolicy;
      const binding = {
        threadId: "conversation",
        ownerThreadId: "conversation",
        projectId: "project",
        path: "/synthetic/conversation",
        device: "1",
        inode: "2",
        commonDirectory: "/synthetic/repo/.git",
        commit: "commit",
        baseRef: "main",
        state: "conversation",
      } satisfies Policy.Binding;
      const { queries, trace } = traceSqlRouting();
      assert.isNull(yield* service.lookup(binding.threadId).pipe(trace));
      assert.deepEqual(
        queries.map((row) => row.connection),
        ["reader"],
      );
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO jones_conversation_bindings(thread_id,binding)
          VALUES (${binding.threadId},${JSON.stringify(binding)})`;
          assert.deepEqual(yield* service.lookup(binding.threadId), binding);
        }),
      );
    }).pipe(
      Effect.provide(
        Policy.layer.pipe(
          Layer.provideMerge(
            Layer.unwrap(
              Effect.map(ServerConfig.ServerConfig, ({ dbPath }) =>
                Sqlite.layerFromPath(dbPath, readerPoolOptions(2)),
              ),
            ),
          ),
          Layer.provide(ServerConfig.layerTest("/synthetic", { prefix: "conversation-reads-" })),
          Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.effect("lists registered checkouts from the worktree index without scanning threads", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(
      thread_id TEXT PRIMARY KEY, project_id TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT)`;
    yield* WorktreeLookupIndex;
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
      ('live', 'p', NULL, NULL, '{"worktreePath":"/w/live"}'),
      ('shared', 'p', NULL, NULL, '{"worktreePath":"/w/live"}'),
      ('archived', 'p', '2026-01-01', NULL, '{"worktreePath":"/w/archived"}'),
      ('deleted', 'p', NULL, '2026-01-01', '{"worktreePath":"/w/deleted"}'),
      ('null-path', 'p', NULL, NULL, '{"worktreePath":null}'),
      ('no-path', 'p', NULL, NULL, '{}')`;
    const rows = yield* sql.unsafe<{ root: string }>(Policy.registeredCheckoutsQuery);
    assert.deepEqual(rows.map((row) => row.root).toSorted(), ["/w/archived", "/w/live"]);
    const plan = yield* sql.unsafe<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${Policy.registeredCheckoutsQuery}`,
    );
    const details = plan.map((row) => row.detail).join("\n");
    assert.include(details, "orchestration_v2_projection_threads_worktree_lookup_idx");
    assert.notInclude(details, "TEMP B-TREE");
  }).pipe(Effect.provide(NodeSqlite.layer({ filename: ":memory:" }))),
);

it.effect(
  "records launch, immutable turn commits, shared delegation, replay/unknown phases and exact directory obligations",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const parent = NodePath.join(NodeOS.homedir(), "Library", "Caches");
            await NodeFSP.mkdir(parent, { recursive: true });
            return NodeFSP.mkdtemp(NodePath.join(parent, "jones-c9-policy-"));
          }),
          (root) => Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
        );
        const repo = NodePath.join(root, "repo");
        const state = NodePath.join(root, "state");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(repo);
          await NodeFSP.mkdir(state);
          git(repo, "init", "--template=");
          await NodeFSP.writeFile(NodePath.join(repo, "AGENTS.md"), "initial instructions\n");
          git(repo, "add", ".");
          git(repo, "commit", "-qm", "first");
        });
        const database = NodeSqlite.layer({ filename: ":memory:" });
        const config = ServerConfig.layerTest(root, state).pipe(
          Layer.provide(NodeServices.layer),
          Layer.orDie,
        );
        let managed:
          | Pick<
              typeof DEFAULT_SERVER_SETTINGS,
              "worktreesDirectory" | "previousWorktreesDirectories"
            >
          | undefined;
        const settings = Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.sync(() => ({ ...DEFAULT_SERVER_SETTINGS, ...managed })),
        });
        const policyLayer = Policy.layer.pipe(
          Layer.provideMerge(Layer.merge(database, settings)),
          Layer.provideMerge(config),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* Migration;
          // Only the narrow upstream read columns used by allocation; no upstream mutation by production code.
          yield* sql`CREATE TABLE projection_projects(workspace_root TEXT, deleted_at TEXT)`;
          yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, payload_json TEXT, deleted_at TEXT)`;
          const service = yield* Policy.ConversationPolicy;
          const input = {
            threadId: "conversation",
            projectId: "project",
            projectRoot: repo,
            baseRef: "main",
          };
          const config = yield* ServerConfig.ServerConfig;
          const stateRoot = NodePath.join(config.stateDir, "conversation-workspaces");
          for (const dirs of [
            { worktreesDirectory: state, previousWorktreesDirectories: [] },
            { worktreesDirectory: "", previousWorktreesDirectories: [state] },
          ]) {
            managed = dirs;
            const error = yield* service.preflight(input).pipe(Effect.flip);
            assert.equal(error.placementRule, "excluded_root");
          }
          managed = undefined;
          yield* service.preflight(input);
          assert.isFalse(
            yield* Effect.promise(async () =>
              NodeFSP.access(stateRoot).then(
                () => true,
                () => false,
              ),
            ),
          );
          assert.lengthOf(yield* sql`SELECT thread_id FROM jones_conversation_bindings`, 0);
          const reservedCheckout = JSON.stringify({
            worktreePath: NodePath.join(stateRoot, "registered"),
          });
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES('registered',${reservedCheckout},NULL)`;
          const reserved = yield* service.preflight(input).pipe(Effect.flip);
          assert.equal(reserved.placementRule, "reserved_root_registered");
          yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='2026-01-01' WHERE thread_id='registered'`;
          yield* service.preflight(input);
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES('conversation','{"id":"conversation","projectId":"project"}',NULL),('delegate','{"id":"delegate","projectId":"project"}',NULL)`;
          yield* sql`CREATE TRIGGER fixture_binding_failure BEFORE INSERT ON jones_conversation_bindings
            BEGIN SELECT RAISE(ABORT, 'fixture refuses conversation binding'); END`;
          let failures = 0;
          yield* service
            .allocate(
              input,
              Effect.sync(() => {
                failures++;
              }),
            )
            .pipe(Effect.flip);
          assert.equal(failures, 1);
          assert.isNull(yield* service.lookup(input.threadId));
          assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(stateRoot)), []);
          yield* sql`DROP TRIGGER fixture_binding_failure`;
          const [binding, concurrentBinding] = yield* Effect.all(
            [service.allocate(input), service.allocate(input)],
            { concurrency: 2 },
          );
          assert.deepEqual(concurrentBinding, binding);
          assert.lengthOf(yield* Effect.promise(() => NodeFSP.readdir(stateRoot)), 1);
          assert.deepEqual(yield* service.allocate(input), binding);
          assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(binding.path)), []);
          const first = yield* service.startTurn(input.threadId, "turn:first");
          assert.isNotNull(first);
          assert.include(first!.context, "AGENTS.md");
          assert.notInclude(first!.context, "continuationPrompt");
          assert.include(first!.context, "resumes automatically");
          assert.include(first!.context, "attach early");
          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(NodePath.join(repo, "AGENTS.md"), "second instructions\n");
            git(repo, "add", ".");
            git(repo, "commit", "-qm", "second");
          });
          const replay = yield* service.startTurn(input.threadId, "turn:first");
          assert.equal(replay!.binding.commit, first!.binding.commit);
          const next = yield* service.startTurn(input.threadId, "turn:second");
          assert.notEqual(next!.binding.commit, first!.binding.commit);
          assert.equal(next!.binding.path, binding.path);
          assert.equal(
            (yield* service.source(input.threadId, { operation: "read", path: "AGENTS.md" }))
              .content,
            "second instructions\n",
          );
          assert.isTrue(yield* service.acceptsCwd(input.threadId, binding.path));
          // Simulate a macOS APFS reboot assigning a new st_dev while inode
          // and path remain intact.
          const staleDeviceBinding = {
            ...(yield* service.lookup(input.threadId))!,
            device: `${BigInt(binding.device) + 4n}`,
          };
          yield* sql`UPDATE jones_conversation_bindings SET binding=${JSON.stringify(staleDeviceBinding)} WHERE thread_id=${input.threadId}`;
          const afterReboot = yield* service.startTurn(input.threadId, "turn:after-reboot");
          assert.isNotNull(afterReboot);
          assert.equal(afterReboot!.binding.path, binding.path);
          assert.isTrue(yield* service.acceptsCwd(input.threadId, binding.path));
          yield* revalidateRuntimeUseConversation(yield* service.lookup(input.threadId));
          const runtimeScope = { ...input, worktreePath: null, cwd: binding.path };
          const runtimeTarget = yield* readRuntimeUseTarget(runtimeScope);
          assert.equal(runtimeTarget.path, binding.path);
          assert.deepEqual(runtimeTarget.conversation, yield* service.lookup(input.threadId));
          yield* revalidateRuntimeUseConversation(runtimeTarget.conversation);
          assert.deepEqual(
            yield* sql.withTransaction(readRuntimeUseTarget(runtimeScope)),
            runtimeTarget,
          );
          for (const bad of [
            { ...runtimeScope, threadId: "unrelated" },
            { ...runtimeScope, projectId: "foreign-project" },
            { ...runtimeScope, worktreePath: repo },
            { ...runtimeScope, cwd: binding.path + "-replacement" },
          ])
            assert.isTrue(Exit.isFailure(yield* Effect.exit(readRuntimeUseTarget(bad))));

          assert.isFalse(yield* service.acceptsCwd("unrelated", binding.path));
          assert.isFalse(yield* service.acceptsCwd(input.threadId, repo));
          assert.equal(yield* service.dispose(input.threadId, false), "disposed");
          assert.isTrue(Exit.isFailure(yield* Effect.exit(readRuntimeUseTarget(runtimeScope))));
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(revalidateRuntimeUseConversation(runtimeTarget.conversation)),
            ),
          );
          const resumed = yield* service.startTurn(input.threadId, "turn:resumed");
          assert.equal(resumed!.binding.path, binding.path);
          assert.equal(resumed!.binding.commit, next!.binding.commit);
          assert.isTrue(yield* service.acceptsCwd(input.threadId, binding.path));
          yield* service.inherit("delegate", input.threadId);
          assert.equal((yield* service.lookup("delegate"))!.path, binding.path);
          assert.equal(yield* service.dispose("delegate", false), "shared");
          const handoffInput = {
            threadId: input.threadId,
            requestId: "attach:1",
            request: "original",
            commit: next!.binding.commit,
            baseRef: "main",
            startedFromOrigin: false,
          };
          const record = yield* service.reserveHandoff(handoffInput);
          assert.deepEqual(yield* service.reserveHandoff(handoffInput), record);
          assert.equal(
            (yield* service
              .reserveHandoff({ ...handoffInput, request: "different" })
              .pipe(Effect.flip)).reason,
            "handoff_conflict",
          );
          const issued = yield* service.updateHandoff(record, { phase: "checkout_issued" });
          assert.deepEqual(yield* service.readHandoff(input.threadId), issued);
          assert.equal(
            (yield* service.updateHandoff(record, { phase: "checkout_issued" }).pipe(Effect.flip))
              .reason,
            "handoff_conflict",
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(binding.path, "owner-note"), "retained"),
          );
          assert.isFalse(yield* service.acceptsCwd(input.threadId, binding.path));
          assert.equal(yield* service.dispose(input.threadId, true), "conversation_dir_nonempty");
          assert.isFalse(yield* service.acceptsCwd(input.threadId, binding.path));
          const obligations = yield* sql<{
            path: string;
            thread_id: string;
          }>`SELECT path,thread_id FROM jones_conversation_obligations`;
          assert.deepEqual(obligations, [{ path: binding.path, thread_id: input.threadId }]);
          assert.equal(
            yield* Effect.promise(() =>
              NodeFSP.readFile(NodePath.join(binding.path, "owner-note"), "utf8"),
            ),
            "retained",
          );
          yield* service.fallback("other-adapter", "cursor", "adapter proof unavailable; eager");
          assert.lengthOf(
            yield* sql`SELECT 1 FROM jones_conversation_fallbacks WHERE thread_id='other-adapter'`,
            1,
          );
        }).pipe(Effect.provide(policyLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

type BlockerInput = Parameters<typeof describeBackgroundBlocker>[0];
const privateText = "PRIVATE prompt or command";

const describeBlocker = (input: {
  readonly tasks?: ReadonlyArray<object>;
  readonly subagents?: ReadonlyArray<object>;
  readonly turnItems?: ReadonlyArray<object>;
}) =>
  describeBackgroundBlocker({
    session: { id: "session:1", providerInstanceId: "claudeAgent" },
    providerThreads: [
      { id: "owner", providerSessionId: "session:1", pendingBackgroundTasks: input.tasks ?? [] },
      {
        id: "other",
        providerSessionId: "session:2",
        pendingBackgroundTasks: [{ taskId: "elsewhere", kind: "command" }],
      },
    ],
    subagents: input.subagents ?? [],
    turnItems: input.turnItems ?? [],
  } as unknown as BlockerInput);

const nativeSubagent = {
  origin: "provider_native",
  providerThreadId: "owner",
  prompt: privateText,
};

it("names the tasks and native subagents that hold the session", () => {
  assert.equal(
    describeBlocker({
      tasks: [{ taskId: "b12", kind: "command", description: privateText }],
      subagents: [
        { ...nativeSubagent, id: "node:1", nativeTaskRef: { nativeId: "agent-7" } },
        { ...nativeSubagent, id: "node:2", nativeTaskRef: null, origin: "app_owned" },
        { ...nativeSubagent, id: "node:3", nativeTaskRef: null, providerThreadId: "other" },
      ],
    }),
    "Blocked by session session:1 (claudeAgent): command b12, subagent agent-7.",
  );
});

it("falls back to a running command, then to the session alone", () => {
  assert.equal(
    describeBlocker({
      turnItems: [
        { id: "item:1", providerThreadId: "owner", input: privateText },
        { id: "item:2", providerThreadId: "other", input: privateText },
      ],
    }),
    "Blocked by session session:1 (claudeAgent): command item:1.",
  );
  assert.equal(
    describeBlocker({}),
    "Blocked by session session:1 (claudeAgent). It lists no task, so it may hold a scheduled wakeup or a result it has not delivered.",
  );
});

it("bounds the list and hides an ID that is not a plain identifier", () => {
  const tasks = ["a", "b", privateText, "d", "e"].map((taskId) => ({ taskId, kind: "monitor" }));
  assert.equal(
    describeBlocker({ tasks }),
    "Blocked by session session:1 (claudeAgent): monitor a, monitor b, an unnamed monitor and 2 more.",
  );
});
const parent = "parent";
const child = "child";
const idle = () => Effect.succeed(false);
const prepare = (
  fixture: Effect.Success<ReturnType<typeof makeConversationFolderFixture>>,
  threadId = parent,
  sessionCwd: string | null = null,
) => fixture.policy.prepareTurnDirectory({ threadId, sessionCwd, hasBackgroundWork: idle });

it.effect("keeps a folder that can still host the turn", () =>
  Effect.gen(function* () {
    const fixture = yield* makeConversationFolderFixture(parent);
    const unchanged = { previousPath: null, replaced: null };
    assert.deepEqual(yield* prepare(fixture), unchanged);
    // A session opened elsewhere, such as one shared with another thread, is not ours to retire.
    assert.deepEqual(yield* prepare(fixture, parent, "/another/thread"), unchanged);
    assert.deepEqual(yield* fixture.policy.lookup(parent), fixture.binding);
    // A settled thread reopens in the folder settlement removed.
    assert.equal(yield* fixture.policy.dispose(parent, false), "disposed");
    assert.deepEqual(yield* prepare(fixture), unchanged);
    assert.equal(
      (yield* fixture.policy.startTurn(parent, "run:reopened"))!.binding.path,
      fixture.binding.path,
    );
    assert.deepEqual(yield* fixture.obligations, []);
  }).pipe(Effect.scoped),
);

it.effect.each(["leftover", "settled leftover", "missing", "replaced", "symlink"] as const)(
  "moves the thread to a new empty folder: %s",
  (fault) =>
    Effect.gen(function* () {
      const fixture = yield* makeConversationFolderFixture(parent);
      const old = fixture.binding.path;
      if (fault === "leftover" || fault === "settled leftover")
        yield* fixture.write(old, "owner-note", "keep");
      if (fault === "settled leftover")
        assert.equal(yield* fixture.policy.dispose(parent, false), "conversation_dir_nonempty");
      if (fault === "missing") yield* Effect.promise(() => NodeFSP.rmdir(old));
      if (fault === "replaced" || fault === "symlink")
        yield* Effect.promise(async () => {
          await NodeFSP.rename(old, `${old}-moved`);
          if (fault === "symlink") return NodeFSP.symlink(`${old}-moved`, old);
          await NodeFSP.mkdir(old);
          await NodeFSP.writeFile(`${old}/owner-note`, "keep");
        });
      assert.isTrue(
        (yield* Effect.exit(fixture.policy.startTurn(parent, "run:1")))._tag === "Failure",
      );

      const result = yield* prepare(fixture);
      assert.equal(result.previousPath, old);
      assert.equal(result.replaced?.path, old);
      const turn = yield* fixture.policy.startTurn(parent, "run:1");
      const next = turn!.binding.path;
      assert.notEqual(next, old);
      assert.deepEqual(yield* fixture.list(next), []);
      assert.notInclude(turn!.context, old);
      assert.isTrue(yield* fixture.policy.acceptsCwd(parent, next));
      assert.isFalse(yield* fixture.policy.acceptsCwd(parent, old));
      assert.deepEqual(
        (yield* fixture.obligations).map(({ path, thread_id }) => ({ path, thread_id })),
        [{ path: old, thread_id: parent }],
      );
      if (fault !== "missing" && fault !== "symlink")
        assert.equal(yield* fixture.read(old, "owner-note"), "keep");
      if (fault === "symlink")
        assert.isTrue((yield* Effect.promise(() => NodeFSP.lstat(old))).isSymbolicLink());

      // A start interrupted after the move still learns which session to retire.
      assert.deepEqual(yield* prepare(fixture, parent, old), {
        previousPath: old,
        replaced: null,
      });
      assert.deepEqual(yield* prepare(fixture, parent, next), {
        previousPath: null,
        replaced: null,
      });
    }).pipe(Effect.scoped),
);

it.effect("reopens a settled folder once its leftover files are gone", () =>
  Effect.gen(function* () {
    const fixture = yield* makeConversationFolderFixture(parent);
    const old = fixture.binding.path;
    yield* fixture.write(old, "owner-note", "keep");
    yield* fixture.policy.dispose(parent, false);
    yield* Effect.promise(() => NodeFSP.unlink(`${old}/owner-note`));
    assert.isNull((yield* prepare(fixture)).replaced);
    assert.equal((yield* fixture.policy.startTurn(parent, "run:1"))!.binding.path, old);
    assert.isTrue(yield* fixture.policy.acceptsCwd(parent, old));
  }).pipe(Effect.scoped),
);

it.effect("moves every idle thread that shares the folder and waits for a working one", () =>
  Effect.gen(function* () {
    const fixture = yield* makeConversationFolderFixture(parent);
    const old = fixture.binding.path;
    yield* fixture.addThread(child);
    yield* fixture.policy.inherit(child, parent);
    yield* fixture.policy.startTurn(child, "run:child");
    yield* fixture.write(old, "owner-note", "keep");

    for (const status of ["starting", "running", "waiting"]) {
      yield* fixture.setRun(child, "run:child", status);
      const error = yield* prepare(fixture).pipe(Effect.flip);
      assert.equal(error.reason, "shared_directory_busy");
    }
    yield* fixture.setRun(child, "run:child", "completed");
    const error = yield* fixture.policy
      .prepareTurnDirectory({
        threadId: parent,
        sessionCwd: null,
        hasBackgroundWork: (threadId) => Effect.succeed(threadId === child),
      })
      .pipe(Effect.flip);
    assert.equal(error.reason, "shared_directory_busy");
    assert.equal((yield* fixture.policy.lookup(child))!.path, old);
    assert.deepEqual(yield* fixture.obligations, []);
    assert.lengthOf(yield* fixture.folders, 1);

    // Two sharers starting together must not refuse each other: neither has taken the folder.
    yield* fixture.setRun(child, "run:child-next", "starting");
    yield* fixture.setRun(parent, "run:parent", "starting");
    const results = yield* Effect.all([prepare(fixture), prepare(fixture, child)], {
      concurrency: 2,
    });
    assert.lengthOf(
      results.filter((result) => result.replaced !== null),
      1,
    );
    const next = (yield* fixture.policy.lookup(parent))!;
    assert.notEqual(next.path, old);
    assert.equal((yield* fixture.policy.lookup(child))!.path, next.path);
    assert.deepEqual(yield* fixture.policy.sharing(parent), [child, parent]);
    assert.isTrue(yield* fixture.policy.acceptsCwd(child, next.path));
  }).pipe(Effect.scoped),
);

it.effect("keeps an unfinished worktree handoff valid after the folder is replaced", () =>
  Effect.gen(function* () {
    const fixture = yield* makeConversationFolderFixture(parent);
    const old = fixture.binding.path;
    const record = yield* fixture.policy.reserveHandoff({
      threadId: parent,
      requestId: "attach",
      request: "request",
      commit: fixture.binding.commit,
      baseRef: fixture.binding.baseRef,
      startedFromOrigin: false,
    });
    yield* fixture.write(old, "owner-note", "keep");
    yield* prepare(fixture);
    const next = (yield* fixture.policy.lookup(parent))!.path;
    assert.notEqual(next, old);
    assert.deepEqual(yield* fixture.policy.readHandoff(parent), record);
    yield* fixture.policy.markAttached(parent);
    assert.equal(yield* fixture.policy.dispose(parent, true), "disposed");
    assert.deepEqual(yield* prepare(fixture), { previousPath: null, replaced: null });
    assert.equal(yield* fixture.read(old, "owner-note"), "keep");
  }).pipe(Effect.scoped),
);

it.effect("removes the unused new folder when the move cannot be saved", () =>
  Effect.gen(function* () {
    const fixture = yield* makeConversationFolderFixture(parent);
    const old = fixture.binding.path;
    yield* fixture.write(old, "owner-note", "keep");
    yield* fixture.sql`CREATE TRIGGER fixture_refuses_move BEFORE UPDATE ON jones_conversation_bindings
      BEGIN SELECT RAISE(ABORT, 'fixture refuses move'); END`;
    yield* prepare(fixture).pipe(Effect.flip);
    assert.lengthOf(yield* fixture.folders, 1);
    assert.deepEqual(yield* fixture.obligations, []);
    assert.equal((yield* fixture.policy.lookup(parent))!.path, old);
    yield* fixture.sql`DROP TRIGGER fixture_refuses_move`;
    assert.equal((yield* prepare(fixture)).replaced?.path, old);
  }).pipe(Effect.scoped),
);
