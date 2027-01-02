/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import { ServerConfig, deriveServerPaths } from "../../../config.ts";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { resolveServerParallelismProfile } from "../../serverParallelism/config.ts";
import { OrchestratorProjectionError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../../../persistence/Migrations.ts";
import * as Metadata from "./OrganizationMetadataMcpService.ts";

const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const configLayer = Layer.effect(
  ServerConfig,
  deriveServerPaths("/synthetic/effective-home", undefined).pipe(
    Effect.map((derivedPaths) =>
      ServerConfig.of({
        serverParallelism: resolveServerParallelismProfile(undefined),
        logLevel: "Error",
        traceMinLevel: "Info",
        traceTimingEnabled: true,
        traceBatchWindowMs: 200,
        traceMaxBytes: 10 * 1024 * 1024,
        traceMaxFiles: 10,
        otlpTracesUrl: undefined,
        otlpMetricsUrl: undefined,
        otlpLogsUrl: undefined,
        otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
        otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
        otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
        otelEnvironment: OtelEnvironment.none,
        cwd: "/synthetic/workspace",
        baseDir: "/synthetic/effective-home",
        ...derivedPaths,
        mode: "web",
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
        port: 0,
        host: undefined,
        desktopBootstrapToken: undefined,
        desktopTelemetryFd: undefined,
        desktopTelemetryControlFd: undefined,
        resourceMonitorPath: undefined,
        staticDir: undefined,
        devUrl: undefined,
        devAllowedOrigins: [],
        noBrowser: false,
        startupPresentation: "browser",
      }),
    ),
    Effect.provide(NodePath.layer),
  ),
);

const environmentId = EnvironmentId.make("environment-1");
const caller = { environmentId, threadId: ThreadId.make("caller") };
const timestamp = DateTime.makeUnsafe("2026-08-01T00:00:00.000Z");
const thread = (id: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  ({
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    snoozedUntil: null,
    settledOverride: null,
    settledAt: null,
    archivedAt: null,
    deletedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    latestUserMessageAt: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const harness = (
  options: {
    active?: OrchestrationV2ThreadShell[];
    archived?: OrchestrationV2ThreadShell[];
    fail?: "read" | "decode" | "missing";
    address?: NetAddress.SocketAddress;
  } = {},
) => {
  const reads: Array<ReadonlyArray<ThreadId> | undefined> = [];
  const active = options.active ?? [];
  const archived = options.archived ?? [];
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_events (sequence INTEGER, application_event_version INTEGER, aggregate_kind TEXT)`;
      yield* sql`INSERT INTO orchestration_events VALUES (7, 2, 'thread'), (8, 1, 'thread'), (9, 2, 'project')`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, archived_at TEXT, updated_at TEXT, deleted_at TEXT, payload_json TEXT)`;
      const rows = [...active, ...archived].map(
        ({ id, archivedAt, updatedAt, deletedAt, pinnedAt }) => ({
          thread_id: id,
          archived_at: archivedAt === null ? null : DateTime.formatIso(archivedAt),
          updated_at: DateTime.formatIso(updatedAt),
          deleted_at: deletedAt === null ? null : DateTime.formatIso(deletedAt),
          payload_json: encodeJsonText({
            pinnedAt: pinnedAt == null ? null : DateTime.formatIso(pinnedAt),
          }),
        }),
      );
      if (Arr.isArrayNonEmpty(rows))
        yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert(rows)}`;
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  const dependencies = Layer.mergeAll(
    database,
    configLayer,
    Layer.mock(HttpServer.HttpServer)({
      address: options.address ?? NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      readShellSnapshot: (input) => {
        reads.push(input?.threadIds);
        const failure = Effect.fail(
          new OrchestratorProjectionError({
            threadId: caller.threadId,
            cause: "synthetic read failure",
          }),
        );
        if (options.fail === "read") return failure;
        const selected = ({ id }: OrchestrationV2ThreadShell) =>
          options.fail !== "missing" && input?.threadIds?.includes(id);
        return Effect.succeed(
          options.fail === "decode"
            ? failure
            : Effect.succeed({
                schemaVersion: 1 as const,
                snapshotSequence: 7,
                threads: active.filter(selected),
                archivedThreads: archived.filter(selected),
              }),
        );
      },
    }),
  );
  return { reads, layer: Metadata.layer.pipe(Layer.provideMerge(dependencies)) };
};

it.effect(
  "combines active and archived members only at one watermark, excluding deleted before pagination",
  () => {
    const h = harness({
      active: [thread("b"), thread("deleted", { deletedAt: timestamp })],
      archived: [thread("a", { archivedAt: timestamp })],
    });
    return Effect.gen(function* () {
      const service = yield* Metadata.OrganizationMetadataMcpService;
      const first = yield* service.listThreadMetadata(environmentId, { limit: 1 });
      expect(first).toMatchObject({
        environmentId,
        snapshotSequence: 7,
        nextOffset: 1,
        threads: [{ threadId: "a" }],
      });
      const second = yield* service.listThreadMetadata(environmentId, {
        limit: 1,
        offset: 1,
        expectedSnapshotSequence: 7,
      });
      expect(second).toMatchObject({ nextOffset: null, threads: [{ threadId: "b" }] });
      expect((yield* service.listThreadMetadata(environmentId, { offset: 20 })).threads).toEqual(
        [],
      );
      expect(h.reads).toEqual([["a"], ["b"]]);
    }).pipe(Effect.provide(h.layer));
  },
);

it.effect("reads one consistent page while unrelated work advances the sequence", () => {
  const h = harness({
    active: [thread("b")],
    archived: [thread("a", { archivedAt: timestamp })],
  });
  return Effect.gen(function* () {
    const service = yield* Metadata.OrganizationMetadataMcpService;
    const first = yield* service.listThreadMetadata(environmentId, { limit: 100 });
    expect(first.snapshotSequence).toBe(7);
    expect(first.threads.map(({ threadId }) => threadId)).toEqual(["a", "b"]);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_events VALUES (56, 2, 'thread')`;
    const second = yield* service.listThreadMetadata(environmentId, { limit: 100 });
    expect(second.snapshotSequence).toBe(56);
    expect(h.reads).toEqual([
      ["a", "b"],
      ["a", "b"],
    ]);
  }).pipe(Effect.provide(h.layer));
});

