import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  ProviderInstanceId,
  THREAD_CHECKLIST_MAX_CHECKLISTS,
  ThreadId,
  type ThreadChecklist,
  type ThreadChecklistEvent,
} from "@t3tools/contracts";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { McpSchema, McpServer } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import {
  migrationManifest,
  runMigrations as runUpstreamMigrations,
} from "../../persistence/Migrations.ts";
import { runJonesMigrations } from "../persistence/JonesMigrationGuard.ts";
import {
  jonesMigrationEntries,
  runMigrations as runAllJonesMigrations,
} from "../persistence/JonesMigrations.ts";
import * as ThreadChecklistTools from "./mcpTools.ts";
import * as ThreadChecklistService from "./ThreadChecklistService.ts";

const seedThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-12-19T08:00:00.000Z";
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, deleted_at, payload_json
      ) VALUES (
        ${threadId}, 'project-1', 'Test thread', 'codex', 'full-access', 'default',
        ${now}, ${now}, NULL, '{}'
      )
    `;
  });

const makeSqliteHarness = () => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrated = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* runUpstreamMigrations();
      yield* runAllJonesMigrations();
    }),
  ).pipe(Layer.provideMerge(sqliteLayer));
  return ThreadChecklistService.layer.pipe(
    Layer.provideMerge(migrated),
    Layer.provideMerge(NodeCrypto.layer),
  );
};

const ids = (checklist: ThreadChecklist | null) => checklist?.items.map((item) => item.id) ?? [];

describe("ThreadChecklistService completion ordering", () => {
  it.effect(
    "moves a checked item to the bottom of its section and restores it when unchecked",
    () =>
      Effect.gen(function* () {
        const service = yield* ThreadChecklistService.ThreadChecklistService;
        const threadId = ThreadId.make("thread-order");
        yield* seedThread(threadId);
        yield* service.upsert({
          threadId,
          items: [
            { id: "a", text: "Alpha", section: "Work" },
            { id: "b", text: "Bravo", section: "Work" },
            { id: "x", text: "X-ray", section: "Other" },
            { id: "c", text: "Charlie", section: "Work" },
            { id: "d", text: "Delta", section: "Work" },
          ],
        });

        const checkedB = yield* service.updateItem({ threadId, itemId: "b", status: "done" });
        assert.deepStrictEqual(ids(checkedB), ["a", "c", "x", "d", "b"]);
        const bravo = checkedB.items.find((item) => item.id === "b")!;
        assert.deepStrictEqual(bravo.restorePlacement, { afterItemId: "a", index: 1 });
        assert.deepStrictEqual(
          checkedB.items.map((item) => item.position),
          [0, 1, 2, 3, 4],
        );

        const checkedA = yield* service.updateItem({ threadId, itemId: "a", status: "done" });
        assert.deepStrictEqual(ids(checkedA), ["c", "d", "x", "b", "a"]);

        // The remembered placement survives a reload of persisted state.
        const reloaded = yield* service.get(threadId);
        assert.deepStrictEqual(reloaded?.items.find((item) => item.id === "a")?.restorePlacement, {
          afterItemId: null,
          index: 0,
        });

        // Reopening in any order rebuilds the original order.
        const reopenedB = yield* service.updateItem({ threadId, itemId: "b", status: "open" });
        assert.deepStrictEqual(ids(reopenedB), ["b", "c", "x", "d", "a"]);
        assert.isNull(reopenedB.items.find((item) => item.id === "b")!.restorePlacement);
        const reopenedA = yield* service.updateItem({ threadId, itemId: "a", status: "waiting" });
        assert.deepStrictEqual(ids(reopenedA), ["a", "b", "x", "c", "d"]);
      }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect("falls back to the remembered index when the neighbour is gone or moved", () =>
    Effect.gen(function* () {
      const service = yield* ThreadChecklistService.ThreadChecklistService;
      const threadId = ThreadId.make("thread-fallback");
      yield* seedThread(threadId);
      yield* service.upsert({
        threadId,
        items: [
          { id: "a", text: "Alpha" },
          { id: "b", text: "Bravo" },
          { id: "c", text: "Charlie" },
          { id: "d", text: "Delta" },
        ],
      });
      yield* service.updateItem({ threadId, itemId: "c", status: "done" });
      yield* service.removeItem({ threadId, itemId: "b" });
      const reopened = yield* service.updateItem({ threadId, itemId: "c", status: "open" });
      assert.deepStrictEqual(ids(reopened), ["a", "d", "c"]);

      // A done item that changes section forgets its old placement.
      const moved = yield* service.updateItems({
        threadId,
        updates: [
          { itemId: "a", status: "done" },
          { itemId: "a", section: "Later" },
        ],
      });
      const alpha = moved.items.find((item) => item.id === "a")!;
      assert.strictEqual(alpha.section, "Later");
      assert.strictEqual(alpha.status, "done");
      assert.isNull(alpha.restorePlacement);
    }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect("keeps done items below unfinished ones across set, add and reorder writes", () =>
    Effect.gen(function* () {
      const service = yield* ThreadChecklistService.ThreadChecklistService;
      const threadId = ThreadId.make("thread-settle");
      yield* seedThread(threadId);
      const set = yield* service.upsert({
        threadId,
        items: [
          { id: "a", text: "Alpha" },
          { id: "b", text: "Bravo", status: "done" },
          { id: "c", text: "Charlie" },
        ],
      });
      assert.deepStrictEqual(ids(set), ["a", "c", "b"]);
      assert.deepStrictEqual(set.items[2]!.restorePlacement, { afterItemId: "a", index: 1 });

      const added = yield* service.addItem({ threadId, text: "Delta", id: "d" });
      assert.deepStrictEqual(ids(added), ["a", "c", "d", "b"]);

      // A reorder that lists a done item first still keeps it at the bottom with its placement.
      const reordered = yield* service.reorderItems({
        threadId,
        order: [{ itemId: "b" }, { itemId: "d" }, { itemId: "a" }, { itemId: "c" }],
      });
      assert.deepStrictEqual(ids(reordered), ["d", "a", "c", "b"]);
      assert.deepStrictEqual(reordered.items[3]!.restorePlacement, {
        afterItemId: "a",
        index: 1,
      });

      const reopened = yield* service.updateItem({ threadId, itemId: "b", status: "open" });
      assert.deepStrictEqual(ids(reopened), ["d", "a", "b", "c"]);
    }).pipe(Effect.provide(makeSqliteHarness())),
  );
});

describe("ThreadChecklistService multiple checklists", () => {
  it.effect("keeps several named checklists per thread with the first as the default target", () =>
    Effect.gen(function* () {
      const service = yield* ThreadChecklistService.ThreadChecklistService;
      const threadId = ThreadId.make("thread-multi");
      yield* seedThread(threadId);

      // Writes without a checklistId create and then target the default checklist.
      const primary = yield* service.addItem({
        threadId,
        title: "Release",
        text: "Tag",
        id: "same",
      });
      assert.strictEqual(primary.checklistId, "default");

      const qa = yield* service.create({
        threadId,
        title: "QA pass",
        items: [{ id: "same", text: "Smoke test" }],
      });
      assert.match(qa.checklistId, /^chk_[0-9a-f]{16}$/);
      assert.strictEqual(qa.items[0]!.id, "same");

      const named = yield* service.create({ threadId, checklistId: "docs", title: "Docs" });
      assert.strictEqual(named.checklistId, "docs");
      const duplicate = yield* Effect.flip(
        service.create({ threadId, checklistId: "docs", title: "Again" }),
      );
      assert.strictEqual(duplicate.code, "duplicate_checklist_id");

      // Item writes target the named checklist only.
      yield* service.updateItem({
        threadId,
        checklistId: qa.checklistId,
        itemId: "same",
        status: "done",
      });
      const all = yield* service.list(threadId);
      assert.deepStrictEqual(
        all.map((checklist) => [checklist.checklistId, checklist.title]),
        [
          ["default", "Release"],
          [qa.checklistId, "QA pass"],
          ["docs", "Docs"],
        ],
      );
      assert.strictEqual(all[0]!.items[0]!.status, "open");
      assert.strictEqual(all[1]!.items[0]!.status, "done");
      assert.strictEqual((yield* service.get(threadId))?.checklistId, "default");
      assert.strictEqual((yield* service.get(threadId, "docs"))?.title, "Docs");
      assert.isNull(yield* service.get(threadId, "missing"));

      // Item writes to a missing checklist fail; set/add/title create it.
      const missing = yield* Effect.flip(
        service.updateItem({ threadId, checklistId: "missing", itemId: "same", status: "done" }),
      );
      assert.strictEqual(missing.code, "checklist_not_found");
      const createdBySet = yield* service.upsert({
        threadId,
        checklistId: "ops",
        title: "Ops",
        items: [{ text: "Page on-call" }],
      });
      assert.strictEqual(createdBySet.checklistId, "ops");

      // Clearing without an ID removes only the primary checklist; the next one becomes primary.
      const cleared = yield* service.clear(threadId);
      assert.deepStrictEqual(cleared, { threadId, cleared: true, checklistId: "default" });
      assert.strictEqual((yield* service.get(threadId))?.checklistId, qa.checklistId);
      const clearedNamed = yield* service.clear(threadId, "docs");
      assert.isTrue(clearedNamed.cleared);
      assert.deepStrictEqual(
        (yield* service.list(threadId)).map((checklist) => checklist.checklistId),
        [qa.checklistId, "ops"],
      );
      assert.isFalse((yield* service.clear(threadId, "docs")).cleared);
    }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect("limits how many checklists one thread may hold", () =>
    Effect.gen(function* () {
      const service = yield* ThreadChecklistService.ThreadChecklistService;
      const threadId = ThreadId.make("thread-limit");
      yield* seedThread(threadId);
      for (let index = 0; index < THREAD_CHECKLIST_MAX_CHECKLISTS; index += 1) {
        yield* service.create({ threadId, title: `List ${index}` });
      }
      const overCreate = yield* Effect.flip(service.create({ threadId, title: "One more" }));
      assert.strictEqual(overCreate.code, "max_checklists_exceeded");
      const overImplicit = yield* Effect.flip(
        service.addItem({ threadId, checklistId: "another", text: "Nope" }),
      );
      assert.strictEqual(overImplicit.code, "max_checklists_exceeded");
    }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect("streams every checklist with the primary one in the legacy field", () =>
    Effect.gen(function* () {
      const service = yield* ThreadChecklistService.ThreadChecklistService;
      const threadId = ThreadId.make("thread-multi-live");
      yield* seedThread(threadId);
      const fiber = yield* service
        .subscribe(threadId)
        .pipe(Stream.take(3), Stream.runCollect, Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* service.addItem({ threadId, text: "Primary item" });
      yield* service.create({ threadId, checklistId: "qa", title: "QA" });
      const events: ReadonlyArray<ThreadChecklistEvent> = yield* Fiber.join(fiber);
      assert.deepStrictEqual(events[0]!.checklists, []);
      assert.isNull(events[0]!.checklist);
      assert.strictEqual(events[2]!.checklist?.checklistId, "default");
      assert.deepStrictEqual(
        events[2]!.checklists?.map((checklist) => checklist.checklistId),
        ["default", "qa"],
      );
    }).pipe(Effect.provide(makeSqliteHarness())),
  );
});

describe("Jones migration 199 ThreadChecklistsMulti", () => {
  it.effect("moves single checklists to the default checklist and settles done items", () => {
    const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* runUpstreamMigrations({ toMigrationInclusive: migrationManifest.at(-1)![0] });
      yield* runJonesMigrations(jonesMigrationEntries.filter(([id]) => id <= 198));
      const threadId = ThreadId.make("thread-legacy");
      yield* seedThread(threadId);
      yield* sql`
        INSERT INTO jones_thread_checklists (thread_id, title, revision, created_at, updated_at)
        VALUES (${threadId}, 'Legacy', 4, '2026-12-14T00:00:00.000Z', '2026-12-15T00:00:00.000Z')
      `;
      const legacyItems = [
        ["a", "open", "Work", 0],
        ["b", "done", "Work", 1],
        ["x", "open", "Other", 2],
        ["c", "open", "Work", 3],
      ] as const;
      for (const [itemId, status, section, position] of legacyItems) {
        yield* sql`
          INSERT INTO jones_thread_checklist_items (
            thread_id, item_id, text, status, section, note, position, created_at, updated_at, completed_at
          ) VALUES (
            ${threadId}, ${itemId}, ${`Item ${itemId}`}, ${status}, ${section}, NULL, ${position},
            '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z',
            ${status === "done" ? "2026-12-14T01:00:00.000Z" : null}
          )
        `;
      }

      yield* runJonesMigrations(jonesMigrationEntries);

      assert.deepStrictEqual(
        yield* sql`SELECT thread_id, checklist_id, title, position, revision FROM jones_thread_checklists`,
        [
          {
            thread_id: threadId,
            checklist_id: "default",
            title: "Legacy",
            position: 0,
            revision: 4,
          },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT item_id, position, restore_after_item_id, restore_index
          FROM jones_thread_checklist_items ORDER BY position
        `,
        [
          { item_id: "a", position: 0, restore_after_item_id: null, restore_index: null },
          { item_id: "c", position: 1, restore_after_item_id: null, restore_index: null },
          { item_id: "x", position: 2, restore_after_item_id: null, restore_index: null },
          { item_id: "b", position: 3, restore_after_item_id: "a", restore_index: 1 },
        ],
      );
      assert.deepStrictEqual(
        (yield* sql<{ readonly table: string }>`
          SELECT "table" FROM pragma_foreign_key_list('jones_thread_checklist_items')
        `).map((row) => row.table),
        ["jones_thread_checklists", "jones_thread_checklists"],
      );
      assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);

      // Reopening the migrated done item restores its legacy place.
      yield* Effect.gen(function* () {
        const service = yield* ThreadChecklistService.ThreadChecklistService;
        const reopened = yield* service.updateItem({ threadId, itemId: "b", status: "open" });
        assert.deepStrictEqual(ids(reopened), ["a", "b", "x", "c"]);
        assert.strictEqual(reopened.checklistId, "default");
      }).pipe(Effect.provide(ThreadChecklistService.layer.pipe(Layer.provide(NodeCrypto.layer))));
    }).pipe(Effect.provide(sqliteLayer));
  });
});

