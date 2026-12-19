import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  IsoDateTime,
  ProviderInstanceId,
  summarizeThreadChecklist,
  THREAD_CHECKLIST_RPC_METHODS,
  ThreadId,
  type ThreadChecklist,
  type ThreadChecklistEvent,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { McpSchema, McpServer } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { runMigrations as runUpstreamMigrations } from "../../persistence/Migrations.ts";
import { runMigrations as runJonesMigrations } from "../persistence/JonesMigrations.ts";
import {
  decodeChecklistSetPayload,
  renderChecklistIndexText,
  renderChecklistText,
  resolveChecklistItemRefs,
  validateChecklistAddInput,
  validateChecklistClearInput,
} from "./cli.ts";
import * as ThreadChecklistTools from "./mcpTools.ts";
import * as ThreadChecklistService from "./ThreadChecklistService.ts";
import { threadChecklistRpcHandlers } from "./ws.ts";

const seedThread = (threadId: ThreadId, options?: { readonly deletedAt?: string | null }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-12-14T18:00:00.000Z";
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, deleted_at, payload_json
      ) VALUES (
        ${threadId}, 'project-1', 'Test thread', 'codex', 'full-access', 'default',
        ${now}, ${now}, ${options?.deletedAt ?? null}, '{}'
      )
    `;
  });

const makeSqliteHarness = () => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrated = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* runUpstreamMigrations();
      yield* runJonesMigrations();
    }),
  ).pipe(Layer.provideMerge(sqliteLayer));
  return ThreadChecklistService.layer.pipe(
    Layer.provideMerge(migrated),
    Layer.provideMerge(NodeCrypto.layer),
  );
};

describe("ThreadChecklistService", () => {
  it.effect(
    "returns null when a thread has no checklist and rejects missing threads on writes",
    () =>
      Effect.gen(function* () {
        const service = yield* ThreadChecklistService.ThreadChecklistService;
        const threadId = ThreadId.make("thread-1");
        yield* seedThread(threadId);

        assert.isNull(yield* service.get(threadId));

        const missing = yield* Effect.exit(
          service.addItem({
            threadId: ThreadId.make("thread-missing"),
            text: "Should fail",
          }),
        );
        assert.isTrue(Exit.isFailure(missing));
      }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect(
    "supports add, update, toggle, reorder, section updates, title changes, remove, and clear",
    () =>
      Effect.gen(function* () {
        const service = yield* ThreadChecklistService.ThreadChecklistService;
        const threadId = ThreadId.make("thread-ops");
        yield* seedThread(threadId);

        const created = yield* service.addItem({
          threadId,
          title: "Release checklist",
          text: "Run migrations",
          section: "Backend",
        });
        assert.strictEqual(created.title, "Release checklist");
        assert.strictEqual(created.revision, 1);
        assert.strictEqual(created.items.length, 1);
        assert.strictEqual(created.items[0]!.status, "open");
        assert.isNull(created.items[0]!.completedAt);

        const withSecond = yield* service.addItem({
          threadId,
          text: "Verify browser panel",
          section: "Frontend",
          status: "waiting",
          note: "Waiting for CI build",
        });
        assert.strictEqual(withSecond.revision, 2);
        assert.strictEqual(withSecond.items.length, 2);
        const firstId = withSecond.items[0]!.id;
        const secondId = withSecond.items[1]!.id;

        const checked = yield* service.updateItem({
          threadId,
          itemId: firstId,
          status: "done",
        });
        assert.strictEqual(checked.revision, 3);
        assert.strictEqual(checked.items[0]!.status, "done");
        assert.isNotNull(checked.items[0]!.completedAt);

        const unchecked = yield* service.updateItem({
          threadId,
          itemId: firstId,
          status: "blocked",
          note: "Needs schema review",
        });
        assert.strictEqual(unchecked.items[0]!.status, "blocked");
        assert.isNull(unchecked.items[0]!.completedAt);
        assert.strictEqual(unchecked.items[0]!.note, "Needs schema review");

        const reordered = yield* service.reorderItems({
          threadId,
          order: [
            { itemId: secondId, section: "Backend" },
            { itemId: firstId, section: "Backend" },
          ],
        });
        assert.deepStrictEqual(
          reordered.items.map((item) => item.id),
          [secondId, firstId],
        );
        assert.strictEqual(reordered.items[0]!.section, "Backend");
        assert.strictEqual(reordered.items[0]!.position, 0);
        assert.strictEqual(reordered.items[1]!.position, 1);

        const renamed = yield* service.setTitle({
          threadId,
          title: "Ship checklist",
        });
        assert.strictEqual(renamed.title, "Ship checklist");

        const removed = yield* service.removeItem({ threadId, itemId: secondId });
        assert.strictEqual(removed.items.length, 1);
        assert.strictEqual(removed.items[0]!.id, firstId);
        assert.strictEqual(removed.items[0]!.position, 0);

        const cleared = yield* service.clear(threadId);
        assert.isTrue(cleared.cleared);
        assert.isNull(yield* service.get(threadId));
      }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect("preserves user check state on upsert when preserveExistingState is enabled", () =>
    Effect.gen(function* () {
      const service = yield* ThreadChecklistService.ThreadChecklistService;
      const threadId = ThreadId.make("thread-preserve");
      yield* seedThread(threadId);

      const initial = yield* service.upsert({
        threadId,
        title: "Deploy steps",
        items: [
          { id: "step-1", text: "Build image", section: "Prep" },
          { text: "Smoke test staging", section: "Verify" },
        ],
      });
      const step2Id = initial.items[1]!.id;
      yield* service.updateItems({
        threadId,
        updates: [
          { itemId: "step-1", status: "done" },
          { itemId: step2Id, status: "waiting", note: "Staging deploy in flight" },
        ],
      });

      // Default preserveExistingState is true even when omitted.
      const refreshed = yield* service.upsert({
        threadId,
        items: [
          { id: "step-1", text: "Build production image", section: "Prep" },
          { text: "Smoke test staging" },
          { text: "Promote release", section: "Ship" },
        ],
      });

      assert.strictEqual(refreshed.items.length, 3);
      assert.strictEqual(refreshed.items[0]!.id, "step-1");
      assert.strictEqual(refreshed.items[0]!.text, "Build production image");
      assert.strictEqual(refreshed.items[0]!.status, "done");
      assert.isNotNull(refreshed.items[0]!.completedAt);

      assert.strictEqual(refreshed.items[1]!.id, step2Id);
      assert.strictEqual(refreshed.items[1]!.status, "waiting");
      assert.strictEqual(refreshed.items[1]!.note, "Staging deploy in flight");
      assert.strictEqual(refreshed.items[1]!.section, "Verify");

      assert.strictEqual(refreshed.items[2]!.status, "open");
      assert.strictEqual(refreshed.items[2]!.section, "Ship");

      // Two-pass ID reservation prevents text matching from colliding with a later explicit ID.
      const reorderedDraft = yield* service.upsert({
        threadId,
        items: [
          { text: "Build production image" },
          { id: "step-1", text: "Build production image + verify" },
        ],
      });
      assert.strictEqual(reorderedDraft.items.length, 2);
      assert.notStrictEqual(reorderedDraft.items[0]!.id, "step-1");
      assert.strictEqual(reorderedDraft.items[1]!.id, "step-1");
      assert.strictEqual(reorderedDraft.items[1]!.status, "done");
    }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect("treats a soft-deleted upstream thread as absent on read", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ThreadChecklistService.ThreadChecklistService;
      const threadId = ThreadId.make("thread-soft-delete");
      yield* seedThread(threadId);
      yield* service.addItem({ threadId, text: "Check me" });
      assert.isNotNull(yield* service.get(threadId));

      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET deleted_at = '2026-12-14T19:00:00.000Z'
        WHERE thread_id = ${threadId}
      `;
      assert.isNull(yield* service.get(threadId));
    }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect("publishes initial snapshot and live updates over subscribe", () =>
    Effect.gen(function* () {
      const service = yield* ThreadChecklistService.ThreadChecklistService;
      const threadId = ThreadId.make("thread-live");
      const otherThreadId = ThreadId.make("thread-other");
      yield* seedThread(threadId);
      yield* seedThread(otherThreadId);

      const collectedFiber = yield* service
        .subscribe(threadId)
        .pipe(Stream.take(5), Stream.runCollect, Effect.forkChild);

      // Let the subscriber attach and emit its initial null snapshot.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      // Mutations on another thread must not leak into this subscription.
      yield* service.addItem({ threadId: otherThreadId, text: "Other thread item" });

      const added = yield* service.addItem({ threadId, text: "Item A" });
      yield* service.updateItem({
        threadId,
        itemId: added.items[0]!.id,
        status: "done",
      });
      yield* service.clear(threadId);
      yield* service.addItem({ threadId, text: "Recreated after clear" });

      const events: ReadonlyArray<ThreadChecklistEvent> = yield* Fiber.join(collectedFiber);
      assert.strictEqual(events.length, 5);
      assert.isNull(events[0]!.checklist);
      assert.strictEqual(events[1]!.checklist?.revision, 1);
      assert.strictEqual(events[1]!.checklist?.items[0]!.status, "open");
      assert.strictEqual(events[2]!.checklist?.revision, 2);
      assert.strictEqual(events[2]!.checklist?.items[0]!.status, "done");
      assert.isNull(events[3]!.checklist);
      assert.strictEqual(events[4]!.checklist?.revision, 1);
      assert.strictEqual(events[4]!.checklist?.items[0]!.text, "Recreated after clear");
    }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect(
    "persists checklist state across service restarts against the same SQLite database",
    () =>
      Effect.gen(function* () {
        const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
        yield* Effect.gen(function* () {
          yield* runUpstreamMigrations();
          yield* runJonesMigrations();
          const threadId = ThreadId.make("thread-restart");
          yield* seedThread(threadId);

          const firstService = yield* ThreadChecklistService.ThreadChecklistService.pipe(
            Effect.provide(ThreadChecklistService.layer.pipe(Layer.provide(NodeCrypto.layer))),
          );
          const created = yield* firstService.addItem({
            threadId,
            title: "Restart test",
            text: "Survives restart",
            status: "done",
          });
          assert.strictEqual(created.revision, 1);

          const secondService = yield* ThreadChecklistService.ThreadChecklistService.pipe(
            Effect.provide(ThreadChecklistService.layer.pipe(Layer.provide(NodeCrypto.layer))),
          );
          const reloaded = yield* secondService.get(threadId);
          assert.isNotNull(reloaded);
          assert.strictEqual(reloaded?.title, "Restart test");
          assert.strictEqual(reloaded?.items.length, 1);
          assert.strictEqual(reloaded?.items[0]!.text, "Survives restart");
          assert.strictEqual(reloaded?.items[0]!.status, "done");
        }).pipe(Effect.provide(sqliteLayer));
      }),
  );

  it.effect("returns storage_unavailable from RPC handlers when service is absent", () =>
    Effect.gen(function* () {
      const handlers = yield* threadChecklistRpcHandlers();
      const threadId = ThreadId.make("thread-1");

      const getExit = yield* Effect.exit(handlers[THREAD_CHECKLIST_RPC_METHODS.get]({ threadId }));
      assert.isTrue(Exit.isFailure(getExit));

      const subExit = yield* Effect.exit(
        Stream.runCollect(handlers[THREAD_CHECKLIST_RPC_METHODS.subscribe]({ threadId })),
      );
      assert.isTrue(Exit.isFailure(subExit));
    }),
  );

  it.effect(
    "reads, sets, preserves user checkoffs, updates with checked shorthand, and clears via MCP tools",
    () => {
      const threadId = ThreadId.make("thread-mcp-1");
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const migrated = Layer.effectDiscard(
        Effect.gen(function* () {
          yield* runUpstreamMigrations();
          yield* runJonesMigrations();
          yield* seedThread(threadId);
        }),
      ).pipe(Layer.provideMerge(sqliteLayer));
      const threadManagement = Layer.succeed(ThreadManagementService, {
        getThreadShell: () =>
          Effect.succeed({
            id: threadId,
            runtimeMode: "full-access",
            interactionMode: "default",
            deletedAt: null,
            archivedAt: null,
            activeRunId: "run-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
            pendingBackgroundTasks: [],
          }),
      } as unknown as ThreadManagementService["Service"]);
      const mcpHarness = McpHttpServer.toolkitRegistration(
        ThreadChecklistTools.ThreadChecklistToolkit,
        ThreadChecklistTools.layer,
      ).pipe(
        Layer.provide(ThreadChecklistService.layer.pipe(Layer.provide(NodeCrypto.layer))),
        Layer.provide(migrated),
        Layer.provide(threadManagement),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      );
      const parseToolResult = (result: {
        readonly isError?: boolean | undefined;
        readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
      }) => {
        assert.isNotTrue(result.isError, JSON.stringify(result.content));
        const text = result.content.find((entry) => entry.type === "text")?.text;
        assert.isDefined(text);
        return JSON.parse(text!);
      };

      return Effect.gen(function* () {
        const invocation = {
          environmentId: EnvironmentId.make("env-1"),
          thread: {
            threadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerSessionId: "session-1",
          },
          client: undefined,
          requestNamespace: "test-mcp",
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };
        const server = yield* McpServer.McpServer;
        const client = McpSchema.McpServerClient.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: {},
          clientInfo: { name: "t3-code-test", version: "0.0.0" },
          initializePayload: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "t3-code-test", version: "0.0.0" },
          },
          getClient: Effect.die("unused"),
        });
        const call = (name: string, args: Record<string, unknown>) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext, invocation),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        const initial = parseToolResult(yield* call("t3_thread_checklist_read", {}));
        assert.isNull(initial.checklist);
        assert.strictEqual(initial.summary.total, 0);

        const created = parseToolResult(
          yield* call("t3_thread_checklist_update", {
            action: "set",
            title: "Migration rollout",
            items: [
              { id: "db", text: "Apply SQLite migration", section: "Server" },
              { id: "ui", text: "Check side panel", section: "Web" },
            ],
          }),
        );
        assert.strictEqual(created.summary.total, 2);
        assert.strictEqual(created.summary.done, 0);

        const toggled = parseToolResult(
          yield* call("t3_thread_checklist_update", {
            action: "update_items",
            updates: [
              { itemId: "db", checked: true },
              { itemId: "ui", status: "waiting", note: "Awaiting screenshot" },
            ],
          }),
        );
        assert.strictEqual(toggled.summary.done, 1);
        assert.strictEqual(toggled.summary.waiting, 1);

        const updated = parseToolResult(
          yield* call("t3_thread_checklist_update", {
            action: "set",
            items: [
              { id: "db", text: "Apply SQLite migration v196", section: "Server" },
              { id: "ui", text: "Check side panel", section: "Web" },
              { id: "merge", text: "Merge PR", section: "Ship" },
            ],
          }),
        );
        assert.strictEqual(updated.summary.total, 3);
        assert.strictEqual(updated.summary.done, 1);
        assert.strictEqual(updated.summary.waiting, 1);
        assert.strictEqual(updated.checklist.items[0].status, "done");
        assert.strictEqual(updated.checklist.items[1].note, "Awaiting screenshot");

        const cleared = parseToolResult(
          yield* call("t3_thread_checklist_update", {
            action: "clear",
          }),
        );
        assert.isTrue(cleared.cleared);
        assert.isNull(cleared.checklist);

        // Missing item error includes the offending ID and available IDs.
        yield* call("t3_thread_checklist_update", {
          action: "set",
          items: [{ id: "keep-me", text: "Existing item", checked: true }],
        });
        const missingItem = yield* call("t3_thread_checklist_update", {
          action: "update_items",
          updates: [{ itemId: "nope-1", checked: false }],
        });
        assert.isTrue(missingItem.isError);
        const missingText = missingItem.content.find((entry) => entry.type === "text")?.text ?? "";
        assert.include(missingText, "nope-1");
        assert.include(missingText, "keep-me");

        // Conflicting status + checked is rejected.
        const conflict = yield* call("t3_thread_checklist_update", {
          action: "update_items",
          updates: [{ itemId: "keep-me", status: "waiting", checked: true }],
        });
        assert.isTrue(conflict.isError);
        assert.include(
          conflict.content.find((entry) => entry.type === "text")?.text ?? "",
          "not both",
        );

        // Explicit unknown threadId on read fails with thread_not_found.
        const missingThreadRead = yield* call("t3_thread_checklist_read", {
          threadId: ThreadId.make("thread-does-not-exist"),
        });
        assert.isTrue(missingThreadRead.isError);
        assert.include(
          missingThreadRead.content.find((entry) => entry.type === "text")?.text ?? "",
          "thread_not_found",
        );

        // Unknown excess properties on tool input are rejected with InvalidParams.
        const excessExit = yield* Effect.exit(
          call("t3_thread_checklist_update", {
            action: "set",
            items: [{ itemId: "bad-key", text: "Should reject unknown field" }],
          }),
        );
        assert.isTrue(Exit.isFailure(excessExit));
      }).pipe(Effect.provide(mcpHarness));
    },
  );

  it.effect(
    "enforces writesThreads access checks and outside-client rules on checklist MCP tools",
    () => {
      const restrictedCallerId = ThreadId.make("thread-caller-restricted");
      const fullAccessTargetId = ThreadId.make("thread-target-full");
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const migrated = Layer.effectDiscard(
        Effect.gen(function* () {
          yield* runUpstreamMigrations();
          yield* runJonesMigrations();
          yield* seedThread(restrictedCallerId);
          yield* seedThread(fullAccessTargetId);
        }),
      ).pipe(Layer.provideMerge(sqliteLayer));
      const threadManagement = Layer.succeed(ThreadManagementService, {
        getThreadShell: (id: ThreadId) =>
          Effect.succeed({
            id,
            runtimeMode: id === restrictedCallerId ? "approval-required" : "full-access",
            interactionMode: id === restrictedCallerId ? "plan" : "default",
            deletedAt: null,
            archivedAt: null,
            activeRunId: "run-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
            pendingBackgroundTasks: [],
          }),
      } as unknown as ThreadManagementService["Service"]);
      const mcpHarness = McpHttpServer.toolkitRegistration(
        ThreadChecklistTools.ThreadChecklistToolkit,
        ThreadChecklistTools.layer,
      ).pipe(
        Layer.provide(ThreadChecklistService.layer.pipe(Layer.provide(NodeCrypto.layer))),
        Layer.provide(migrated),
        Layer.provide(threadManagement),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      );
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "t3-cli-test", version: "0.0.0" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t3-cli-test", version: "0.0.0" },
        },
        getClient: Effect.die("unused"),
      });

      return Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const callWith = (
          invocation: typeof McpInvocationContext.Service,
          name: string,
          args: Record<string, unknown>,
        ) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext, invocation),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        // Restricted thread caller cannot write a broader-mode target thread's checklist.
        const restrictedInvocation = {
          environmentId: EnvironmentId.make("env-1"),
          thread: {
            threadId: restrictedCallerId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerSessionId: "session-restricted",
          },
          client: undefined,
          requestNamespace: "test-mcp",
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };
        const deniedCrossThread = yield* callWith(
          restrictedInvocation,
          "t3_thread_checklist_update",
          {
            threadId: fullAccessTargetId,
            action: "add_items",
            items: [{ text: "Unauthorized write" }],
          },
        );
        assert.isTrue(deniedCrossThread.isError);

        // Outside full-access client (CLI) can read and write when threadId is provided.
        const cliFullAccess = {
          environmentId: EnvironmentId.make("env-1"),
          thread: undefined,
          client: {
            sessionId: "session-cli-full",
            label: "t3 checklist cli",
            access: "full-access" as const,
          },
          requestNamespace: "cli-test",
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };
        const cliMissingThread = yield* callWith(cliFullAccess, "t3_thread_checklist_update", {
          action: "add_items",
          items: [{ text: "Missing thread" }],
        });
        assert.isTrue(cliMissingThread.isError);
        assert.include(
          cliMissingThread.content.find((entry) => entry.type === "text")?.text ?? "",
          "invalid_request",
        );

        const cliAdded = yield* callWith(cliFullAccess, "t3_thread_checklist_update", {
          threadId: fullAccessTargetId,
          action: "add_items",
          items: [{ id: "cli-1", text: "From CLI" }],
        });
        assert.isNotTrue(cliAdded.isError, JSON.stringify(cliAdded.content));

        const cliRead = yield* callWith(cliFullAccess, "t3_thread_checklist_read", {
          threadId: fullAccessTargetId,
        });
        assert.isNotTrue(cliRead.isError, JSON.stringify(cliRead.content));

        // Outside read-only client is refused on update with capability_denied.
        const cliReadOnly = {
          environmentId: EnvironmentId.make("env-1"),
          thread: undefined,
          client: {
            sessionId: "session-cli-ro",
            label: "t3 checklist ro",
            access: "read-only" as const,
          },
          requestNamespace: "cli-ro",
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };
        const deniedReadOnly = yield* callWith(cliReadOnly, "t3_thread_checklist_update", {
          threadId: fullAccessTargetId,
          action: "clear",
        });
        assert.isTrue(deniedReadOnly.isError);
        assert.include(
          deniedReadOnly.content.find((entry) => entry.type === "text")?.text ?? "",
          "capability_denied",
        );
      }).pipe(Effect.provide(mcpHarness));
    },
  );
});