it.effect("selects named threads and every pinned thread from the same read", () => {
  const h = harness({
    active: [
      thread("target", { activeOrderKey: "a0" }),
      thread("pin-keyed", { pinnedAt: timestamp, pinOrderKey: "a1" }),
      thread("pin-keyless", { pinnedAt: timestamp }),
      thread("other"),
      thread("pin-deleted", { pinnedAt: timestamp, deletedAt: timestamp }),
    ],
    archived: [thread("archived-target", { archivedAt: timestamp })],
  });
  const ids = (page: { threads: ReadonlyArray<{ threadId: string }> }) =>
    page.threads.map(({ threadId }) => threadId);
  return Effect.gen(function* () {
    const service = yield* Metadata.OrganizationMetadataMcpService;
    const named = yield* service.listThreadMetadata(environmentId, {
      threadIds: [ThreadId.make("target"), ThreadId.make("archived-target"), ThreadId.make("gone")],
    });
    expect(ids(named)).toEqual(["archived-target", "target"]);
    expect(named.nextOffset).toBeNull();
    const pinned = yield* service.listThreadMetadata(environmentId, { pinned: true });
    expect(ids(pinned)).toEqual(["pin-keyed", "pin-keyless"]);
    const union = yield* service.listThreadMetadata(environmentId, {
      threadIds: [
        ThreadId.make("target"),
        ThreadId.make("pin-keyed"),
        ThreadId.make("pin-deleted"),
      ],
      pinned: true,
    });
    expect(ids(union)).toEqual(["pin-keyed", "pin-keyless", "target"]);
    expect(union.threads.find(({ threadId }) => threadId === "target")).toMatchObject({
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: "a0",
    });
    expect(union.threads.find(({ threadId }) => threadId === "pin-keyed")).toMatchObject({
      pinOrderKey: "a1",
    });
    const unselected = yield* service.listThreadMetadata(environmentId, { pinned: false });
    expect(ids(unselected)).toEqual([
      "archived-target",
      "other",
      "pin-keyed",
      "pin-keyless",
      "target",
    ]);
    expect(h.reads).toEqual([ids(named), ids(pinned), ids(union), ids(unselected)]);
  }).pipe(Effect.provide(h.layer));
});

