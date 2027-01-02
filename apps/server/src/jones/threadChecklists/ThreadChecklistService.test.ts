import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  summarizeThreadChecklist,
  THREAD_CHECKLIST_MAX_CHECKLISTS,
  THREAD_CHECKLIST_MAX_ITEMS,
  type ThreadChecklist,
  type ThreadChecklistEvent,
  ThreadChecklistItem,
  ThreadChecklistToolResult,
} from "@t3tools/contracts/jones/threadChecklist";
import { THREAD_CHECKLIST_RPC_METHODS } from "@t3tools/contracts/jones/threadChecklistRpc";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import {
  migrationManifest,
  runMigrations as runUpstreamMigrations,
} from "../../persistence/Migrations.ts";
import { runJonesMigrations as runJonesMigrationEntries } from "../persistence/JonesMigrationGuard.ts";
import {
  jonesMigrationEntries,
  runMigrations as runJonesMigrations,
} from "../persistence/JonesMigrations.ts";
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

const { parentId: _parentId, ...legacyItemFields } = ThreadChecklistItem.fields;
const decodeLegacyItems = Schema.decodeEffect(Schema.Array(Schema.Struct(legacyItemFields)));
const { detailsOmittedItemIds: _detailsOmittedItemIds, ...olderToolResultFields } =
  ThreadChecklistToolResult.fields;
