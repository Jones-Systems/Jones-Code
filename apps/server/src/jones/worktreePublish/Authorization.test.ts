import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WORKTREE_PUBLISH_PEER_BASE } from "@t3tools/contracts/jones/worktreePublish";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import { liveThreadShell, liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import { layerEnvironmentAuth } from "../../peer/PeerLinks.testkit.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Client from "./WorktreePublishClient.ts";
import * as Service from "./WorktreePublishService.ts";
import { routeLayer } from "./http.ts";
import { handlersLayer, toolkit } from "./mcp.ts";

const threadId = ThreadId.make("caller");
const sourceEnvironmentId = EnvironmentId.make("source");
const input = { sourceEnvironmentId, requestId: "request" };
const reader: Invocation.McpInvocationScope = {
  environmentId: EnvironmentId.make("current"),
  requestNamespace: "reader",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: undefined,
  client: { sessionId: "reader", label: "Reader", access: "read-only" },
};
const status = {
  requestId: input.requestId,
  status: "pending",
  revision: 1,
  expiresAt: "2026-01-01T00:00:00.000Z",
  result: null,
  failureCode: null,
} as const;

it.effect("the MCP write guard refuses each mutation before invoking the publish client", () =>
  Effect.gen(function* () {
    const tools = yield* toolkit;
    const run = <Name extends keyof typeof toolkit.tools>(
      name: Name,
      args: Parameters<typeof tools.handle<Name>>[1],
    ) =>
      tools.handle(name, args).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result),
      );
    const denied = { code: "capability_denied" };
    expect(
      yield* run("t3_worktree_publish_request", {
        sourceEnvironmentId,
        threadId,
        reason: "Snapshot",
        clientRequestId: "request",
      }),
    ).toMatchObject(denied);
    expect(yield* run("t3_worktree_publish_cancel", input)).toMatchObject(denied);
    expect(
      yield* run("t3_worktree_takeover_release", { ...input, releaseSha: "a".repeat(40) }),
    ).toMatchObject(denied);
    expect(yield* run("t3_worktree_publish_status", input)).toEqual(status);
  }).pipe(
    Effect.provide(Access.HandlersLayer.layer(handlersLayer)),
    Effect.provideService(Invocation.McpInvocationContext, reader),
    Effect.provideService(Client.WorktreePublishClient, {
      requestPublish: () => Effect.succeed(status),
      cancel: () => Effect.succeed({ ...status, status: "cancelled" }),
      releaseTakeover: (_scope, request) =>
        Effect.succeed({
          fenceId: "fence",
          state: "release_requested",
          generation: 1,
          releaseSha: request.releaseSha,
        }),
      getStatus: () => Effect.succeed(status),
    }),
    Effect.provide(liveThreadsLayer),
  ),
);

it.effect(
  "publish client checks outside access, thread liveness and link origin before transport",
  () =>
    Effect.gen(function* () {
      const client = yield* Client.WorktreePublishClient;
      const caller = (id: ThreadId): Invocation.McpInvocationScope => ({
        ...reader,
        client: undefined,
        thread: {
          threadId: id,
          providerInstanceId: liveThreadShell(id).providerInstanceId,
          providerSessionId: "caller",
        },
      });
      expect((yield* client.cancel(reader, input).pipe(Effect.flip)).code).toBe(
        "capability_denied",
      );
      expect((yield* client.cancel(caller(threadId), input).pipe(Effect.flip)).code).toBe(
        "parent_not_active",
      );
      const fenced = caller(ThreadId.make("linked"));
      expect((yield* client.cancel(fenced, input).pipe(Effect.flip)).code).toBe(
        "capability_denied",
      );
      expect((yield* client.getStatus(fenced, input).pipe(Effect.flip)).code).toBe(
        "capability_denied",
      );
    }).pipe(
      Effect.provide(
        Client.layer.pipe(
          Layer.updateService(Threads.ThreadManagementService, (threads) => ({
            ...threads,
            getThreadShell: (id) =>
              Effect.succeed(
                id === threadId
                  ? liveThreadShell(id, { activeRunId: null })
                  : {
                      ...liveThreadShell(id),
                      linkOrigin: { sessionId: "peer", label: "Peer", access: "auto" },
                    },
              ),
          })),
          Layer.provide(liveThreadsLayer),
        ),
      ),
    ),
);

it.live(
  "peer routes allow status reads and require write access for submit, cancel and release",
  () =>
    Effect.gen(function* () {
      const services = yield* Layer.build(layerEnvironmentAuth("publish-route-"));
      const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
      const routes = routeLayer.pipe(
        Layer.provide(Service.layer.pipe(Layer.provide(Sqlite.layerMemory))),
        Layer.provide(Layer.succeedContext(services)),
        Layer.provideMerge(HttpServer.layerServices),
      );
      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        ({ dispose }) => Effect.promise(dispose),
      );
      for (const access of ["read-only", "auto"] as const) {
        const session = yield* auth.issueMcpClientSession({
          label: "Peer",
          access,
          peerLink: true,
          client: { deviceType: "bot" },
        });
        const send = (method: string, path: string) =>
          Effect.promise(() =>
            handler(
              new Request(`http://localhost${WORKTREE_PUBLISH_PEER_BASE}/${path}`, {
                method,
                headers: { authorization: `Bearer ${session.token}` },
              }),
            ),
          );
        // An authorized request reaches input validation or the empty request store.
        expect((yield* send("GET", "requests/request")).status).toBe(404);
        expect((yield* send("POST", "requests")).status).toBe(access === "read-only" ? 403 : 400);
        expect((yield* send("POST", "requests/request/cancel")).status).toBe(
          access === "read-only" ? 403 : 404,
        );
        expect((yield* send("POST", "takeovers/request/release")).status).toBe(
          access === "read-only" ? 403 : 400,
        );
      }
    }).pipe(Effect.scoped),
);
