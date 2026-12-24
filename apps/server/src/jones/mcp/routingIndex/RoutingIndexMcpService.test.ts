import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mobileDispatcherRequestPrefix } from "@t3tools/contracts/jones/dispatcher";
import { newPersonalWorkstream } from "@t3tools/contracts/jones/workstreamsPersonal";
import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import * as SqlClient from "effect/sql/SqlClient";
import * as Projection from "../../../orchestration-v2/ProjectionStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as Invocation from "../../../mcp/McpInvocationContext.ts";
import * as Access from "../../../mcp/McpToolAccess.ts";
import * as ProviderRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplay from "../../../../testkit/ProviderReplayHarness.ts";
import * as Workstreams from "../../workstreams/personal/service.ts";
import * as RoutingIndex from "./RoutingIndexMcpService.ts";
import { RoutingIndexHandlersLive } from "./handlers.ts";
import { rankThreads, type RoutingCandidate } from "./ranking.ts";
import { ownerMessageBatch } from "./reads.ts";
import { RoutingIndexToolkit } from "./tools.ts";

const stamp = "2026-12-19T10:00:00.000Z";
const now = DateTime.makeUnsafe(stamp);
const target = ThreadId.make("target");
const project = ProjectId.make("project-1");
const otherProject = ProjectId.make("project-2");
const model = ProviderInstanceId.make("codex");
const definition = (id: string, description?: string) =>
  newPersonalWorkstream({
    id,
    name: id,
    orderKey: "n",
    now: stamp,
    origin: "fixture",
    ...(description === undefined ? {} : { description }),
  });