// What a t3 CLI from before slim update replies decodes a checklist tool result with.
const decodeOlderToolResult = Schema.decodeUnknownEffect(Schema.Struct(olderToolResultFields));
const decodeToolResult = Schema.decodeUnknownEffect(ThreadChecklistToolResult);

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
    "keeps parent links through flat RPC writes and rejects stale cascades atomically",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-nested");
        yield* seedThread(threadId);
        const service = yield* ThreadChecklistService.ThreadChecklistService;
        const rpc = yield* threadChecklistRpcHandlers();
        const methods = THREAD_CHECKLIST_RPC_METHODS;
        const list = yield* service.create({
          threadId,
          title: "Exhibit",
          items: [
            { id: "a", text: "Frame", section: "Gallery" },
            { id: "b", text: "Hang" },
            {
              id: "c",
              text: "Cut",
              parentId: "a",
              section: "Ignored",
              details: "Measure twice",
              note: "First",
            },
            { id: "d", text: "Fit", parentId: "a" },
          ],
        });
        assert.deepStrictEqual(ids(list), ["a", "c", "d", "b"]);
        assert.strictEqual(list.items[1]?.section, "Gallery");
        for (const [itemId, parentId, reason] of [
          ["a", "a", "self_parent"],
          ["c", "z", "missing_parent"],
          ["b", "d", "nested_parent"],
          ["a", "b", "nested_parent"],
        ] as const) {
          const error = yield* Effect.flip(service.updateItem({ threadId, itemId, parentId }));
          assert.strictEqual(error.reason, reason);
        }
        assert.deepStrictEqual(yield* service.get(threadId), list);
        const old = yield* rpc[methods.get]({ threadId });
        const decoded = yield* decodeLegacyItems(old.checklist!.items);
        assert.isFalse("parentId" in decoded[1]!);
        const flat = decoded.map(({ id, text }) => ({ id, text }));
        assert.deepStrictEqual(
          flat.map((item) => item.id),
          ["a", "c", "d", "b"],
        );
        yield* rpc[methods.upsert]({ threadId, items: flat });
        yield* rpc[methods.updateItem]({ threadId, itemId: "c", status: "done" });
        const reordered = yield* rpc[methods.reorderItems]({
          threadId,
          order: [{ itemId: "b" }, { itemId: "a", section: "Studio" }],
        });
        assert.deepStrictEqual(ids(reordered), ["b", "a", "d", "c"]);
        const restored = yield* service.updateItem({ threadId, itemId: "c", status: "open" });
        assert.deepStrictEqual(ids(restored), ["b", "a", "c", "d"]);
        assert.include(restored.items[2], {
          parentId: "a",
          section: "Studio",
          note: "First",
          details: "Measure twice",
        });
        yield* Effect.flip(rpc[methods.upsert]({ threadId, items: flat.slice(0, 1) }));
        for (const expectedSubtaskIds of [undefined, ["c"], ["c", "x"]]) {
          const error = yield* Effect.flip(
            rpc[methods.removeItem]({
              threadId,
              itemId: "a",
              ...(expectedSubtaskIds ? { expectedSubtaskIds } : {}),
            }),
          );
          assert.strictEqual(error.reason, "subtasks_changed");
        }
        assert.deepStrictEqual(yield* service.get(threadId), restored);
        const completed = yield* service.updateItems({
          threadId,
          updates: [
            { itemId: "c", status: "done" },
            { itemId: "d", status: "done" },
          ],
        });
        assert.strictEqual(completed.items.find((item) => item.id === "a")?.status, "open");
        const reset = yield* rpc[methods.upsert]({
          threadId,
          acceptsEnhancedChecklist: true,
          items: flat,
          preserveExistingState: false,
        });
        assert.strictEqual(reset.items.find((item) => item.id === "c")?.parentId, "a");
        const removed = yield* rpc[methods.removeItem]({
          threadId,
          itemId: "a",
          expectedSubtaskIds: ["c", "d"],
        });
        assert.deepStrictEqual(ids(removed), ["b"]);
      }).pipe(Effect.provide(makeSqliteHarness())),
  );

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

  it.effect("retains a checklist update while another thread fills the notification buffer", () =>
    Effect.gen(function* () {
      const service = yield* ThreadChecklistService.ThreadChecklistService;
      const threadId = ThreadId.make("thread-slow");
      const busyThreadId = ThreadId.make("thread-busy");
      yield* seedThread(threadId);
      yield* seedThread(busyThreadId);

      const pull = yield* Stream.toPull(service.subscribe(threadId));
      const [initial] = yield* pull;
      assert.isNull(initial?.checklist);

      yield* service.addItem({ threadId, text: "First update" });
      const latest = yield* service.addItem({ threadId, text: "Second update" });
      for (let index = 0; index < 256; index++) {
        yield* service.setTitle({ threadId: busyThreadId, title: `Update ${index}` });
      }

      const update = yield* pull.pipe(Effect.timeout("1 second"), Effect.forkChild);
      yield* TestClock.adjust("1 second");
      const [event] = yield* Fiber.join(update);
      assert.deepEqual(event?.checklists, [latest]);
    }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect("keeps a thread's viewers updated as others leave and return", () =>
    Effect.gen(function* () {
      const service = yield* ThreadChecklistService.ThreadChecklistService;
      const threadId = ThreadId.make("thread-viewers");
      yield* seedThread(threadId);
      const viewer = Effect.gen(function* () {
        const pull = yield* Stream.toPull(service.subscribe(threadId));
        const [initial] = yield* pull;
        return { initial, pull };
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const staying = yield* viewer;
          yield* Effect.scoped(viewer);
          const first = yield* service.addItem({ threadId, text: "First" });
          const [event] = yield* staying.pull;
          assert.deepEqual(event?.checklists, [first]);
        }),
      );
      // With nobody subscribed a write still commits, and the next viewer starts from it.
      const second = yield* service.addItem({ threadId, text: "Second" });
      const returned = yield* viewer;
      assert.deepEqual(returned.initial?.checklists, [second]);
      const third = yield* service.addItem({ threadId, text: "Third" });
      const [event] = yield* returned.pull;
      assert.deepEqual(event?.checklists, [third]);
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
            details: "Retained",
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
          assert.strictEqual(reloaded?.items[0]!.details, "Retained");
        }).pipe(Effect.provide(sqliteLayer));
      }),
  );

  it.effect(
    "negotiates owner requests on reads, subscriptions and write replies without losing details",
    () =>
      Effect.gen(function* () {
        const handlers = yield* threadChecklistRpcHandlers();
        const threadId = ThreadId.make("thread-enhanced");
        yield* seedThread(threadId);
        const enhanced = { threadId, acceptsEnhancedChecklist: true };
        const added = yield* handlers[THREAD_CHECKLIST_RPC_METHODS.addItem]({
          ...enhanced,
          id: "choice",
          text: "Choose plan",
          status: "needs_you",
          details: "- A\n- B",
        });
        assert.strictEqual(added.items[0]?.status, "needs_you");
        const legacy = yield* handlers[THREAD_CHECKLIST_RPC_METHODS.get]({ threadId });
        assert.strictEqual(legacy.checklist?.items[0]?.status, "open");
        assert.isUndefined(legacy.checklists?.[0]?.items[0]?.details);
        const oldPull = yield* Stream.toPull(
          handlers[THREAD_CHECKLIST_RPC_METHODS.subscribe]({ threadId }),
        );
        const newPull = yield* Stream.toPull(
          handlers[THREAD_CHECKLIST_RPC_METHODS.subscribe](enhanced),
        );
        assert.strictEqual((yield* oldPull)[0]?.checklists?.[0]?.items[0]?.status, "open");
        assert.strictEqual((yield* newPull)[0]?.checklist?.items[0]?.status, "needs_you");
        const edited = yield* handlers[THREAD_CHECKLIST_RPC_METHODS.updateItem]({
          threadId,
          itemId: "choice",
          text: "Pick plan",
        });
        assert.strictEqual(edited.items[0]?.status, "open");
        const read = yield* handlers[THREAD_CHECKLIST_RPC_METHODS.get](enhanced);
        assert.strictEqual(read.checklist?.items[0]?.status, "needs_you");
        assert.strictEqual(read.checklist?.items[0]?.details, "- A\n- B");
        const cleared = yield* handlers[THREAD_CHECKLIST_RPC_METHODS.updateItem]({
          ...enhanced,
          itemId: "choice",
          details: null,
        });
        assert.isNull(cleared.items[0]?.details);
      }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect("restores owner requests and completed details on legacy Remove and Undo", () =>
    Effect.gen(function* () {
      const handlers = yield* threadChecklistRpcHandlers();
      const threadId = ThreadId.make("thread-undo");
      yield* seedThread(threadId);
      const enhanced = { threadId, acceptsEnhancedChecklist: true };
      const items = [
        {
          id: "a",
          text: "Choose",
          status: "needs_you",
          section: "Plan",
          note: "Today",
          details: "A or B",
        },
        { id: "b", text: "Check", status: "done", details: "Log" },
        { id: "c", text: "Ship", status: "done", details: "Receipt" },
      ] as const;
      yield* handlers[THREAD_CHECKLIST_RPC_METHODS.create]({
        ...enhanced,
        checklistId: "primary",
        title: "Tasks",
        items,
      });
      const legacy = yield* handlers[THREAD_CHECKLIST_RPC_METHODS.get]({ threadId });
      for (const item of legacy.checklist!.items) {
        yield* handlers[THREAD_CHECKLIST_RPC_METHODS.removeItem]({ threadId, itemId: item.id });
      }
      for (const { id, text, status, section, note, position } of legacy.checklist!.items) {
        const reply = yield* handlers[THREAD_CHECKLIST_RPC_METHODS.addItem]({
          threadId,
          checklistId: "primary",
          id,
          text,
          status,
          section,
          note,
          position,
        });
        assert.isUndefined(reply.items.at(-1)?.details);
        assert.strictEqual(reply.items.at(-1)?.status, status);
      }
      const restored = yield* handlers[THREAD_CHECKLIST_RPC_METHODS.get](enhanced);
      assert.deepStrictEqual(
        restored.checklist!.items.map(({ id, status, details }) => ({ id, status, details })),
        items.map(({ id, status, details }) => ({ id, status, details })),
      );
    }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect(
    "preserves legacy Undo across a full batch removal and ignores non-legacy removals",
    () =>
      Effect.gen(function* () {
        const handlers = yield* threadChecklistRpcHandlers();
        const service = yield* ThreadChecklistService.ThreadChecklistService;
        const threadId = ThreadId.make("thread-undo-pressure");
        yield* seedThread(threadId);
        const add = handlers[THREAD_CHECKLIST_RPC_METHODS.addItem];
        const remove = handlers[THREAD_CHECKLIST_RPC_METHODS.removeItem];
        const draft = { id: "a", text: "Review" };
        const original = { ...draft, status: "needs_you", details: "Compare both plans" } as const;
        const primary = { threadId, checklistId: "primary" };
        const other = { threadId, checklistId: "other" };
        yield* service.addItem({ ...primary, ...original });
        yield* remove({ ...primary, itemId: draft.id });

        const items = Array.from({ length: THREAD_CHECKLIST_MAX_ITEMS }, (_, index) => ({
          ...original,
          id: String(index),
        }));
        yield* service.addItems({ ...other, items });
        // MCP removes through the batch service, enhanced clients through the single-item RPC.
        yield* service.removeItems({ ...other, itemIds: items.map((item) => item.id) });
        yield* service.addItem({ ...other, ...original });
        yield* remove({ ...other, itemId: draft.id, acceptsEnhancedChecklist: true });
        yield* add({ ...primary, ...draft });
        const restored = (yield* service.get(threadId, primary.checklistId))!.items[0]!;
        assert.strictEqual(restored.status, original.status);
        assert.strictEqual(restored.details, original.details);
        for (const id of ["0", draft.id]) {
          yield* add({ ...other, ...draft, id });
        }
        const replacements = (yield* service.get(threadId, other.checklistId))!.items;
        assert.deepStrictEqual(
          replacements.map((item) => item.details),
          [null, null],
        );
        assert.deepStrictEqual(
          replacements.map((item) => item.status),
          ["open", "open"],
        );
      }).pipe(Effect.provide(makeSqliteHarness())),
  );

  it.effect("limits legacy recovery to a recent matching removal on the same list", () =>
    Effect.gen(function* () {
      const handlers = yield* threadChecklistRpcHandlers();
      const service = yield* ThreadChecklistService.ThreadChecklistService;
      const threadId = ThreadId.make("thread-undo-scope");
      yield* seedThread(threadId);
      const add = handlers[THREAD_CHECKLIST_RPC_METHODS.addItem];
      const remove = handlers[THREAD_CHECKLIST_RPC_METHODS.removeItem];
      const draft = {
        threadId,
        id: "a",
        text: "Review",
        status: "open",
        note: "Today",
        section: "QA",
      } as const;
      const original = {
        ...draft,
        status: "needs_you",
        details: "Private",
        acceptsEnhancedChecklist: true,
      } as const;
      const target = { threadId, itemId: "a" };
      yield* add(original);
      yield* remove(target);
      yield* add({ ...draft, checklistId: "other" });
      assert.isNull((yield* service.get(threadId, "other"))!.items[0]!.details);
      yield* add(draft);
      assert.strictEqual((yield* service.get(threadId))!.items[0]!.details, "Private");
      yield* remove(target);
      for (const change of [
        { text: "Another" },
        { note: null },
        { section: "Other" },
        { status: "waiting" },
        { acceptsEnhancedChecklist: true },
      ] as const) {
        yield* add({ ...draft, ...change });
        assert.isNull((yield* service.get(threadId))!.items[0]!.details);
        yield* remove(target);
        yield* add(draft);
        assert.strictEqual((yield* service.get(threadId))!.items[0]!.status, "open");
        yield* remove(target);
        yield* add(original);
        yield* remove(target);
      }
      yield* TestClock.adjust("14 minutes");
      yield* add(draft);
      assert.strictEqual((yield* service.get(threadId))!.items[0]!.details, "Private");
      yield* remove(target);
      yield* TestClock.adjust("15 minutes");
      yield* add(draft);
      assert.isNull((yield* service.get(threadId))!.items[0]!.details);
    }).pipe(Effect.provide(makeSqliteHarness())),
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
        assert.isUndefined(created.detailsOmittedItemIds);
        assert.strictEqual(created.summary.done, 0);

        const toggled = parseToolResult(
          yield* call("t3_thread_checklist_update", {
            action: "update_items",
            updates: [
              { itemId: "db", checked: true },
              { itemId: "ui", status: "waiting", note: "Awaiting screenshot", details: "Proof" },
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
              {
                id: "merge",
                text: "Merge PR",
                section: "Ship",
                status: "needs_you",
                details: "Approve",
              },
            ],
          }),
        );
        assert.strictEqual(updated.summary.total, 3);
        assert.strictEqual(updated.summary.done, 1);
        assert.strictEqual(updated.summary.waiting, 1);
        assert.strictEqual(updated.checklist.items[0].status, "done");
        assert.strictEqual(updated.checklist.items[1].note, "Awaiting screenshot");
        assert.strictEqual(updated.summary.needsYou, 1);
        // Update replies name the items whose details they leave out; a read returns them.
        assert.isUndefined(updated.checklist.items[1].details);
        assert.isUndefined(updated.checklist.items[2].details);
        assert.deepStrictEqual(updated.detailsOmittedItemIds, ["ui", "merge"]);
        const detailed = parseToolResult(yield* call("t3_thread_checklist_read", {}));
        assert.strictEqual(detailed.checklist.items[1].details, "Proof");
        assert.strictEqual(detailed.checklist.items[2].details, "Approve");
        assert.isUndefined(detailed.detailsOmittedItemIds);
        const added = parseToolResult(
          yield* call("t3_thread_checklist_update", {
            action: "add_items",
            items: [{ id: "pick", text: "Decide", status: "needs_you", details: "Plan B" }],
          }),
        );
        assert.strictEqual(added.summary.needsYou, 2);
        const read = parseToolResult(yield* call("t3_thread_checklist_read", {}));
        assert.strictEqual(read.checklist.items[3].details, "Plan B");
        const clearedDetails = parseToolResult(
          yield* call("t3_thread_checklist_update", {
            action: "update_items",
            updates: [{ itemId: "pick", details: null }],
          }),
        );
        assert.isUndefined(clearedDetails.checklist.items[3].details);
        assert.deepStrictEqual(clearedDetails.detailsOmittedItemIds, ["ui", "merge"]);
        assert.isNull(
          parseToolResult(yield* call("t3_thread_checklist_read", {})).checklist.items[3].details,
        );

        // A status change on a detail-heavy list replies without echoing every item's details.
        const heavyItems = Array.from({ length: 24 }, (_, index) => ({
          id: `step-${index + 1}`,
          text: `Rollout step ${index + 1}: verify the migrated service and record the result`,
          section: index < 12 ? "Server" : "Clients",
          ...(index % 3 === 0 ? { note: "Waiting on CI for the current head" } : {}),
          ...(index % 4 === 0
            ? { details: `- ${"Check the logs, the migration ledger and the replay. ".repeat(45)}` }
            : {}),
        }));
        yield* call("t3_thread_checklist_update", { action: "set", items: heavyItems });
        const heavyReply = yield* call("t3_thread_checklist_update", {
          action: "update_items",
          updates: [{ itemId: "step-2", checked: true }],
        });
        const heavyRead = yield* call("t3_thread_checklist_read", {});
        const replyText = heavyReply.content.find((entry) => entry.type === "text")?.text ?? "";
        const readText = heavyRead.content.find((entry) => entry.type === "text")?.text ?? "";
        const heavy = JSON.parse(replyText);
        assert.strictEqual(heavy.checklist.items.length, 24);
        assert.strictEqual(heavy.summary.done, 1);
        assert.deepStrictEqual(
          heavy.detailsOmittedItemIds,
          heavyItems.filter((item) => item.details !== undefined).map((item) => item.id),
        );
        assert.isFalse(replyText.includes("migration ledger"));
        // Checking step-2 gave it a restore placement; only the read carries it and the details.
        assert.isFalse(replyText.includes("restorePlacement"));
        assert.isTrue(readText.includes("restorePlacement"));
        assert.isFalse("details" in heavy.checklist.items[0]);
        // The t3 CLI decodes structuredContent: an older CLI reads the slim reply, and this
        // schema still reads an older server's reply, which carries details.
        const olderCliView = yield* decodeOlderToolResult(heavyReply.structuredContent);
        assert.strictEqual(olderCliView.checklist?.items.length, 24);
        const olderServerReply = yield* decodeToolResult(heavyRead.structuredContent);
        assert.isUndefined(olderServerReply.detailsOmittedItemIds);
        assert.isTrue(olderServerReply.checklist?.items.some((item) => item.details != null));
        assert.isTrue(readText.includes("migration ledger"));
        // 22,031 bytes before; 6,844 after.
        assert.isBelow(
          Buffer.byteLength(replyText, "utf8"),
          Buffer.byteLength(readText, "utf8") * 0.35,
        );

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

  it("prints owner input and indents multiline details in CLI output", () => {
    const checklist = {
      ...sampleChecklist,
      items: [
        { ...sampleChecklist.items[0]!, status: "needs_you" as const, details: "- One\n- Two" },
      ],
    };
    const rendered = renderChecklistText({
      threadId: checklist.threadId,
      checklist,
      summary: summarizeThreadChecklist(checklist),
    });
    const nested = renderChecklistText({
      threadId: checklist.threadId,
      checklist: {
        ...checklist,
        items: [...checklist.items, { ...sampleChecklist.items[2]!, parentId: "db" }],
      },
      summary: summarizeThreadChecklist(checklist),
    });
    assert.include(nested, "2.   [ ] Wire RPC handlers (rpc) under db");
    assert.include(rendered, "1 needs you");
    assert.include(rendered, "[?] Apply SQLite migration (db)   needs you");
    assert.include(rendered, "Details: - One\n              - Two");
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
          summary: { total: 2, done: 2, open: 0, needsYou: 0, waiting: 0, blocked: 0 },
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

      const nested = yield* decodeChecklistSetPayload(
        JSON.stringify([
          { id: "group", text: "Prepare" },
          { id: "child", text: "Inspect", parentId: "group" },
        ]),
      );
      assert.strictEqual(nested.items[1]?.parentId, "group");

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
      yield* runJonesMigrationEntries(jonesMigrationEntries.filter(([id]) => id <= 198));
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

      yield* runJonesMigrationEntries(jonesMigrationEntries.filter(([id]) => id <= 216));
      const before = yield* sql`SELECT * FROM jones_thread_checklist_items ORDER BY position`;
      yield* runJonesMigrationEntries(jonesMigrationEntries.filter(([id]) => id < 222));
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM jones_thread_checklist_items ORDER BY position`,
        before.map((row) => ({ ...row, details: null })),
      );
      yield* sql`UPDATE jones_thread_checklist_items SET note = 'Note', details = 'Detailed steps' WHERE item_id = 'b'`;
      const populated = yield* sql`SELECT * FROM jones_thread_checklist_items ORDER BY position`;
      yield* runJonesMigrationEntries(jonesMigrationEntries);
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM jones_thread_checklist_items ORDER BY position`,
        populated.map((row) => ({ ...row, parent_item_id: null })),
      );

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
          items: [{ id: "tag", text: "Smoke test", checked: true, details: "Check devices" }],
          showInChat: true,
        }),
      );
      assert.strictEqual(created.checklist.checklistId, "qa");
      assert.isUndefined(created.checklist.items[0].details);
      assert.deepStrictEqual(created.detailsOmittedItemIds, ["tag"]);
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

      const update = (args: Record<string, unknown>) =>
        call("t3_thread_checklist_update", { checklistId: "qa", ...args }).pipe(Effect.map(ok));
      const nested = yield* update({
        action: "add_items",
        items: [
          { id: "child", text: "Inspect", parentId: "tag" },
          { id: "other", text: "Record" },
        ],
      });
      assert.strictEqual(nested.checklist.items[1].parentId, "tag");
      const moved = yield* update({
        action: "update_items",
        updates: [{ itemId: "child", parentId: "other" }],
      });
      assert.strictEqual(moved.checklist.items[2].parentId, "other");
      const detached = yield* update({
        action: "update_items",
        updates: [{ itemId: "child", parentId: null }],
      });
      assert.isNull(detached.checklist.items[2].parentId);
      const removed = yield* update({ action: "remove_items", itemIds: ["other"] });
      assert.deepStrictEqual(removed.removedItemIds, ["other"]);
      yield* update({ action: "update_items", updates: [{ itemId: "child", parentId: "tag" }] });
      const cascade = yield* update({ action: "remove_items", itemIds: ["tag"] });
      assert.deepStrictEqual(cascade.removedItemIds, ["tag", "child"]);
      assert.deepStrictEqual(cascade.checklist.items, []);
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
