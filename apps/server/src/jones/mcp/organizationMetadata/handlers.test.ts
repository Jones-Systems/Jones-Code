/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpSessionRegistry from "../../../mcp/McpSessionRegistry.ts";
import * as InProcessMcp from "../../../mcp/McpHttpServer.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodePath from "@effect/platform-node/NodePath";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as NetAddress from "effect/net/NetAddress";
import { ServerConfig, deriveServerPaths } from "../../../config.ts";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { resolveServerParallelismProfile } from "../../serverParallelism/config.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Invocation from "../../../mcp/McpInvocationContext.ts";
import { APP_IDENTITY } from "../../runtimeIdentity/AppIdentity.ts";
import * as Metadata from "./OrganizationMetadataMcpService.ts";
import { OrganizationMetadataHandlersLive } from "./handlers.ts";
import { OrganizationMetadataRegistrationLive } from "../../../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { OrganizationMetadataToolkit } from "./tools.ts";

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

const invocation: Invocation.McpInvocationScope = {
  environmentId: EnvironmentId.make("authenticated-environment"),
  requestNamespace: "private-session",
  thread: {
    threadId: ThreadId.make("authenticated-thread"),
    providerSessionId: "private-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};
const dependencies = Layer.mergeAll(
  configLayer,
  Layer.mock(HttpServer.HttpServer)({
    address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  }),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE VIEW orchestration_events AS
        SELECT 7 AS sequence, 2 AS application_event_version, 'thread' AS aggregate_kind`;
      yield* sql`CREATE VIEW orchestration_v2_projection_threads AS
        SELECT NULL AS thread_id, NULL AS archived_at, NULL AS updated_at, NULL AS deleted_at, NULL AS payload_json WHERE 0`;
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "synthetic-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "synthetic-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

it("accepts only empty invocation input with a reference-free object-root schema", () => {
  const tool = OrganizationMetadataToolkit.tools.get_invocation_context;
  expect(Tool.getJsonSchema(tool)).toMatchObject({ type: "object", maxProperties: 0 });
  const decode = Schema.decodeUnknownSync(tool.parametersSchema);
  expect(decode({})).toEqual({});
  for (const input of [
    null,
    [],
    "",
    1,
    { environmentId: "forged" },
    { threadId: "forged" },
    { authorizationHeader: "private" },
  ]) {
    expect(() => decode(input)).toThrow();
  }
  for (const tool of Object.values(OrganizationMetadataToolkit.tools)) {
    expect(Tool.getJsonSchema(tool)).toMatchObject({ type: "object" });
    expect(encodeJsonText(Tool.getJsonSchema(tool))).not.toContain('"$ref"');
  }
});

it("bounds metadata pagination input", () => {
  const decode = Schema.decodeUnknownSync(
    OrganizationMetadataToolkit.tools.list_organization_thread_metadata.parametersSchema,
  );
  expect(decode({ limit: 1, offset: 0, expectedSnapshotSequence: 7 })).toEqual({
    limit: 1,
    offset: 0,
    expectedSnapshotSequence: 7,
  });
  expect(decode({ limit: 100 })).toEqual({ limit: 100 });
  expect(decode({ threadIds: ["a", "b"], pinned: true })).toEqual({
    threadIds: ["a", "b"],
    pinned: true,
  });
  expect(
    decode({ threadIds: Array.from({ length: 100 }, (_, i) => `t${i}`) }).threadIds,
  ).toHaveLength(100);
  for (const input of [
    { threadIds: [] },
    { threadIds: Array.from({ length: 101 }, (_, i) => `t${i}`) },
    { threadIds: [""] },
    { pinned: "yes" },
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { offset: -1 },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
    { expectedSnapshotSequence: -1 },
  ])
    expect(() => decode(input)).toThrow();
});

it.effect(
  "uses authenticated caller identities across callers sharing one toolkit without exposing credentials",
  () =>
    Effect.gen(function* () {
      const toolkit = yield* OrganizationMetadataToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(OrganizationMetadataHandlersLive).pipe(
            Layer.provide(Metadata.layer),
            Layer.provide(dependencies),
          ),
        ),
      );
      for (const caller of [
        invocation,
        {
          ...invocation,
          environmentId: EnvironmentId.make("alternate-environment"),
          thread: { ...invocation.thread!, threadId: ThreadId.make("alternate-thread") },
        },
        invocation,
      ]) {
        const results = yield* toolkit
          .handle("get_invocation_context", {})
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.provideService(Invocation.McpInvocationContext, caller),
            Effect.provide(Metadata.layer.pipe(Layer.provide(dependencies))),
          );
        const result = results.at(-1)?.result;
        expect(result).toMatchObject({
          environmentId: caller.environmentId,
          threadId: caller.thread?.threadId,
          appIdentity: APP_IDENTITY,
        });
        expect(encodeJsonText(result)).not.toContain(caller.thread?.providerSessionId);
        expect(encodeJsonText(result)).not.toContain("authorizationHeader");
      }
    }),
);

it.effect(
  "denies both tools before calling the metadata service when orchestration is absent",
  () =>
    Effect.gen(function* () {
      let reads = 0;
      const service = Layer.succeed(Metadata.OrganizationMetadataMcpService, {
        getInvocationContext: () => {
          reads++;
          return Effect.die("unexpected context read");
        },
        listThreadMetadata: () => {
          reads++;
          return Effect.die("unexpected metadata read");
        },
      });
      const toolkit = yield* OrganizationMetadataToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(OrganizationMetadataHandlersLive).pipe(
            Layer.provide(service),
          ),
        ),
      );
      for (const name of ["get_invocation_context", "list_organization_thread_metadata"] as const) {
        const results = yield* toolkit.handle(name, {}).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(Invocation.McpInvocationContext, {
            ...invocation,
            capabilities: new Set<Invocation.McpCapability>(),
          }),
          Effect.provide(service),
        );
        expect(results.at(-1)?.result as McpCapabilityUnavailableError).toMatchObject({
          _tag: "McpCapabilityUnavailableError",
          capability: "orchestration",
        });
      }
      expect(reads).toBe(0);
    }),
);

it.effect(
  "denies caller invocation context to an external OAuth client before reading metadata",
  () =>
    Effect.gen(function* () {
      let reads = 0;
      const service = Layer.succeed(Metadata.OrganizationMetadataMcpService, {
        getInvocationContext: () => {
          reads++;
          return Effect.die("unexpected context read");
        },
        listThreadMetadata: () => Effect.die("unused"),
      });
      const toolkit = yield* OrganizationMetadataToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(OrganizationMetadataHandlersLive).pipe(
            Layer.provide(service),
          ),
        ),
      );
      const results = yield* toolkit.handle("get_invocation_context", {}).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provideService(Invocation.McpInvocationContext, {
          ...invocation,
          requestNamespace: "client:synthetic-session",
          thread: undefined,
          client: { sessionId: "synthetic-session", label: "synthetic", access: "read-only" },
        }),
        Effect.provide(service),
      );
      expect(results.at(-1)?.result).toMatchObject({
        _tag: "OrchestratorMcpFailure",
        code: "thread_credential_required",
      });
      expect(reads).toBe(0);
    }),
);

it.effect(
  "offers caller invocation context only to thread callers and builds through the startup guard",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { get_invocation_context, list_organization_thread_metadata } =
          OrganizationMetadataToolkit.tools;
        // Startup refuses a caller-bound declaration unless it carries this exact reference.
        expect(
          Context.getOrUndefined(get_invocation_context.annotations, McpSchema.EnabledWhen),
        ).toBe(Invocation.hiddenFromOutsideClients);
        // Environment-wide metadata does not act as a thread, so outside clients still discover it.
        expect(
          Context.getOrUndefined(
            list_organization_thread_metadata.annotations,
            McpSchema.EnabledWhen,
          ),
        ).toBeUndefined();
        const offeredTo = (scope: Invocation.McpInvocationScope) =>
          Effect.sync(() => Invocation.hiddenFromOutsideClients()).pipe(
            Effect.provideService(Invocation.McpInvocationContext, scope),
          );
        expect(yield* offeredTo(invocation)).toBe(true);
        expect(
          yield* offeredTo({
            ...invocation,
            requestNamespace: "client:synthetic-session",
            thread: undefined,
            client: { sessionId: "synthetic-session", label: "synthetic", access: "read-only" },
          }),
        ).toBe(false);
        // The same central guard the server runs at startup accepts the handlers.
        yield* Layer.build(
          McpToolAccess.HandlersLayer.layer(OrganizationMetadataHandlersLive).pipe(
            Layer.provide(
              Layer.succeed(Metadata.OrganizationMetadataMcpService, {
                getInvocationContext: () => Effect.die("unused"),
                listThreadMetadata: () => Effect.die("unused"),
              }),
            ),
          ),
        );
      }),
    ),
);

it.effect(
  "registers exactly the two read-only tools and dispatches with request-scoped identities",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        expect(server.tools.map(({ tool }) => tool.name).toSorted()).toEqual([
          "get_invocation_context",
          "list_organization_thread_metadata",
        ]);
        for (const { tool } of server.tools)
          expect(tool.annotations).toMatchObject({
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          });
        const context = yield* server
          .callTool({ name: "get_invocation_context", arguments: {} })
          .pipe(
            Effect.provideService(Invocation.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(context.isError).toBe(false);
        expect(context.structuredContent).toMatchObject({
          environmentId: invocation.environmentId,
          threadId: invocation.thread?.threadId,
          loopbackOrigin: "http://127.0.0.1:43123",
        });
        const page = yield* server
          .callTool({ name: "list_organization_thread_metadata", arguments: {} })
          .pipe(
            Effect.provideService(Invocation.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(page.structuredContent).toMatchObject({
          environmentId: invocation.environmentId,
          snapshotSequence: 7,
          threads: [],
          nextOffset: null,
        });
      }),
    ).pipe(
      Effect.provide(
        OrganizationMetadataRegistrationLive.pipe(
          Layer.provideMerge(InProcessMcp.layerInProcessMcpServer),
          Layer.provide(dependencies),
        ),
      ),
    ),
);

it.effect(
  "publishes metadata tools through an HTTP MCP session with synthetic authentication",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const auth = HttpRouter.middleware<{ provides: Invocation.McpInvocationContext }>()(
          Effect.succeed(
            (
              httpEffect: Effect.Effect<
                HttpServerResponse.HttpServerResponse,
                Types.unhandled,
                Invocation.McpInvocationContext
              >,
            ) =>
              Effect.gen(function* () {
                const request = yield* HttpServerRequest.HttpServerRequest;
                if (request.headers.authorization !== "Bearer synthetic-test")
                  return HttpServerResponse.empty({ status: 401 });
                return yield* httpEffect.pipe(
                  Effect.provideService(Invocation.McpInvocationContext, invocation),
                );
              }),
          ),
        ).layer;
        const registration = OrganizationMetadataRegistrationLive.pipe(Layer.provide(dependencies));
        const transport = InProcessMcp.layerMcpTransport(registration).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({ resolve: () => Effect.undefined }),
          ),
          Layer.provide(
            Layer.succeed(InProcessMcp.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === "Bearer synthetic-test"
                    ? invocation
                    : undefined,
                ),
            }),
          ),
          Layer.provide(auth),
        );
        yield* HttpRouter.serve(transport, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const initialize = yield* httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization: "Bearer synthetic-test",
          },
          body: HttpBody.text(
            encodeJsonText({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "synthetic", version: "1.0.0" },
              },
            }),
            "application/json",
          ),
        });
        expect(initialize.status).toBe(200);
        const session = initialize.headers["mcp-session-id"];
        expect(session).toBeDefined();
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: "Bearer synthetic-test",
          "mcp-session-id": session!,
          "mcp-protocol-version": "2025-06-18",
        };
        const listing = yield* httpClient.post("/mcp", {
          headers,
          body: HttpBody.text(
            encodeJsonText({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
            "application/json",
          ),
        });
        expect(listing.status).toBe(200);
        const listed = yield* listing.text;
        expect(listed).toContain('"name":"get_invocation_context"');
        expect(listed).toContain('"name":"list_organization_thread_metadata"');
        const context = yield* httpClient.post("/mcp", {
          headers,
          body: HttpBody.text(
            encodeJsonText({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "get_invocation_context", arguments: {} },
            }),
            "application/json",
          ),
        });
        expect(context.status).toBe(200);
        const body = yield* context.text;
        expect(body).toContain('"threadId":"authenticated-thread"');
        expect(body).toContain('"environmentId":"authenticated-environment"');
        expect(body).not.toContain("private-session");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