describe("ThreadChecklist MCP tools with multiple checklists", () => {
  it.effect("creates, targets, indexes and deletes checklists and marks chat cards", () => {
    const threadId = ThreadId.make("thread-mcp-multi");
    const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
    const migrated = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* runUpstreamMigrations();
        yield* runAllJonesMigrations();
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
    const textOf = (result: {
      readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
    }) => result.content.find((entry) => entry.type === "text")?.text ?? "";

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const ok = (result: {
        readonly isError?: boolean | undefined;
        readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
      }) => {
        assert.isNotTrue(result.isError, textOf(result));
        return JSON.parse(textOf(result));
      };

      // Legacy callers that omit checklistId keep working against the primary checklist.
      const legacy = ok(
        yield* call("t3_thread_checklist_update", {
          action: "set",
          title: "Release",
          items: [{ id: "tag", text: "Tag release" }],
        }),
      );
      assert.strictEqual(legacy.checklist.checklistId, "default");
      assert.isUndefined(legacy.threadChecklistCard);

      const created = ok(
        yield* call("t3_thread_checklist_update", {
          action: "create_checklist",
          checklistId: "qa",
          title: "QA pass",
          items: [{ id: "tag", text: "Smoke test", checked: true }],
          showInChat: true,
        }),
      );
      assert.strictEqual(created.checklist.checklistId, "qa");
      assert.deepStrictEqual(created.threadChecklistCard, { threadId, checklistId: "qa" });
      assert.deepStrictEqual(
        created.checklists.map((entry: { checklistId: string; primary: boolean }) => [
          entry.checklistId,
          entry.primary,
        ]),
        [
          ["default", true],
          ["qa", false],
        ],
      );

      // The chat card marker survives the compaction clients read tool results through.
      const raw = yield* call("t3_thread_checklist_read", { checklistId: "qa", showInChat: true });
      assert.deepStrictEqual(
        compactDynamicToolOutput(raw, "mcp__t3-code__t3_thread_checklist_read")
          ?.threadChecklistCard,
        { threadId, checklistId: "qa" },
      );
      assert.isUndefined(
        compactDynamicToolOutput(raw, "mcp__t3-code__t3_thread_read")?.threadChecklistCard,
      );

      const updated = ok(
        yield* call("t3_thread_checklist_update", {
          action: "update_items",
          checklistId: "qa",
          updates: [{ itemId: "tag", checked: false }],
        }),
      );
      assert.strictEqual(updated.checklist.items[0].status, "open");
      const primary = ok(yield* call("t3_thread_checklist_read", {}));
      assert.strictEqual(primary.checklist.checklistId, "default");
      assert.strictEqual(primary.checklist.items[0].text, "Tag release");

      const missing = yield* call("t3_thread_checklist_read", { checklistId: "nope" });
      assert.isTrue(missing.isError);
      const missingMessage = JSON.parse(textOf(missing)).message as string;
      assert.include(missingMessage, "Checklist 'nope' was not found");
      assert.include(missingMessage, 'qa ("QA pass")');

      const duplicate = yield* call("t3_thread_checklist_update", {
        action: "create_checklist",
        checklistId: "qa",
        title: "Again",
      });
      assert.isTrue(duplicate.isError);
      assert.include(textOf(duplicate), "already has a checklist 'qa'");

      const deleted = ok(
        yield* call("t3_thread_checklist_update", { action: "clear", checklistId: "qa" }),
      );
      assert.isTrue(deleted.cleared);
      assert.strictEqual(deleted.clearedChecklistId, "qa");
      assert.deepStrictEqual(
        deleted.checklists.map((entry: { checklistId: string }) => entry.checklistId),
        ["default"],
      );
      const deleteAgain = yield* call("t3_thread_checklist_update", {
        action: "clear",
        checklistId: "qa",
      });
      assert.isTrue(deleteAgain.isError);
    }).pipe(Effect.provide(mcpHarness));
  });
});