it.effect("keeps archived pins in the union and skips hydration for an empty selection", () => {
  const h = harness({
    active: [thread("other"), thread("target")],
    archived: [thread("archived-pin", { archivedAt: timestamp, pinnedAt: timestamp })],
  });
  return Effect.gen(function* () {
    const service = yield* Metadata.OrganizationMetadataMcpService;
    expect(yield* service.listThreadMetadata(environmentId, { threadIds: [] })).toMatchObject({
      snapshotSequence: 7,
      threads: [],
      nextOffset: null,
    });
    const pinned = yield* service.listThreadMetadata(environmentId, {
      threadIds: [],
      pinned: true,
    });
    expect(pinned.threads.map((row) => row.threadId)).toEqual(["archived-pin"]);
    const union = yield* service.listThreadMetadata(environmentId, {
      threadIds: [ThreadId.make("archived-pin"), ThreadId.make("target"), ThreadId.make("target")],
      pinned: true,
    });
    expect(union.threads.map((row) => row.threadId)).toEqual(["archived-pin", "target"]);
    expect(h.reads).toEqual([["archived-pin"], ["archived-pin", "target"]]);
  }).pipe(Effect.provide(h.layer));
});

it.effect("defaults an empty event stream to zero and sanitizes SQL errors", () => {
  const h = harness();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const service = yield* Metadata.OrganizationMetadataMcpService;
    yield* sql`DELETE FROM orchestration_events WHERE aggregate_kind = 'thread' AND application_event_version = 2`;
    expect(yield* service.listThreadMetadata(environmentId, {})).toMatchObject({
      snapshotSequence: 0,
      threads: [],
      nextOffset: null,
    });
    yield* sql`DROP TABLE orchestration_v2_projection_threads`;
    const error = yield* service.listThreadMetadata(environmentId, {}).pipe(Effect.flip);
    expect(error.reason).toBe("local-operation-failed");
    expect(encodeJsonText(error)).not.toContain("orchestration_v2_projection_threads");
    expect(h.reads).toEqual([]);
  }).pipe(Effect.provide(h.layer));
});

it.effect("rejects a stale pagination watermark with both sequences", () => {
  const h = harness({ active: [thread("target")] });
  return Effect.gen(function* () {
    const service = yield* Metadata.OrganizationMetadataMcpService;
    expect(
      yield* service
        .listThreadMetadata(environmentId, { expectedSnapshotSequence: 6 })
        .pipe(Effect.flip),
    ).toMatchObject({
      reason: "snapshot-sequence-changed",
      expectedSnapshotSequence: 6,
      snapshotSequence: 7,
    });
    expect(h.reads).toEqual([]);
  }).pipe(Effect.provide(h.layer));
});