describe("ThreadChecklist CLI helpers", () => {
  const now = IsoDateTime.make("2026-12-15T10:00:00.000Z");
  const sampleChecklist: ThreadChecklist = {
    threadId: ThreadId.make("thread-cli-1"),
    checklistId: "default",
    title: "Migration rollout",
    revision: 3,
    createdAt: now,
    updatedAt: now,
    items: [
      {
        id: "db",
        text: "Apply SQLite migration",
        status: "done",
        section: "Server",
        note: null,
        position: 0,
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      },
      {
        id: "ui",
        text: "Check side panel",
        status: "waiting",
        section: "Web",
        note: "Awaiting screenshot",
        position: 1,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
      {
        id: "rpc",
        text: "Wire RPC handlers",
        status: "open",
        section: "Server",
        note: null,
        position: 2,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
    ],
  };

  it("renders human-readable output grouped by section and empty state cleanly", () => {
    const emptyText = renderChecklistText({
      threadId: ThreadId.make("thread-empty"),
      checklist: null,
      summary: summarizeThreadChecklist(null),
    });
    assert.strictEqual(emptyText, "No checklist on thread thread-empty.");

    const rendered = renderChecklistText({
      threadId: sampleChecklist.threadId,
      checklist: sampleChecklist,
      summary: summarizeThreadChecklist(sampleChecklist),
    });
    assert.include(rendered, "Migration rollout   1/3 done · 1 waiting");
    assert.include(rendered, "Server");
    assert.include(rendered, "1. [x] Apply SQLite migration (db)");
    assert.include(rendered, "2. [ ] Wire RPC handlers (rpc)");
    assert.include(rendered, "Web");
    assert.include(rendered, "3. [~] Check side panel (ui)   waiting: Awaiting screenshot");
  });

  it("labels the shown checklist and lists the thread's checklists when there are several", () => {
    const result = {
      threadId: sampleChecklist.threadId,
      checklist: sampleChecklist,
      summary: summarizeThreadChecklist(sampleChecklist),
      checklists: [
        {
          checklistId: "default",
          title: "Migration rollout",
          primary: true,
          revision: 3,
          summary: summarizeThreadChecklist(sampleChecklist),
        },
        {
          checklistId: "qa",
          title: "QA pass",
          primary: false,
          revision: 1,
          summary: { total: 2, done: 2, open: 0, waiting: 0, blocked: 0 },
        },
      ],
    };
    const rendered = renderChecklistText(result);
    assert.include(rendered, "Migration rollout [default]   1/3 done · 1 waiting");
    assert.include(rendered, "Other checklists: QA pass [qa]");
    assert.strictEqual(
      renderChecklistIndexText(result),
      "* default   Migration rollout   1/3 done · 1 waiting\n  qa   QA pass   2/2 done",
    );
    assert.strictEqual(
      renderChecklistIndexText({ ...result, checklists: [] }),
      "No checklists on thread thread-cli-1.",
    );
  });

  it.effect("resolves item references by exact ID or 1-based display number", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveChecklistItemRefs(sampleChecklist, ["ui", "2", "db"]);
      assert.deepStrictEqual(resolved, ["ui", "rpc", "db"]);

      const unknownExit = yield* Effect.exit(
        resolveChecklistItemRefs(sampleChecklist, ["missing"]),
      );
      assert.isTrue(Exit.isFailure(unknownExit));
    }),
  );

  it.effect("decodes set JSON payloads and validates add/clear usage constraints", () =>
    Effect.gen(function* () {
      const fromArray = yield* decodeChecklistSetPayload(
        JSON.stringify([{ id: "a", text: "One", checked: true }]),
      );
      assert.isUndefined(fromArray.title);
      assert.strictEqual(fromArray.items.length, 1);

      const fromObject = yield* decodeChecklistSetPayload(
        JSON.stringify({ title: "Ship", items: [{ text: "Two" }] }),
      );
      assert.strictEqual(fromObject.title, "Ship");
      assert.strictEqual(fromObject.items.length, 1);

      const badPayload = yield* Effect.exit(
        decodeChecklistSetPayload(JSON.stringify([{ itemId: "wrong-key", text: "Nope" }])),
      );
      assert.isTrue(Exit.isFailure(badPayload));

      const multiIdExit = yield* Effect.exit(
        validateChecklistAddInput({ texts: ["One", "Two"], id: Option.some("dup") }),
      );
      assert.isTrue(Exit.isFailure(multiIdExit));

      const clearNoYes = yield* Effect.exit(validateChecklistClearInput({ yes: false }));
      assert.isTrue(Exit.isFailure(clearNoYes));
      yield* validateChecklistClearInput({ yes: true });
    }),
  );
});
