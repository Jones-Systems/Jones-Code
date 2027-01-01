import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  WORKTREE_PUBLISH_PEER_BASE,
  WORKTREE_PUBLISH_VERSION,
} from "@t3tools/contracts/jones/worktreePublish";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as WorktreePublishClient from "../worktreePublish/WorktreePublishClient.ts";

const Observed = Schema.Struct({ modes: Schema.String, origin: Schema.String });
const toolkit = Toolkit.make(
  Tool.make("context_probe", {
    description: "Reports the authenticated request context.",
    success: Observed,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);
const handlers = McpToolAccess.toLayer(toolkit, {
  context_probe: McpToolAccess.reads(() =>
    McpInvocationContext.McpInvocationContext.pipe(
      Effect.map((scope) => {
        const modes = McpInvocationContext.clientModeCeiling(scope.client);
        return {
          modes: `${modes.runtimeMode}/${modes.interactionMode}`,
          origin: scope.client?.remoteOrigin?.thread?.threadId ?? "absent",
        };
      }),
    ),
  ),
});

it.effect("one actual MCP session enforces each call's limits and origin independently", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const target = descriptorOf("context-target", "Target");
      const peer = yield* servePeer(target, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* layerLinkingEnvironment(descriptorOf("context-source", "Source")).pipe(
        Layer.build,
      );
      yield* linkTo(Context.get(context, PeerLinks.PeerLinks), peer, "full-access");
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      const call = (runtimeMode: "full-access" | "approval-required", threadId?: string) =>
        client.call({
          environmentId: target.environmentId,
          tool: "context_probe",
          arguments: {},
          limits: {
            runtimeMode,
            interactionMode: runtimeMode === "full-access" ? "default" : "plan",
          },
          ...(threadId === undefined
            ? {}
            : {
                origin: {
                  schemaVersion: "t3.linked-message-origin/v1" as const,
                  environmentId: "context-source",
                  thread: { threadId },
                },
              }),
          success: Observed,
        });
      // Start narrow, then widen on the same session: initialization must not bind the ceiling.
      expect(yield* call("approval-required", "first")).toEqual({
        modes: "approval-required/plan",
        origin: "first",
      });
      expect(yield* call("full-access", "second")).toEqual({
        modes: "full-access/default",
        origin: "second",
      });
      expect(yield* call("approval-required")).toEqual({
        modes: "approval-required/plan",
        origin: "absent",
      });
      expect(yield* Ref.get(peer.mcpOpens)).toBe(1);
      const sessions = yield* Ref.get(peer.mcpSessions);
      expect(sessions).toHaveLength(4); // initialized notification and three tool calls
      expect(new Set(sessions).size).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

type Phase = "handshake" | "notification" | "tool call";

/** A linked target whose `/mcp` replies pass through `answering`, and the link its source stores. */
const linkedPair = Effect.fn(function* <E = never, R = never>(
  answering: (
    reply: HttpServerResponse.HttpServerResponse,
    phase: Phase,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse> = Effect.succeed,
  capabilities: Parameters<typeof descriptorOf>[2] = {},
  routes: Layer.Layer<never, E, R> = Layer.empty,
) {
  const target = descriptorOf("context-target", "Target", capabilities);
  const layerAnswering = HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const reply = yield* httpEffect;
        if (request.url !== "/mcp" || request.method !== "POST") return reply;
        return yield* answering(
          reply,
          request.headers["mcp-session-id"] === undefined
            ? "handshake"
            : reply.status === 202
              ? "notification"
              : "tool call",
        );
      }),
    { global: true },
  );
  const peer = yield* servePeer(
    target,
    Layer.merge(McpHttpServer.toolkitRegistration(toolkit, handlers), layerAnswering),
    routes,
  );
  const context = yield* layerLinkingEnvironment(descriptorOf("context-source", "Source")).pipe(
    Layer.build,
  );
  const links = Context.get(context, PeerLinks.PeerLinks);
  const linked = yield* linkTo(links, peer);
  const call = (options: { readonly recordLinkMetadata?: false } = {}) =>
    Context.get(context, PeerMcpClient.PeerMcpClient).call({
      environmentId: target.environmentId,
      tool: "context_probe",
      arguments: {},
      limits: { runtimeMode: "approval-required", interactionMode: "plan" },
      success: Observed,
      ...options,
    });
  /** How many days after linking the source believes the link ends. */
  const storedDays = links
    .get(target.environmentId)
    .pipe(
      Effect.map((link) =>
        Duration.toDays(DateTime.distance(linked.linkedAt, Option.getOrThrow(link).expiresAt)),
      ),
    );
  return { peer, links, target, call, storedDays };
});

it.effect.each([
  { answer: "no end, as from an older environment", end: undefined, days: 30 },
  { answer: "an end that is not a date", end: "in 30 days", days: 30 },
  { answer: "an empty end", end: "", days: 30 },
  { answer: "an earlier end", end: "1970-01-11T00:00:00.000Z", days: 30 },
  { answer: "a later end", end: "1970-02-20T00:00:00.000Z", days: 50 },
])("a linked call answered with $answer leaves the link ending after $days days", (example) =>
  Effect.scoped(
    Effect.gen(function* () {
      const pair = yield* linkedPair((reply) =>
        Effect.succeed(
          example.end === undefined
            ? HttpServerResponse.removeHeader(reply, McpInvocationContext.LINK_EXPIRES_AT_HEADER)
            : HttpServerResponse.setHeader(
                reply,
                McpInvocationContext.LINK_EXPIRES_AT_HEADER,
                example.end,
              ),
        ),
      );
      yield* pair.call();
      expect(yield* pair.storedDays).toBe(example.days);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { held: "handshake", relinked: false },
  { held: "handshake", relinked: true },
  { held: "tool call", relinked: false },
  { held: "tool call", relinked: true },
] as const)(
  "a later end that arrives with a slow $held belongs to the link that call used (relinked: $relinked)",
  ({ held, relinked }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const arrived = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const pair = yield* linkedPair((reply, phase) =>
          phase === held
            ? Deferred.succeed(arrived, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(
                  HttpServerResponse.setHeader(
                    reply,
                    McpInvocationContext.LINK_EXPIRES_AT_HEADER,
                    "1970-04-11T00:00:00.000Z",
                  ),
                ),
              )
            : Effect.succeed(
                HttpServerResponse.removeHeader(reply, McpInvocationContext.LINK_EXPIRES_AT_HEADER),
              ),
        );
        const calling = yield* pair.call().pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(arrived);
        if (relinked) yield* linkTo(pair.links, pair.peer);
        // The longest supported remote wait, on the one request that has no handshake bound.
        if (held === "tool call") yield* TestClock.adjust("50 seconds");
        yield* Deferred.succeed(release, undefined);
        const exit = yield* Fiber.join(calling);
        // A relink during the handshake stops the call before it is sent.
        expect(exit._tag).toBe(held === "handshake" && relinked ? "Failure" : "Success");
        expect(yield* pair.storedDays).toBe(relinked ? 30 : 100);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a lookup leaves the stored end alone, and the next ordinary call keeps it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const pair = yield* linkedPair();
      yield* TestClock.adjust("20 days");
      yield* pair.call({ recordLinkMetadata: false });
      expect(yield* pair.storedDays).toBe(30);
      yield* pair.call();
      expect(yield* pair.storedDays).toBe(50);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("waiting on a worktree publish request keeps the later end it answers with", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const status = {
        requestId: "synthetic-request",
        status: "pending",
        revision: 1,
        expiresAt: "1970-02-01T00:00:00.000Z",
        result: null,
        failureCode: null,
      } as const;
      const pair = yield* linkedPair(
        undefined,
        { worktreePublishVersion: WORKTREE_PUBLISH_VERSION },
        // Answers as the publish route does: admitted by the link's own session, which renews it.
        HttpRouter.add(
          "GET",
          `${WORKTREE_PUBLISH_PEER_BASE}/requests/${status.requestId}`,
          Effect.gen(function* () {
            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const session = yield* auth.authenticateMcpClient(
              yield* HttpServerRequest.HttpServerRequest,
            );
            return HttpServerResponse.jsonUnsafe(status, {
              headers: {
                [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: DateTime.formatIso(
                  session.linkExpiresAt!,
                ),
              },
            });
          }),
        ),
      );
      yield* linkTo(pair.links, pair.peer, "read-only");
      // Before the client is built: its background services would run every tick of the 20 days.
      yield* TestClock.adjust("20 days");
      const publish = Context.get(
        yield* WorktreePublishClient.layer.pipe(
          Layer.provide(liveThreadsLayer),
          Layer.provide(Layer.succeed(PeerLinks.PeerLinks, pair.links)),
          Layer.provide(FetchHttpClient.layer),
          Layer.build,
        ),
        WorktreePublishClient.WorktreePublishClient,
      );
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: descriptorOf("context-source", "Source").environmentId,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        requestNamespace: "fixture",
        thread: undefined,
        client: { sessionId: "reader", label: "Reader", access: "read-only" },
      };
      const request = {
        sourceEnvironmentId: pair.target.environmentId,
        requestId: status.requestId,
      };
      const writer = { sessionId: "writer", label: "Writer", access: "auto" } as const;
      const denied = yield* publish.cancel({ ...scope, client: writer }, request).pipe(Effect.flip);
      expect(denied.code).toBe("capability_denied");
      expect(yield* publish.getStatus(scope, { ...request, waitMs: 1_000 })).toEqual(status);
      expect(yield* pair.storedDays).toBe(50);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