it.effect(
  "caps titles and preserves null activity without reading body or request payload fields",
  () => {
    const sensitive = thread("private", {
      title: "x".repeat(600),
      pendingRuntimeRequest: {
        kind: "permission",
      } as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
    });
    Object.defineProperties(sensitive, {
      latestVisibleMessage: {
        get: () => {
          throw new Error("body projected");
        },
      },
      lastError: {
        get: () => {
          throw new Error("error projected");
        },
      },
    });
    Object.defineProperty(sensitive.pendingRuntimeRequest, "payload", {
      get: () => {
        throw new Error("request payload projected");
      },
    });
    const h = harness({ active: [sensitive] });
    return Effect.gen(function* () {
      const service = yield* Metadata.OrganizationMetadataMcpService;
      const result = (yield* service.listThreadMetadata(environmentId, {})).threads[0]!;
      expect(result.title.length).toBe(512);
      expect(result).toMatchObject({
        latestUserMessageAt: null,
        latestRunRequestedAt: null,
        latestRunStartedAt: null,
        latestRunCompletedAt: null,
        hasPendingApprovals: true,
        hasPendingUserInput: false,
      });
      expect(Object.keys(result)).not.toContain("latestVisibleMessage");
      expect(Object.keys(result)).not.toContain("lastError");
      expect(Object.keys(result)).not.toContain("pendingRuntimeRequest");
    }).pipe(Effect.provide(h.layer));
  },
);

it.effect("derives user-input and approval flags from the current request kind", () => {
  const h = harness({
    active: [
      thread("approval", {
        pendingRuntimeRequest: {
          kind: "command",
        } as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
      }),
      thread("input", {
        pendingRuntimeRequest: {
          kind: "user_input",
        } as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
      }),
      thread("none"),
    ],
  });
  return Effect.gen(function* () {
    const service = yield* Metadata.OrganizationMetadataMcpService;
    expect(
      (yield* service.listThreadMetadata(environmentId, {})).threads.map(
        ({ hasPendingApprovals, hasPendingUserInput }) => [
          hasPendingApprovals,
          hasPendingUserInput,
        ],
      ),
    ).toEqual([
      [true, false],
      [false, true],
      [false, false],
    ]);
  }).pipe(Effect.provide(h.layer));
});

it.effect(
  "hydrates only the requested page in locale order across active and archived threads",
  () => {
    const ids = [
      "Zebra",
      "apple",
      "Éclair",
      "Álpha",
      "alpha",
      "zebra",
      ...Array.from({ length: 250 }, (_, i) => `thread-${String(i).padStart(3, "0")}`),
    ].map((id) => ThreadId.make(id));
    const h = harness({
      active: ids.filter((_, i) => i % 2 === 0).map((id) => thread(id)),
      archived: ids
        .filter((_, i) => i % 2 === 1)
        .map((id) => thread(id, { archivedAt: timestamp })),
    });
    return Effect.gen(function* () {
      const service = yield* Metadata.OrganizationMetadataMcpService;
      const ordered = ids.toSorted((a, b) => a.localeCompare(b));
      const page = yield* service.listThreadMetadata(environmentId, {});
      expect(page.threads).toHaveLength(50);
      expect(page.nextOffset).toBe(50);
      expect(page.threads.map(({ threadId }) => threadId)).toEqual(ordered.slice(0, 50));
      const last = yield* service.listThreadMetadata(environmentId, { offset: 250 });
      expect(last.nextOffset).toBeNull();
      expect(last.threads.map(({ threadId }) => threadId)).toEqual(ordered.slice(250));
      expect(h.reads).toEqual([ordered.slice(0, 50), ordered.slice(250)]);
    }).pipe(Effect.provide(h.layer));
  },
);

it.effect.each([
  { host: "127.0.0.1", expectedHost: "127.0.0.1" },
  { host: "127.42.0.1", expectedHost: "127.42.0.1" },
  { host: "::1", expectedHost: "[::1]" },
  { host: "0.0.0.0", expectedHost: "127.0.0.1" },
  { host: "::", expectedHost: "[::1]" },
])("uses the actual bound address and port for $host", ({ host, expectedHost }) => {
  const h = harness({ address: NetAddress.inetAddressFromIpStringUnsafe(host, 45678) });
  return Effect.gen(function* () {
    const service = yield* Metadata.OrganizationMetadataMcpService;
    expect(yield* service.getInvocationContext(caller)).toMatchObject({
      ...caller,
      effectiveBaseDir: "/synthetic/effective-home",
      loopbackOrigin: `http://${expectedHost}:45678`,
      serverGeneration: null,
    });
  }).pipe(Effect.provide(h.layer));
});