it.effect("seeks owner excerpts by index and hydrates only matched winners", () => {
  const hydrated: ReadonlyArray<ThreadId>[] = [];
  const replay = ProviderReplay.layerWithRegistryAndServices(
    { name: "routing-index" },
    ProviderRegistry.layerFromAdapters([]),
    {
      useProductionThreadManagement: true,
      runEffectWorker: false,
      runContinuationWorker: false,
      wrapProjectionStore: (store) => ({
        ...store,
        getShellSnapshot: (options) => {
          if (options?.location === "active" && options.threadIds) hydrated.push(options.threadIds);
          return store.getShellSnapshot(options);
        },
      }),
    },
  );
  const workstreams = Workstreams.layer.pipe(
    Layer.provide(ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "routing-index-" })),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
      }),
    ),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  const layer = RoutingIndex.layer.pipe(
    Layer.provideMerge(workstreams),
    Layer.provideMerge(replay),
  );
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* Projection.ProjectionStoreV2;
    for (const [id, projectId, settledOverride] of [
      [target, project, null],
      [ThreadId.make("other"), otherProject, null],
      [ThreadId.make("settled"), project, "settled"],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:${id}:created`),
        type: "thread.created",
        threadId: id,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id,
          projectId,
          title: id,
          providerInstanceId: model,
          modelSelection: { instanceId: model, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "work/dispatch",
          worktreePath: null,
          activeProviderThreadId: null,
          forkedFrom: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          deletedAt: null,
          settledOverride,
          settledAt: null,
          lastVisitedAt: null,
        },
      });
    }
    const workstreams = yield* Workstreams.PersonalWorkstreams;
    yield* workstreams.put(definition("routing", "Team operations"));
    yield* workstreams.put(definition("empty"));
    yield* sql`INSERT INTO jones_personal_workstream_assignments (thread_id, workstream_id, revision, updated_at)
      VALUES (${target}, 'routing', 1, ${stamp}), ('settled', 'routing', 1, ${stamp})`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('rolled-back', ${target}, 1, 'codex', 'rolled_back', ${stamp}, '{}')`;

    const encodeMessage = Schema.encodeEffect(
      Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
    );
    const decodeMessage = Schema.decodeUnknownEffect(OrchestrationV2ConversationMessageJson);
    for (const [id, threadId, text, extra] of [
      [
        "00-owner",
        target,
        `${mobileDispatcherRequestPrefix}request\nRouting instructions\n\nRelevant   deployment routing work`,
        {},
      ],
      [
        "90-rollback",
        target,
        "This rolled back message must stay hidden",
        { runId: "rolled-back" },
      ],
      [
        "91-scheduled",
        target,
        "This scheduled message must stay hidden",
        { scheduledTaskId: "schedule" },
      ],
      [
        "92-provider",
        target,
        "This provider message must stay hidden",
        { creationSource: "provider" },
      ],
      ["93-short", target, "OK", {}],
      ["94-other", ThreadId.make("other"), "Hi", {}],
      ...Array.from({ length: 17 }, (_, i) => [`95-${i}`, target, "/compact", {}] as const),
    ] as const) {
      const message = yield* decodeMessage({
        id,
        threadId,
        text,
        nodeId: null,
        runId: null,
        attachments: [],
        streaming: false,
        role: "user",
        createdBy: "user",
        creationSource: "web",
        createdAt: stamp,
        updatedAt: stamp,
        ...extra,
      });
      const payload = yield* encodeMessage(message);
      yield* sql`INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (${id}, ${threadId}, ${message.runId}, 'user', 0, ${stamp}, ${stamp}, ${payload})`;
    }

    const plan = ownerMessageBatch(sql, [
      { id: target, createdAt: "\uffff", messageId: "" },
    ]).compile();
    const steps = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${plan[0]}`, plan[1]);
    expect(steps.map(({ detail }) => detail).join("\n")).toMatch(
      /SEARCH m USING INDEX \S+ \(thread_id=\? AND/,
    );
    expect(steps.map(({ detail }) => detail).join("\n")).not.toContain("TEMP B-TREE");

    const index = yield* RoutingIndex.RoutingIndexMcpService;
    const result = yield* index.read({ query: "deployment", limit: 1 });
    expect(result).toMatchObject({
      totalUnsettled: 2,
      returnedCount: 1,
      truncated: false,
      threads: [
        {
          threadId: target,
          workstreamId: "routing",
          branch: "work/dispatch",
          lastNonTrivialOwnerExcerpt: "Relevant deployment routing work",
          matchReason: "owner_excerpt",
        },
      ],
      workstreams: [
        { id: "empty", unsettledCount: 0, recentTitles: [], description: null },
        {
          id: "routing",
          unsettledCount: 1,
          recentTitles: ["target"],
          description: "Team operations",
        },
      ],
    });
    expect(hydrated).toEqual([[target]]);
    const other = yield* index.read({ projectId: otherProject });
    expect(other.threads).toMatchObject([{ threadId: "other", lastNonTrivialOwnerExcerpt: "Hi" }]);
    const filtered = yield* index.read({
      workstreamId: "routing",
      updatedSince: "2026-12-20T10:00:00Z",
    });
    expect(filtered.totalUnsettled).toBe(0);
    expect(hydrated).toHaveLength(2);
  }).pipe(Effect.provide(layer));
});

it.effect("requires orchestration capability before exposing owner text", () =>
  Effect.gen(function* () {
    let calls = 0;
    const service = Layer.succeed(RoutingIndex.RoutingIndexMcpService, {
      read: ({ limit }) =>
        Effect.sync(() => {
          calls++;
          expect(limit).toBe(1);
          return {
            threads: [],
            workstreams: [],
            returnedCount: 0,
            totalUnsettled: 0,
            truncated: false,
          };
        }),
    });
    const toolkit = yield* RoutingIndexToolkit.pipe(
      Effect.provide(
        Access.HandlersLayer.layer(RoutingIndexHandlersLive).pipe(Layer.provide(service)),
      ),
    );
    const invoke = (capabilities: ReadonlySet<Invocation.McpCapability>) =>
      toolkit.handle("t3_routing_index", { limit: 1 }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(service),
        Effect.provideService(Invocation.McpInvocationContext, {
          environmentId: EnvironmentId.make("local"),
          requestNamespace: "test",
          thread: undefined,
          client: undefined,
          capabilities,
          issuedAt: 1,
        }),
      );
    const denied = yield* invoke(new Set());
    expect(denied.at(-1)?.result).toMatchObject({
      _tag: "McpCapabilityUnavailableError",
      capability: "orchestration",
    });
    expect(calls).toBe(0);
    const allowed = yield* invoke(new Set(["orchestration"]));
    expect(allowed.at(-1)?.result).toMatchObject({ returnedCount: 0 });
    expect(calls).toBe(1);
    const { annotations } = RoutingIndexToolkit.tools.t3_routing_index;
    expect(Context.getOrUndefined(annotations, Tool.Readonly)).toBe(true);
    expect(Context.getOrUndefined(annotations, Tool.Destructive)).toBe(false);
  }),
);

const thread = (id: string, fields: Partial<RoutingCandidate> = {}): RoutingCandidate => ({
  threadId: ThreadId.make(id),
  projectId: ProjectId.make("project-1"),
  projectTitle: null,
  title: id,
  branch: null,
  updatedAt: "2026-12-18T12:00:00.000Z",
  workstreamName: null,
  workstreamId: null,
  workstreamDescription: null,
  lastNonTrivialOwnerExcerpt: null,
  ...fields,
});

it("scores NFKC matches across fields and keeps reasons bounded", () => {
  const rows = [
    thread("recent", { updatedAt: "2026-12-19T12:00:00.000Z" }),
    thread("excerpt", { lastNonTrivialOwnerExcerpt: "The routing index is ready" }),
    thread("desc", { workstreamDescription: "Engine for the index routing work" }),
    thread("prefix", { title: "Improve routing index now" }),
    thread("workstream", { workstreamName: "Routing Index" }),
    thread("project", { projectTitle: "routing index" }),
    thread("branch", { branch: "ROUTING INDEX" }),
    thread("exact", { title: "Ｒｏｕｔｉｎｇ Index" }),
  ];
  const compact = (includeAll: boolean) =>
    rankThreads(rows, { query: " routing  Index ", includeAll }).page.map(
      ({ candidate, matchReason }) => [candidate.threadId, matchReason],
    );
  expect(compact(true)).toEqual([
    ["exact", "exact_title"],
    ["branch", "branch"],
    ["project", "project"],
    ["workstream", "workstream"],
    ["prefix", "title"],
    ["desc", "description"],
    ["excerpt", "owner_excerpt"],
    ["recent", "recent"],
  ]);
  expect(compact(false)).toHaveLength(7);
});

it("sorts by recency and then ascending id with or without a query", () => {
  const rows = [
    thread("z", { title: "Title" }),
    thread("a", { title: "Title" }),
    thread("b", { title: "Title", updatedAt: "2026-12-19T12:00:00.000Z" }),
  ];
  for (const query of ["Title", " "]) {
    const result = rankThreads(rows, { query, limit: 2 });
    expect(result.truncated).toBe(true);
    expect(result.page.map(({ candidate }) => candidate.threadId)).toEqual(["b", "a"]);
  }
});
