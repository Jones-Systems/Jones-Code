import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { McpSchema, McpServer } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { runMigrations as runUpstreamMigrations } from "../../persistence/Migrations.ts";
import { runMigrations as runJonesMigrations } from "../persistence/JonesMigrations.ts";
import * as ThreadChecklistService from "./ThreadChecklistService.ts";
import * as ThreadChecklistTools from "./mcpTools.ts";

const makeMcpHarness = (threadId: ThreadId) => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrated = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* runUpstreamMigrations();
      yield* runJonesMigrations();
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-12-14T18:00:00.000Z";
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json
        ) VALUES (
          ${threadId}, 'project-1', 'MCP thread', 'codex', 'full-access', 'default',
          ${now}, ${now}, NULL, '{}'
        )
      `;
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

  return McpHttpServer.toolkitRegistration(
    ThreadChecklistTools.ThreadChecklistToolkit,
    ThreadChecklistTools.layer,
  ).pipe(
    Layer.provide(ThreadChecklistService.layer.pipe(Layer.provide(NodeCrypto.layer))),
    Layer.provide(migrated),
    Layer.provide(threadManagement),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  );
};

const parseToolResult = (result: {
  readonly isError?: boolean | undefined;
  readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}) => {
  assert.isNotTrue(result.isError, JSON.stringify(result.content));
  const text = result.content.find((entry) => entry.type === "text")?.text;
  assert.isDefined(text);
  return JSON.parse(text!);
};

describe("ThreadChecklist MCP tools", () => {
  it.effect(
    "reads, sets, preserves user checkoffs, updates with checked shorthand, and clears",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-mcp-1");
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
      }).pipe(Effect.provide(makeMcpHarness(ThreadId.make("thread-mcp-1")))),
  );
});