it.effect.each(
  [
    NetAddress.inetAddressFromIpStringUnsafe("192.0.2.1", 43123),
    NetAddress.inetAddressFromIpStringUnsafe("2001:db8::1", 43123),
    NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 0),
    NetAddress.inetAddressFromStringUnsafe("[::1%2]:43123"),
    NetAddress.unixPathAddress("/synthetic/server.sock"),
  ].map((address) => ({ address, name: String(address) })),
)("reports null when the bound loopback origin is unproved: $name", ({ address }) => {
  const h = harness({ address });
  return Effect.gen(function* () {
    const service = yield* Metadata.OrganizationMetadataMcpService;
    expect((yield* service.getInvocationContext(caller)).loopbackOrigin).toBeNull();
  }).pipe(Effect.provide(h.layer));
});

it.effect.each(["read", "decode", "missing"] as const)(
  "fails closed without projecting the cause for %s shells",
  (fail) => {
    const h = harness({ active: [thread("target")], fail });
    return Effect.gen(function* () {
      const service = yield* Metadata.OrganizationMetadataMcpService;
      const error = yield* service.listThreadMetadata(environmentId, {}).pipe(Effect.flip);
      expect(error.reason).toBe("local-operation-failed");
      expect(encodeJsonText(error)).not.toContain("synthetic read failure");
    }).pipe(Effect.provide(h.layer));
  },
);

it.effect("reads real WAL metadata at one committed watermark while the writer is held", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-metadata-reader-" });
    const filename = path.join(directory, "state.sqlite");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* runMigrations();
      yield* Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const providerInstanceId = ProviderInstanceId.make("codex");
        for (const [id, overrides] of [
          ["a-archived", { archivedAt: timestamp }],
          ["b-active", { pinnedAt: timestamp, pinOrderKey: "a1", activeOrderKey: "a2" }],
          ["c-deleted", { deletedAt: timestamp }],
        ] as const) {
          const threadId = ThreadId.make(id);
          yield* store.apply({
            id: EventId.make(`event:${id}:created`),
            type: "thread.created",
            threadId,
            occurredAt: timestamp,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project-1"),
              title: id,
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: timestamp,
              updatedAt: timestamp,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
              ...overrides,
            },
          });
        }
        const recordSequence = (sequence: number) => sql`
          INSERT INTO orchestration_events (
            sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            ${sequence}, ${`metadata-watermark:${sequence}`}, 'thread', 'b-active', ${sequence},
            'thread.updated', ${DateTime.formatIso(timestamp)}, 'server', '{}', '{}', 2
          )
        `;
        yield* recordSequence(7);
        // ThreadManagement delegates this read directly to the real SQL projection store.
        const dependencies = Layer.mergeAll(
          configLayer,
          Layer.mock(HttpServer.HttpServer)({
            address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            readShellSnapshot: (input) => {
              const mapError = Effect.mapError(
                (cause: ProjectionStore.ProjectionStoreV2Error) =>
                  new OrchestratorProjectionError({ threadId: caller.threadId, cause }),
              );
              return store.readShellSnapshot(input).pipe(mapError, Effect.map(mapError));
            },
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* Metadata.OrganizationMetadataMcpService;
          const before = yield* service.listThreadMetadata(environmentId, {});
          expect(before).toMatchObject({
            snapshotSequence: 7,
            nextOffset: null,
            threads: [
              { threadId: "a-archived", archivedAt: DateTime.formatIso(timestamp) },
              { threadId: "b-active", pinOrderKey: "a1", activeOrderKey: "a2" },
            ],
          });
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const writer = yield* Effect.forkChild(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`
                  UPDATE orchestration_v2_projection_threads
                  SET title = 'uncommitted', payload_json = json_set(payload_json, '$.title', 'uncommitted')
                  WHERE thread_id = 'b-active'
                `;
                yield* recordSequence(8);
                yield* Deferred.succeed(held, undefined);
                yield* Deferred.await(release);
              }),
            ),
            { startImmediately: true },
          );
          yield* Deferred.await(held);
          yield* Effect.gen(function* () {
            const duringRead = yield* Effect.forkChild(
              service.listThreadMetadata(environmentId, {}),
              { startImmediately: true },
            );
            // This reader fence completes after earlier reader work. A metadata
            // read queued on the held writer stays pending and fails this check.
            yield* sql`SELECT 1`.pipe(NodeSqliteClient.readOnly);
            yield* Effect.yieldNow;
            expect(duringRead.pollUnsafe()).toBeDefined();
            const during = yield* Fiber.join(duringRead);
            expect(during.snapshotSequence).toBe(before.snapshotSequence);
            expect(during.threads).toEqual(before.threads);
            expect(during.nextOffset).toEqual(before.nextOffset);
            const first = yield* service.listThreadMetadata(environmentId, { limit: 1 });
            const second = yield* service.listThreadMetadata(environmentId, {
              offset: first.nextOffset!,
              limit: 1,
              expectedSnapshotSequence: 7,
            });
            expect([...first.threads, ...second.threads]).toEqual(before.threads);
            expect(second.nextOffset).toBeNull();
            expect(
              (yield* service.listThreadMetadata(environmentId, { pinned: true })).threads,
            ).toEqual([before.threads[1]]);
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
          yield* Fiber.join(writer);
          const after = yield* service.listThreadMetadata(environmentId, {});
          expect(after.snapshotSequence).toBe(8);
          expect(after.threads[1]?.title).toBe("uncommitted");
          expect(
            yield* service
              .listThreadMetadata(environmentId, { expectedSnapshotSequence: 7 })
              .pipe(Effect.flip),
          ).toMatchObject({
            reason: "snapshot-sequence-changed",
            expectedSnapshotSequence: 7,
            snapshotSequence: 8,
          });
        }).pipe(Effect.provide(Metadata.layer.pipe(Layer.provide(dependencies))));
      }).pipe(Effect.provide(ProjectionStore.layer));
    }).pipe(
      Effect.provide(
        NodeSqliteClient.layer({ filename, readerWorker: true, readerFailureMode: "fail" }),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "breaks localeCompare ties deterministically by archive status, updatedAt, and binary ID",
  () => {
    const nfc = "caf\u00e9";
    const nfd = "cafe\u0301";
    const earlier = timestamp;
    const later = DateTime.makeUnsafe("2026-08-02T00:00:00.000Z");
    const h = harness({
      active: [thread(nfd, { updatedAt: later })],
      archived: [thread(nfc, { archivedAt: earlier, updatedAt: earlier })],
    });
    return Effect.gen(function* () {
      expect(nfc.localeCompare(nfd)).toBe(0);
      const service = yield* Metadata.OrganizationMetadataMcpService;
      // Active thread sorts before archived thread on localeCompare tie even when archived updatedAt is earlier.
      const first = yield* service.listThreadMetadata(environmentId, { limit: 1 });
      const second = yield* service.listThreadMetadata(environmentId, {
        offset: first.nextOffset!,
        limit: 1,
      });
      expect(first.threads.map((row) => row.threadId)).toEqual([nfd]);
      expect(second.threads.map((row) => row.threadId)).toEqual([nfc]);
      // With matching archive status, earlier updatedAt comes first.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${nfc}`;
      const byUpdatedAt = yield* service.listThreadMetadata(environmentId, {});
      expect(byUpdatedAt.threads.map((row) => row.threadId)).toEqual([nfc, nfd]);
      // Malformed payload_json fails closed when pinned membership must be evaluated.
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{not-json' WHERE thread_id = ${nfc}`;
      expect(
        yield* service.listThreadMetadata(environmentId, { pinned: true }).pipe(Effect.flip),
      ).toMatchObject({ reason: "local-operation-failed" });
    }).pipe(Effect.provide(h.layer));
  },
);
