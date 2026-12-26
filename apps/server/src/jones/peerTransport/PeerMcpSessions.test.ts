/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { REMOTE_TASK_NAMED_SETTLEMENT_VERSION } from "@t3tools/contracts/jones/remoteTaskObservation";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { DISPATCHER_SLOT_VERSION } from "@t3tools/contracts/jones/dispatcher";
import { REMOTE_ADMISSION_OBSERVATION_VERSION } from "@t3tools/contracts/jones/remoteAdmissionReview";
import * as OriginDelivery from "../remoteAdmissionOrigin/OriginDelivery.ts";

import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { legacyCapabilities } from "../remoteAdmissionOrigin/capabilities.testkit.ts";
import * as PeerMonitor from "../remoteDelegation/PeerMonitor.ts";
import { layerCallingEnvironment } from "./CallingEnvironment.testkit.ts";
import { makeSessionAnswers } from "./sessionAnswers.ts";

const input = {
  environmentId: EnvironmentId.make("session-test"),
  tool: "mutate",
  arguments: { commandId: "key" },
  limits: { runtimeMode: "auto", interactionMode: "default" } as const,
  success: Schema.Struct({ ok: Schema.Boolean }),
};
const links = Layer.mock(PeerLinks.PeerLinks)({
  resolve: () =>
    Effect.succeed({
      url: "https://peer.invalid",
      token: "synthetic-token",
      generation: "generation-1",
      link: {},
    } as PeerLinks.ResolvedPeerLink),
  recordOutcome: () => Effect.void,
  currentGeneration: () => Effect.succeedSome("generation-1"),
});
const initialization = (id: unknown, session: string) =>
  Response.json(
    {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        serverInfo: { name: "test", version: "1" },
      },
    },
    { headers: { "mcp-session-id": session } },
  );

const successfulCall = (id: unknown) =>
  Response.json({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: '{"ok":true}' }] },
  });
const clientLayer = (http: HttpClient.HttpClient, linkLayer = links) =>
  PeerMcpClient.layer.pipe(
    Layer.provide(linkLayer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(layerCallingEnvironment),
  );

it.effect("reports an unreachable peer before opening a session", () =>
  Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* client.call({ ...input, tool: "t3_thread_read" }).pipe(Effect.flip);
    expect(failure).toMatchObject({
      code: "orchestration_error",
      deliveryDisposition: "destination_unreachable",
    });
  }).pipe(
    Effect.provide(
      clientLayer(
        HttpClient.make(() => Effect.die("Unexpected request")),
        Layer.mock(PeerLinks.PeerLinks)({
          currentGeneration: () => Effect.succeedNone,
          resolve: () =>
            Effect.fail(new PeerLinkError({ reason: "unreachable", message: "Laptop is asleep" })),
        }),
      ),
    ),
  ),
);

it.effect("cold callers share one initialization while every call resolves its peer afresh", () =>
  Effect.gen(function* () {
    const allResolved = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let resolves = 0;
    let opens = 0;
    let calls = 0;
    const concurrentLinks = Layer.mock(PeerLinks.PeerLinks)({
      resolve: () =>
        Effect.gen(function* () {
          if (++resolves === 8) yield* Deferred.succeed(allResolved, undefined);
          return {
            url: "https://peer.invalid",
            token: "synthetic-token",
            generation: "g1",
            link: {},
          } as PeerLinks.ResolvedPeerLink;
        }),
      currentGeneration: () => Effect.succeedSome("g1"),
      recordOutcome: () => Effect.void,
    });
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON request");
        const body = JSON.parse(new TextDecoder().decode(request.body.body));
        if (body.method === "initialize") {
          opens++;
          yield* Deferred.await(release);
          return HttpClientResponse.fromWeb(request, initialization(body.id, "shared"));
        }
        if (body.method === "notifications/initialized")
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
        calls++;
        return HttpClientResponse.fromWeb(request, successfulCall(body.id));
      }),
    );
    yield* Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      const waiting = yield* Effect.forEach(Array.from({ length: 8 }), () => client.call(input), {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild);
      yield* Deferred.await(allResolved);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(waiting)).toHaveLength(8);
      expect(opens).toBe(1);
      expect(calls).toBe(8);
      expect(resolves).toBe(8);
    }).pipe(Effect.provide(clientLayer(http, concurrentLinks)));
  }),
);

it.effect.each(["one", "all"] as const)(
  "cancelling %s opening waiter leaves service-owned initialization independent",
  (cancel) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const secondResolved = yield* Deferred.make<void>();
      let resolves = 0;
      let opens = 0;
      let interrupted = 0;
      const cancellableLinks = Layer.mock(PeerLinks.PeerLinks)({
        resolve: () =>
          Effect.gen(function* () {
            if (++resolves === 2) yield* Deferred.succeed(secondResolved, undefined);
            return {
              url: "https://peer.invalid",
              token: "synthetic-token",
              generation: "g1",
              link: {},
            } as PeerLinks.ResolvedPeerLink;
          }),
        currentGeneration: () => Effect.succeedSome("g1"),
        recordOutcome: () => Effect.void,
      });
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON request");
          const body = JSON.parse(new TextDecoder().decode(request.body.body));
          if (body.method === "initialize") {
            opens++;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release).pipe(
              Effect.onInterrupt(() => Effect.sync(() => interrupted++)),
            );
            return HttpClientResponse.fromWeb(request, initialization(body.id, "shared"));
          }
          return HttpClientResponse.fromWeb(
            request,
            body.method === "notifications/initialized"
              ? new Response(null, { status: 202 })
              : successfulCall(body.id),
          );
        }),
      );
      yield* Effect.gen(function* () {
        const client = yield* PeerMcpClient.PeerMcpClient;
        const first = yield* client.call(input).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const second = yield* client.call(input).pipe(Effect.forkChild);
        yield* Deferred.await(secondResolved);
        yield* Fiber.interrupt(first);
        if (cancel === "all") yield* Fiber.interrupt(second);
        expect(interrupted).toBe(0);
        yield* Deferred.succeed(release, undefined);
        if (cancel === "one") expect(yield* Fiber.join(second)).toEqual({ ok: true });
        expect(yield* client.call(input)).toEqual({ ok: true });
        expect(opens).toBe(1);
      }).pipe(Effect.provide(clientLayer(http, cancellableLinks)));
    }),
);

it.effect(
  "relinking during initialization rejects the old opener without evicting its successor",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let generation = "old";
      let opens = 0;
      const calls: Array<string | undefined> = [];
      const outcomes: Array<string> = [];
      const changingLinks = Layer.mock(PeerLinks.PeerLinks)({
        resolve: () =>
          Effect.sync(
            () =>
              ({
                url: "https://peer.invalid",
                token: "same-synthetic-token",
                generation,
                link: {},
              }) as PeerLinks.ResolvedPeerLink,
          ),
        currentGeneration: () => Effect.sync(() => Option.some(generation)),
        recordOutcome: (_environmentId, captured) =>
          Effect.sync(() => {
            outcomes.push(captured);
          }),
      });
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON request");
          const body = JSON.parse(new TextDecoder().decode(request.body.body));
          if (body.method === "initialize") {
            const session = `session-${++opens}`;
            if (opens === 1) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }
            return HttpClientResponse.fromWeb(request, initialization(body.id, session));
          }
          if (body.method === "notifications/initialized")
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
          calls.push(request.headers["mcp-session-id"]);
          return HttpClientResponse.fromWeb(request, successfulCall(body.id));
        }),
      );
      yield* Effect.gen(function* () {
        const client = yield* PeerMcpClient.PeerMcpClient;
        const old = yield* client.call(input).pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(started);
        generation = "new";
        expect(yield* client.call(input)).toEqual({ ok: true });
        yield* Deferred.succeed(release, undefined);
        const failure = yield* Fiber.join(old);
        expect(failure._tag).toBe("Failure");
        if (failure._tag === "Failure") expect(failure.failure.message).toContain("not dispatched");
        expect(yield* client.call(input)).toEqual({ ok: true });
        expect(calls).toEqual(["session-2", "session-2"]);
        expect(outcomes).toEqual(["new", "old", "new"]);
        expect(opens).toBe(2);
      }).pipe(Effect.provide(clientLayer(http, changingLinks)));
    }),
);

it.effect("closing the service interrupts initialization and all outside waiters", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    let interrupted = 0;
    const http = HttpClient.make(() =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(() => interrupted++)),
      ),
    );
    const lifetime = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    const context = yield* Layer.build(clientLayer(http)).pipe(Scope.provide(lifetime));
    const client = Context.get(context, PeerMcpClient.PeerMcpClient);
    const first = yield* client.call(input).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const second = yield* client.call(input).pipe(Effect.forkChild);
    yield* Scope.close(lifetime, Exit.void);
    expect(Exit.hasInterrupts(yield* Fiber.await(first))).toBe(true);
    expect(Exit.hasInterrupts(yield* Fiber.await(second))).toBe(true);
    expect(interrupted).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect(
  "an opener with no waiters still expires at the existing deadline and failures are not cached",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      let opens = 0;
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON request");
          const body = JSON.parse(new TextDecoder().decode(request.body.body));
          if (body.method === "initialize") {
            if (++opens === 1) {
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never.pipe(
                Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
              );
            }
            return HttpClientResponse.fromWeb(request, initialization(body.id, "recovered"));
          }
          return HttpClientResponse.fromWeb(
            request,
            body.method === "notifications/initialized"
              ? new Response(null, { status: 202 })
              : successfulCall(body.id),
          );
        }),
      );
      yield* Effect.gen(function* () {
        const client = yield* PeerMcpClient.PeerMcpClient;
        const abandoned = yield* client.call(input).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(abandoned);
        expect(yield* Deferred.isDone(stopped)).toBe(false);
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.await(stopped);
        expect(yield* client.call(input)).toEqual({ ok: true });
        expect(opens).toBe(2);
      }).pipe(Effect.provide(clientLayer(http)));
    }),
);

it.effect(
  "a stalled handshake fails at the link's probe bound, records its generation, and dispatches nothing",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const outcomes: Array<{ readonly generation: string; readonly error: string | null }> = [];
      let opens = 0;
      let calls = 0;
      const recordingLinks = Layer.mock(PeerLinks.PeerLinks)({
        resolve: () =>
          Effect.succeed({
            url: "https://peer.invalid",
            token: "synthetic-token",
            generation: "generation-1",
            link: {},
          } as PeerLinks.ResolvedPeerLink),
        currentGeneration: () => Effect.succeedSome("generation-1"),
        recordOutcome: (_environmentId, generation, outcome) =>
          Effect.sync(() => {
            outcomes.push({ generation, error: outcome.error });
          }),
      });
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON request");
          const body = JSON.parse(new TextDecoder().decode(request.body.body));
          if (body.method === "initialize") {
            if (++opens === 1) {
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }
            return HttpClientResponse.fromWeb(request, initialization(body.id, "recovered"));
          }
          if (body.method === "notifications/initialized")
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
          calls++;
          return HttpClientResponse.fromWeb(request, successfulCall(body.id));
        }),
      );
      yield* Effect.gen(function* () {
        const client = yield* PeerMcpClient.PeerMcpClient;
        const stalled = yield* client.call(input).pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        // A remote route's handshake bound, well inside the 60-second per-request deadline.
        yield* TestClock.adjust("10 seconds");
        const failure = yield* Fiber.join(stalled);
        expect(failure).toMatchObject({
          code: "orchestration_error",
          message: expect.stringContaining("The call did not run there."),
        });
        expect(calls).toBe(0);
        expect(outcomes).toEqual([{ generation: "generation-1", error: failure.message }]);
        // The failed opening is not cached: the next call opens afresh and clears the failure.
        expect(yield* client.call(input)).toEqual({ ok: true });
        expect(opens).toBe(2);
        expect(calls).toBe(1);
        expect(outcomes.at(-1)).toEqual({ generation: "generation-1", error: null });
      }).pipe(Effect.provide(clientLayer(http, recordingLinks)));
    }),
);

it.effect("a link change after initialization is checked again immediately before dispatch", () =>
  Effect.gen(function* () {
    let checks = 0;
    let calls = 0;
    const changingLinks = Layer.mock(PeerLinks.PeerLinks)({
      resolve: () =>
        Effect.succeed({
          url: "https://peer.invalid",
          token: "synthetic-token",
          generation: "old",
          link: {},
        } as PeerLinks.ResolvedPeerLink),
      currentGeneration: () => Effect.sync(() => Option.some(++checks >= 3 ? "new" : "old")),
      recordOutcome: () => Effect.void,
    });
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON request");
        const body = JSON.parse(new TextDecoder().decode(request.body.body));
        if (body.method === "initialize")
          return HttpClientResponse.fromWeb(request, initialization(body.id, "old-session"));
        if (body.method === "notifications/initialized")
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
        calls++;
        return HttpClientResponse.fromWeb(request, successfulCall(body.id));
      }),
    );
    yield* Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      expect((yield* client.call(input).pipe(Effect.flip)).message).toContain("not dispatched");
      expect(calls).toBe(0);
      expect(checks).toBe(3);
    }).pipe(Effect.provide(clientLayer(http, changingLinks)));
  }),
);

it.effect.each([1, 2, 3])(
  "unlink at generation check %s preserves the missing-link error without dispatch",
  (missingAt) =>
    Effect.gen(function* () {
      let checks = 0;
      let calls = 0;
      const changingLinks = Layer.mock(PeerLinks.PeerLinks)({
        resolve: () =>
          Effect.succeed({
            url: "https://peer.invalid",
            token: "synthetic-token",
            generation: "old",
            link: {},
          } as PeerLinks.ResolvedPeerLink),
        currentGeneration: () =>
          Effect.sync(() => (++checks >= missingAt ? Option.none() : Option.some("old"))),
        recordOutcome: () => Effect.void,
      });
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON request");
          const body = JSON.parse(new TextDecoder().decode(request.body.body));
          if (body.method === "initialize")
            return HttpClientResponse.fromWeb(request, initialization(body.id, "old-session"));
          if (body.method === "notifications/initialized")
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
          calls++;
          return HttpClientResponse.fromWeb(request, successfulCall(body.id));
        }),
      );
      yield* Effect.gen(function* () {
        const client = yield* PeerMcpClient.PeerMcpClient;
        expect((yield* client.call(input).pipe(Effect.flip)).message).toContain("not linked to");
        expect(calls).toBe(0);
        expect(checks).toBe(missingAt);
      }).pipe(Effect.provide(clientLayer(http, changingLinks)));
    }),
);

it.effect("a resolution failure with no captured generation cannot write an outcome", () =>
  Effect.gen(function* () {
    let outcomes = 0;
    const missingLinks = Layer.mock(PeerLinks.PeerLinks)({
      resolve: () =>
        Effect.fail(new PeerLinkError({ reason: "unknown_link", message: "Unlinked" })),
      currentGeneration: () => Effect.succeedNone,
      recordOutcome: () =>
        Effect.sync(() => {
          outcomes++;
        }),
    });
    const http = HttpClient.make(() => Effect.die("No bearer may be dispatched"));
    yield* Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      expect((yield* client.call(input).pipe(Effect.flip)).message).toBe("Unlinked");
      expect(outcomes).toBe(0);
    }).pipe(Effect.provide(clientLayer(http, missingLinks)));
  }),
);

it.effect("a delayed old-session 404 cannot evict the new cached session", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let opens = 0;
    let calls = 0;
    const seen: Array<string | undefined> = [];
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON request");
        const body = JSON.parse(new TextDecoder().decode(request.body.body));
        if (body.method === "initialize")
          return HttpClientResponse.fromWeb(request, initialization(body.id, `session-${++opens}`));
        if (body.method === "notifications/initialized")
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
        const callNumber = ++calls;
        seen.push(request.headers["mcp-session-id"]);
        if (callNumber === 2) {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
        }
        return HttpClientResponse.fromWeb(
          request,
          callNumber === 2 || callNumber === 3
            ? new Response(null, { status: 404 })
            : Response.json({
                jsonrpc: "2.0",
                id: body.id,
                result: { content: [{ type: "text", text: '{"ok":true}' }] },
              }),
        );
      }),
    );
    yield* Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      yield* client.call(input);
      const delayed = yield* client.call(input).pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(started);
      expect((yield* client.call(input).pipe(Effect.result))._tag).toBe("Failure");
      yield* client.call(input);
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(delayed))._tag).toBe("Failure");
      yield* client.call(input);
      expect(opens).toBe(2);
      expect(seen).toEqual(["session-1", "session-1", "session-1", "session-2", "session-2"]);
    }).pipe(
      Effect.provide(
        PeerMcpClient.layer.pipe(
          Layer.provide(links),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
          Layer.provide(layerCallingEnvironment),
        ),
      ),
    );
  }),
);

it.effect.each(["wrong initialize ID", "wrong protocol version", "notification refused"] as const)(
  "does not dispatch a tool after %s",
  (scenario) => {
    let toolCalls = 0;
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON request");
        const body = JSON.parse(new TextDecoder().decode(request.body.body));
        if (body.method === "initialize")
          return HttpClientResponse.fromWeb(
            request,
            scenario === "wrong protocol version"
              ? Response.json(
                  {
                    jsonrpc: "2.0",
                    id: body.id,
                    result: {
                      protocolVersion: "invalid",
                      capabilities: {},
                      serverInfo: { name: "test", version: "1" },
                    },
                  },
                  { headers: { "mcp-session-id": "s" } },
                )
              : initialization(scenario === "wrong initialize ID" ? "wrong" : body.id, "s"),
          );
        if (body.method === "notifications/initialized")
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 403 }));
        toolCalls++;
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: '{"ok":true}' }] },
          }),
        );
      }),
    );
    return Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      expect((yield* client.call(input).pipe(Effect.result))._tag).toBe("Failure");
      expect(toolCalls).toBe(0);
    }).pipe(
      Effect.provide(
        PeerMcpClient.layer.pipe(
          Layer.provide(links),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
          Layer.provide(layerCallingEnvironment),
        ),
      ),
    );
  },
);

it.effect("preserves typed refusals in JSON-RPC error.data", () => {
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON request");
      const body = JSON.parse(new TextDecoder().decode(request.body.body));
      return HttpClientResponse.fromWeb(
        request,
        body.method === "initialize"
          ? initialization(body.id, "s")
          : body.method === "notifications/initialized"
            ? new Response(null, { status: 202 })
            : Response.json({
                jsonrpc: "2.0",
                id: body.id,
                error: {
                  code: -32000,
                  message: "RPC wrapper",
                  data: { code: "capability_denied", message: "Denied by peer" },
                },
              }),
      );
    }),
  );
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* client.call(input).pipe(Effect.flip);
    expect(failure.code).toBe("capability_denied");
    expect(failure.message).toBe("Denied by peer");
  }).pipe(
    Effect.provide(
      PeerMcpClient.layer.pipe(
        Layer.provide(links),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
        Layer.provide(layerCallingEnvironment),
      ),
    ),
  );
});

it.effect.each(["execute", "body"] as const)(
  "bounds a stalled %s, cancels local work, and never replays an uncertain mutation",
  (stage) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      let calls = 0;
      let cancelled = 0;
      const stalled = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            cancelled++;
          }),
        ),
      );
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON request");
          const body = JSON.parse(new TextDecoder().decode(request.body.body));
          if (body.method === "initialize")
            return HttpClientResponse.fromWeb(request, initialization(body.id, "s"));
          if (body.method === "notifications/initialized")
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
          calls++;
          const response = HttpClientResponse.fromWeb(
            request,
            Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: '{"ok":true}' }] },
            }),
          );
          if (calls > 1) return response;
          if (stage === "execute") return yield* stalled;
          return Object.defineProperty(response, "text", { value: stalled });
        }),
      );
      yield* Effect.gen(function* () {
        const client = yield* PeerMcpClient.PeerMcpClient;
        const first = yield* client.call(input).pipe(
          Effect.result,
          Effect.tap(() => Deferred.succeed(done, undefined)),
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust("60 seconds");
        expect(yield* Deferred.isDone(done)).toBe(true);
        const result = yield* Fiber.join(first);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.code).toBe("orchestration_error");
          expect(result.failure.message).toContain("not replayed");
          expect(result.failure.message).toContain("Reconcile");
          expect(result.failure.deliveryDisposition).toBeUndefined();
        }
        expect(cancelled).toBe(1);
        expect(calls).toBe(1);
        expect(yield* client.call(input)).toEqual({ ok: true });
        expect(calls).toBe(2);
      }).pipe(
        Effect.provide(
          PeerMcpClient.layer.pipe(
            Layer.provide(links),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
            Layer.provide(layerCallingEnvironment),
          ),
        ),
      );
    }),
);

it.effect.each(["interrupt", "deadline"] as const)(
  "%s releases saturated peer monitoring permits and allows a later call",
  (release) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const recovered = yield* Deferred.make<void>();
      let calls = 0;
      const stalledSignals: Array<AbortSignal> = [];
      const http = HttpClient.make((request, _url, signal) =>
        Effect.gen(function* () {
          if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON request");
          const body = JSON.parse(new TextDecoder().decode(request.body.body));
          if (body.method === "initialize")
            return HttpClientResponse.fromWeb(request, initialization(body.id, "s"));
          if (body.method === "notifications/initialized")
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
          const response = HttpClientResponse.fromWeb(
            request,
            Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: '{"ok":true}' }] },
            }),
          );
          calls++;
          if (calls > 4) return response;
          stalledSignals.push(signal);
          return Object.defineProperty(response, "text", {
            value: Effect.gen(function* () {
              if (calls === 4) yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }),
          });
        }),
      );
      yield* Effect.gen(function* () {
        const client = yield* PeerMcpClient.PeerMcpClient;
        const monitor = yield* PeerMonitor.make;
        const blocked = yield* Effect.forEach([0, 1, 2, 3], () =>
          monitor(input.environmentId, client.call(input)).pipe(Effect.result, Effect.forkChild),
        );
        yield* Deferred.await(started);
        const later = yield* monitor(input.environmentId, client.call(input)).pipe(
          Effect.tap(() => Deferred.succeed(recovered, undefined)),
          Effect.forkChild,
        );
        expect(calls).toBe(4);
        if (release === "interrupt") yield* Fiber.interrupt(blocked[0]!);
        else yield* TestClock.adjust("2 minutes");
        yield* Deferred.await(recovered);
        expect(yield* Fiber.join(later)).toEqual({ ok: true });
        expect(calls).toBe(5);
        expect(stalledSignals[0]?.aborted).toBe(true);
        yield* Effect.forEach(blocked, Fiber.interrupt);
        expect(stalledSignals.every((signal) => signal.aborted)).toBe(true);
      }).pipe(
        Effect.provide(
          PeerMcpClient.layer.pipe(
            Layer.provide(links),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
            Layer.provide(layerCallingEnvironment),
          ),
        ),
      );
    }),
);

it.effect("allows a supported 50-second remote wait plus body-read margin", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON request");
        const body = JSON.parse(new TextDecoder().decode(request.body.body));
        if (body.method === "initialize")
          return HttpClientResponse.fromWeb(request, initialization(body.id, "s"));
        if (body.method === "notifications/initialized")
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
        yield* Deferred.succeed(started, undefined);
        yield* Effect.sleep("50 seconds");
        const response = HttpClientResponse.fromWeb(
          request,
          Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: '{"ok":true}' }] },
          }),
        );
        const text = response.text;
        return Object.defineProperty(response, "text", {
          value: Effect.sleep("5 seconds").pipe(Effect.andThen(text)),
        });
      }),
    );
    yield* Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      const waiting = yield* client
        .call({ ...input, tool: "wait_for_thread", arguments: { timeoutMs: 50_000 } })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("55 seconds");
      expect(yield* Fiber.join(waiting)).toEqual({ ok: true });
    }).pipe(
      Effect.provide(
        PeerMcpClient.layer.pipe(
          Layer.provide(links),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
          Layer.provide(layerCallingEnvironment),
        ),
      ),
    );
  }),
);

const box = EnvironmentId.make("environment-box");
const boxThread = ThreadId.make("thread:box");
const boxRun = RunId.make("run:box");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-laptop"),
  requestNamespace: "source-session",
  issuedAt: 1,
  capabilities: new Set(["orchestration"]),
  client: undefined,
  thread: {
    threadId: ThreadId.make("thread:source"),
    providerSessionId: "source-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
};

/** A linked machine whose MCP sessions, like the real one's, end with its process. */
const makeBox = (options?: {
  readonly dispatcherSlotVersion?: string | undefined;
  readonly scheduledTaskGateScripts?: boolean;
  readonly remoteAdmissionObservationVersion?: string | undefined;
  readonly originDelivery?: Layer.Layer<OriginDelivery.OriginDelivery>;
}) => {
  let generation = "generation-1";
  let version: string | undefined = REMOTE_TASK_NAMED_SETTLEMENT_VERSION;
  let dispatcherSlotVersion: string | undefined =
    options && "dispatcherSlotVersion" in options
      ? options.dispatcherSlotVersion
      : DISPATCHER_SLOT_VERSION;
  let scheduledTaskGateScripts = options?.scheduledTaskGateScripts ?? false;
  let remoteAdmissionObservationVersion = options?.remoteAdmissionObservationVersion;
  let reachable = true;
  let process = 1;
  let opened = 0;
  const calls: Array<{ readonly tool: string; readonly arguments: Record<string, unknown> }> = [];
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON request");
      const body = JSON.parse(new TextDecoder().decode(request.body.body));
      const reply = (response: Response) => HttpClientResponse.fromWeb(request, response);
      if (!reachable) return reply(new Response(null, { status: 502 }));
      if (body.method === "initialize") {
        return reply(
          Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                serverInfo: { name: "box", version: "1" },
              },
            },
            { headers: { "mcp-session-id": `${process}:${++opened}` } },
          ),
        );
      }
      if (body.method === "notifications/initialized")
        return reply(new Response(null, { status: 202 }));
      if (!request.headers["mcp-session-id"]?.startsWith(`${process}:`))
        return reply(new Response(null, { status: 404 }));
      calls.push({ tool: body.params.name, arguments: body.params.arguments });
      const structuredContent =
        body.params.name === "orchestrator_capabilities"
          ? {
              ...legacyCapabilities,
              features: {
                ...legacyCapabilities.features,
                ...(dispatcherSlotVersion === undefined ? {} : { dispatcherSlotVersion }),
                ...(scheduledTaskGateScripts ? { scheduledTaskGateScripts: true } : {}),
                ...(remoteAdmissionObservationVersion === undefined
                  ? {}
                  : { remoteAdmissionObservationVersion }),
                ...(version === undefined ? {} : { remoteTaskNamedSettlementVersion: version }),
              },
            }
          : body.params.name === "t3_dispatcher_get"
            ? { status: "unbound" }
            : body.params.name === "schedule_task"
              ? { ok: true }
              : body.params.name === "t3_thread_launch"
                ? { threadId: boxThread }
                : { threadId: boxThread, runId: boxRun, status: "running", timedOut: true };
      return reply(
        Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [], structuredContent },
        }),
      );
    }),
  );
  const forwardingLayer =
    options?.originDelivery === undefined
      ? PeerForwarding.layer
      : PeerForwarding.layer.pipe(Layer.provide(options.originDelivery));
  const baseLayer = forwardingLayer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
        getThreadRecords: (threadId) =>
          Effect.succeed({
            thread: liveThreadShell(threadId),
            runs: [],
            subagents: [],
            pendingRequests: [],
            checklists: [],
            artifacts: [],
            messages: [],
          } as never),
      }),
    ),
    Layer.provide(PeerMcpClient.layer),
    Layer.provide(
      Layer.mock(PeerLinks.PeerLinks)({
        disabled: undefined,
        resolve: () =>
          Effect.sync(
            () =>
              ({
                url: "https://box.invalid",
                token: `token:${generation}`,
                generation,
                link: {},
              }) as PeerLinks.ResolvedPeerLink,
          ),
        recordOutcome: () => Effect.void,
        currentGeneration: () => Effect.sync(() => generation).pipe(Effect.asSome),
      }),
    ),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(layerCallingEnvironment),
  );
  return {
    layer: baseLayer,
    calls,
    /** What each call asked for since the last look. */
    taken: () => calls.splice(0).map(({ tool }) => tool),
    restartAs: (next: string | undefined) => {
      process++;
      version = next;
    },
    setFeatures: (next: {
      readonly dispatcherSlotVersion?: string | undefined;
      readonly scheduledTaskGateScripts?: boolean;
      readonly remoteAdmissionObservationVersion?: string | undefined;
    }) => {
      if ("dispatcherSlotVersion" in next) dispatcherSlotVersion = next.dispatcherSlotVersion;
      if ("scheduledTaskGateScripts" in next)
        scheduledTaskGateScripts = next.scheduledTaskGateScripts ?? false;
      if ("remoteAdmissionObservationVersion" in next)
        remoteAdmissionObservationVersion = next.remoteAdmissionObservationVersion;
    },
    setReachable: (next: boolean) => {
      reachable = next;
    },
    relink: () => {
      generation = "generation-2";
    },
    generation: () => generation,
  };
};
type Box = ReturnType<typeof makeBox>;

/** One round of a delegated task's follower. */
const round = Effect.fn("round")(function* (peer: Box) {
  const forwarding = yield* PeerForwarding.PeerForwarding;
  return yield* forwarding.waitForThread(
    scope,
    box,
    {
      threadId: boxThread,
      runId: boxRun,
      timeoutMs: PeerForwarding.FORWARDED_WAIT_CHUNK_MS,
      untilDelegatedWorkSettled: true,
    },
    { namedSettlementOnly: true, expectedGeneration: peer.generation() },
  );
});
const CAPABILITIES = "orchestrator_capabilities";
const WAIT = "t3_thread_wait";

it.effect("a follower's round is one wait, with capabilities asked once per session", () => {
  const peer = makeBox();
  return Effect.gen(function* () {
    for (let index = 0; index < 4; index++) {
      expect(yield* round(peer)).toMatchObject({ timedOut: true });
    }
    const waits = peer.calls.filter(({ tool }) => tool === WAIT);
    expect(waits.map((call) => call.arguments.timeoutMs)).toEqual([45_000, 45_000, 45_000, 45_000]);
    expect(waits.every((call) => call.arguments.untilDelegatedWorkSettled === true)).toBe(true);
    expect(peer.taken()).toEqual([CAPABILITIES, WAIT, WAIT, WAIT, WAIT]);
  }).pipe(Effect.provide(peer.layer));
});

it.effect("a peer that comes back as an older version is asked again before the next wait", () => {
  const peer = makeBox();
  return Effect.gen(function* () {
    yield* round(peer);
    yield* round(peer);
    peer.taken();
    peer.restartAs(undefined);
    // The old session is refused, so no wait reaches the new process on the old answer.
    expect((yield* round(peer).pipe(Effect.flip)).message).toContain("lost the MCP session");
    expect(peer.taken()).toEqual([]);
    yield* round(peer);
    expect(peer.calls.at(-1)?.arguments.untilDelegatedWorkSettled).toBeUndefined();
    yield* round(peer);
    expect(peer.taken()).toEqual([CAPABILITIES, WAIT, WAIT]);
  }).pipe(Effect.provide(peer.layer));
});

it.effect("a lost connection and a renewed link each ask again", () => {
  const peer = makeBox();
  return Effect.gen(function* () {
    yield* round(peer);
    peer.taken();
    peer.setReachable(false);
    yield* round(peer).pipe(Effect.flip);
    peer.setReachable(true);
    yield* round(peer);
    expect(peer.taken()).toEqual([CAPABILITIES, WAIT]);
    peer.relink();
    yield* round(peer);
    yield* round(peer);
    expect(peer.taken()).toEqual([CAPABILITIES, WAIT, WAIT]);
  }).pipe(Effect.provide(peer.layer));
});

it("does not keep an answer that arrives after the session ended", () => {
  const answers = makeSessionAnswers();
  const late = answers.recorder(box, "generation-1");
  answers.forget(box);
  const current = answers.recorder(box, "generation-1");
  late("tool", "before the restart");
  expect(answers.read(box, "generation-1", "tool")).toBeUndefined();
  current("tool", "after the restart");
  expect(answers.read(box, "generation-1", "tool")).toEqual({ value: "after the restart" });
  expect(answers.read(box, "generation-2", "tool")).toBeUndefined();
});

it.effect(
  "reuseForSession without expectedGeneration reuses answers only on a live session and never caches unflagged calls",
  () =>
    Effect.gen(function* () {
      let generation: string | undefined = "generation-1";
      let process = 1;
      let opened = 0;
      let resolves = 0;
      let generationChecks = 0;
      const toolCalls: Array<string> = [];
      const dynamicLinks = Layer.mock(PeerLinks.PeerLinks)({
        resolve: () =>
          Effect.suspend(() => {
            resolves++;
            if (generation === undefined) {
              return Effect.fail(
                new PeerLinkError({ reason: "unknown_link", message: "Unlinked" }),
              );
            }
            return Effect.succeed({
              url: "https://peer.invalid",
              token: `token:${generation}`,
              generation,
              link: {},
            } as PeerLinks.ResolvedPeerLink);
          }),
        currentGeneration: () =>
          Effect.sync(() => {
            generationChecks++;
            return generation === undefined ? Option.none() : Option.some(generation);
          }),
        recordOutcome: () => Effect.void,
      });
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON request");
          const body = JSON.parse(new TextDecoder().decode(request.body.body));
          if (body.method === "initialize") {
            return HttpClientResponse.fromWeb(
              request,
              initialization(body.id, `${process}:${++opened}`),
            );
          }
          if (body.method === "notifications/initialized") {
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
          }
          if (!request.headers["mcp-session-id"]?.startsWith(`${process}:`)) {
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
          }
          toolCalls.push(body.params.name);
          return HttpClientResponse.fromWeb(request, successfulCall(body.id));
        }),
      );
      yield* Effect.gen(function* () {
        const client = yield* PeerMcpClient.PeerMcpClient;
        const capInput = { ...input, tool: "orchestrator_capabilities", arguments: {} };

        // Cold call with reuseForSession and no expectedGeneration opens session and caches answer.
        expect(yield* client.call({ ...capInput, reuseForSession: true })).toEqual({ ok: true });
        expect(resolves).toBe(1);
        expect(toolCalls).toEqual(["orchestrator_capabilities"]);

        // Second call with reuseForSession and no expectedGeneration hits live-session cache (0 resolve, 0 HTTP).
        expect(yield* client.call({ ...capInput, reuseForSession: true })).toEqual({ ok: true });
        expect(resolves).toBe(1);
        expect(toolCalls).toEqual(["orchestrator_capabilities"]);

        // Agent-invoked call without reuseForSession ALWAYS resolves and sends over HTTP;
        // warm sessionFor skips duplicate requireCurrent (1 check in retireObsolete, not 2).
        const checksBeforeWarm = generationChecks;
        expect(yield* client.call(capInput)).toEqual({ ok: true });
        expect(resolves).toBe(2);
        expect(toolCalls).toEqual(["orchestrator_capabilities", "orchestrator_capabilities"]);
        expect(generationChecks - checksBeforeWarm).toBe(1);

        // Peer restart causes 404 on a real tool call, evicting the live session and clearing cached answers.
        process++;
        expect((yield* client.call(input).pipe(Effect.flip)).message).toContain(
          "lost the MCP session",
        );
        const resolvesBeforeReprobe = resolves;
        expect(yield* client.call({ ...capInput, reuseForSession: true })).toEqual({ ok: true });
        expect(resolves).toBe(resolvesBeforeReprobe + 1);

        // Relinking rotates generation -> live session for new generation absent -> misses cache.
        generation = "generation-2";
        const resolvesBeforeRelink = resolves;
        expect(yield* client.call({ ...capInput, reuseForSession: true })).toEqual({ ok: true });
        expect(resolves).toBe(resolvesBeforeRelink + 1);

        // Unlinking returns Option.none -> never serves cached answer, fails via resolve.
        generation = undefined;
        expect(
          (yield* client.call({ ...capInput, reuseForSession: true }).pipe(Effect.flip)).message,
        ).toBe("Unlinked");
      }).pipe(Effect.provide(clientLayer(http, dynamicLinks)));
    }),
);

it.effect(
  "PeerForwarding.call reuses session-scoped capabilities for internal dispatcher probes while agent orchestrator_capabilities stays fresh",
  () => {
    const peer = makeBox();
    const dispatcherGet = Tool.make("t3_dispatcher_get", {
      parameters: Schema.Struct({}),
      success: Schema.Struct({ status: Schema.String }),
    }).annotate(Tool.Readonly, true);
    const agentCapabilities = Tool.make("orchestrator_capabilities", {
      parameters: Schema.Struct({}),
      success: Schema.Unknown,
    }).annotate(Tool.Readonly, true);
    return Effect.gen(function* () {
      const forwarding = yield* PeerForwarding.PeerForwarding;
      expect(yield* forwarding.call(scope, dispatcherGet, box, {})).toEqual({ status: "unbound" });
      expect(yield* forwarding.call(scope, dispatcherGet, box, {})).toEqual({ status: "unbound" });
      expect(peer.taken()).toEqual([CAPABILITIES, "t3_dispatcher_get", "t3_dispatcher_get"]);

      // Agent-invoked orchestrator_capabilities never reuses the session cache.
      yield* forwarding.call(scope, agentCapabilities, box, {});
      expect(peer.taken()).toEqual([CAPABILITIES]);
    }).pipe(Effect.provide(peer.layer));
  },
);

it.effect(
  "t3_thread_launch probes orchestrator_capabilities live before delivery.prepare and fails cleanly without writing durable state when the peer restarted or is unreachable",
  () => {
    let prepareCalls = 0;
    const originDelivery = Layer.mock(OriginDelivery.OriginDelivery)({
      isSending: () => false,
      recorded: () => Effect.undefined,
      prepare: () =>
        Effect.sync(() => {
          prepareCalls++;
          throw new Error("delivery.prepare should not run before live capabilities succeed");
        }),
    });
    const peer = makeBox({
      remoteAdmissionObservationVersion: REMOTE_ADMISSION_OBSERVATION_VERSION,
      originDelivery,
    });
    const dispatcherGet = Tool.make("t3_dispatcher_get", {
      parameters: Schema.Struct({}),
      success: Schema.Struct({ status: Schema.String }),
    }).annotate(Tool.Readonly, true);
    const threadLaunch = Tool.make("t3_thread_launch", {
      parameters: Schema.Struct({
        title: Schema.String,
        message: Schema.String,
        clientRequestId: Schema.String,
      }),
      success: Schema.Struct({ threadId: Schema.String }),
    }).annotate(Tool.Readonly, false);
    return Effect.gen(function* () {
      const forwarding = yield* PeerForwarding.PeerForwarding;

      // Prime the live session and session-scoped capabilities cache.
      expect(yield* forwarding.call(scope, dispatcherGet, box, {})).toEqual({ status: "unbound" });
      expect(peer.taken()).toEqual([CAPABILITIES, "t3_dispatcher_get"]);

      // Peer restarts on the same generation: launch must not use cached capabilities before delivery.prepare.
      peer.restartAs(REMOTE_TASK_NAMED_SETTLEMENT_VERSION);
      const afterRestart = yield* forwarding
        .call(scope, threadLaunch, box, {
          title: "Launch after restart",
          message: "Go",
          clientRequestId: "launch-restart-1",
        })
        .pipe(Effect.flip);
      expect(afterRestart.message).toContain("lost the MCP session");
      expect(prepareCalls).toBe(0);

      // Re-prime the new live session and cache, then make the peer unreachable.
      expect(yield* forwarding.call(scope, dispatcherGet, box, {})).toEqual({ status: "unbound" });
      expect(peer.taken()).toEqual([CAPABILITIES, "t3_dispatcher_get"]);
      peer.setReachable(false);
      const offline = yield* forwarding
        .call(scope, threadLaunch, box, {
          title: "Launch while offline",
          message: "Go",
          clientRequestId: "launch-offline-1",
        })
        .pipe(Effect.flip);
      expect(offline.code).toBe("orchestration_error");
      expect(prepareCalls).toBe(0);

      // Even when reachable with a warm cache, launch still sends a live orchestrator_capabilities probe.
      peer.setReachable(true);
      expect(yield* forwarding.call(scope, dispatcherGet, box, {})).toEqual({ status: "unbound" });
      expect(peer.taken()).toEqual([CAPABILITIES, "t3_dispatcher_get"]);
      const attempted = yield* forwarding
        .call(scope, threadLaunch, box, {
          title: "Launch live check",
          message: "Go",
          clientRequestId: "launch-live-1",
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(attempted)).toBe(true);
      expect(peer.taken()).toEqual([CAPABILITIES]);
      expect(prepareCalls).toBe(1);
    }).pipe(Effect.provide(peer.layer));
  },
);

it.effect(
  "PeerForwarding.call treats cached capabilities as a positive fast-path only and re-probes live after peer upgrade on the same generation",
  () => {
    const peer = makeBox({
      dispatcherSlotVersion: undefined,
      scheduledTaskGateScripts: false,
    });
    const dispatcherGet = Tool.make("t3_dispatcher_get", {
      parameters: Schema.Struct({}),
      success: Schema.Struct({ status: Schema.String }),
    }).annotate(Tool.Readonly, true);
    const scheduleTask = Tool.make("schedule_task", {
      parameters: Schema.Struct({
        prompt: Schema.String,
        gateScript: Schema.optional(Schema.NullOr(Schema.String)),
      }),
      success: Schema.Struct({ ok: Schema.Boolean }),
    }).annotate(Tool.Readonly, false);
    return Effect.gen(function* () {
      const forwarding = yield* PeerForwarding.PeerForwarding;

      // Old peer lacks both features and caches the negative capabilities answer on generation-1.
      expect((yield* forwarding.call(scope, dispatcherGet, box, {}).pipe(Effect.flip)).code).toBe(
        "capability_denied",
      );
      expect(
        (yield* forwarding
          .call(scope, scheduleTask, box, { prompt: "Check", gateScript: "./check.sh" })
          .pipe(Effect.flip)).code,
      ).toBe("capability_denied");
      peer.taken();

      // Same-session upgrade on generation-1: negative cached answer re-probes live and succeeds.
      peer.setFeatures({
        dispatcherSlotVersion: DISPATCHER_SLOT_VERSION,
        scheduledTaskGateScripts: true,
      });
      expect(yield* forwarding.call(scope, dispatcherGet, box, {})).toEqual({ status: "unbound" });
      expect(peer.taken()).toEqual([CAPABILITIES, "t3_dispatcher_get"]);
      expect(
        yield* forwarding.call(scope, scheduleTask, box, {
          prompt: "Check",
          gateScript: "./check.sh",
        }),
      ).toEqual({ ok: true });
      expect(peer.taken()).toEqual([CAPABILITIES, "schedule_task"]);

      // Process restart/upgrade on same generation-1 after negative cache must not deadlock on capability_denied.
      peer.restartAs(REMOTE_TASK_NAMED_SETTLEMENT_VERSION);
      peer.setFeatures({
        dispatcherSlotVersion: undefined,
        scheduledTaskGateScripts: false,
      });
      // Evict old session, then cache negative capabilities on the fresh session.
      yield* forwarding.call(scope, dispatcherGet, box, {}).pipe(Effect.flip);
      expect((yield* forwarding.call(scope, dispatcherGet, box, {}).pipe(Effect.flip)).code).toBe(
        "capability_denied",
      );
      peer.taken();

      // Upgrade peer via process restart on the SAME generation-1.
      peer.restartAs(REMOTE_TASK_NAMED_SETTLEMENT_VERSION);
      peer.setFeatures({
        dispatcherSlotVersion: DISPATCHER_SLOT_VERSION,
        scheduledTaskGateScripts: true,
      });
      // Live re-probe hits 404 (not permanent capability_denied), evicting dead session and stale cache.
      const evicted = yield* forwarding.call(scope, dispatcherGet, box, {}).pipe(Effect.flip);
      expect(evicted.message).toContain("lost the MCP session");
      // Next call opens a fresh session, caches the upgraded capabilities, and succeeds; subsequent call uses positive cache.
      expect(yield* forwarding.call(scope, dispatcherGet, box, {})).toEqual({ status: "unbound" });
      expect(yield* forwarding.call(scope, dispatcherGet, box, {})).toEqual({ status: "unbound" });
      expect(
        yield* forwarding.call(scope, scheduleTask, box, {
          prompt: "Check",
          gateScript: "./check.sh",
        }),
      ).toEqual({ ok: true });
      expect(peer.taken()).toEqual([
        CAPABILITIES,
        "t3_dispatcher_get",
        "t3_dispatcher_get",
        "schedule_task",
      ]);
    }).pipe(Effect.provide(peer.layer));
  },
);

it.effect(
  "reuseForSession with expectedGeneration rejects unlinked, relinked, or no-live-session peers instead of returning stale cached answers",
  () =>
    Effect.gen(function* () {
      let generation: string | undefined = "generation-1";
      let process = 1;
      let opened = 0;
      let resolves = 0;
      const toolCalls: Array<string> = [];
      const dynamicLinks = Layer.mock(PeerLinks.PeerLinks)({
        resolve: () =>
          Effect.suspend(() => {
            resolves++;
            if (generation === undefined) {
              return Effect.fail(
                new PeerLinkError({ reason: "unknown_link", message: "Unlinked" }),
              );
            }
            return Effect.succeed({
              url: "https://peer.invalid",
              token: `token:${generation}`,
              generation,
              link: {},
            } as PeerLinks.ResolvedPeerLink);
          }),
        currentGeneration: () =>
          Effect.sync(() => (generation === undefined ? Option.none() : Option.some(generation))),
        recordOutcome: () => Effect.void,
      });
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON request");
          const body = JSON.parse(new TextDecoder().decode(request.body.body));
          if (body.method === "initialize") {
            return HttpClientResponse.fromWeb(
              request,
              initialization(body.id, `${process}:${++opened}`),
            );
          }
          if (body.method === "notifications/initialized") {
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }));
          }
          if (!request.headers["mcp-session-id"]?.startsWith(`${process}:`)) {
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
          }
          toolCalls.push(body.params.name);
          return HttpClientResponse.fromWeb(request, successfulCall(body.id));
        }),
      );
      yield* Effect.gen(function* () {
        const client = yield* PeerMcpClient.PeerMcpClient;
        const capInput = {
          ...input,
          tool: "orchestrator_capabilities",
          arguments: {},
          expectedGeneration: "generation-1",
          reuseForSession: true as const,
        };

        // Cold call opens live session and caches answer; warm call with matching expectedGeneration hits cache.
        expect(yield* client.call(capInput)).toEqual({ ok: true });
        expect(yield* client.call(capInput)).toEqual({ ok: true });
        expect(resolves).toBe(1);
        expect(toolCalls).toEqual(["orchestrator_capabilities"]);

        // Relinking rotates generation -> expectedGeneration cache must not mask "The peer link changed".
        generation = "generation-2";
        expect((yield* client.call(capInput).pipe(Effect.flip)).message).toContain(
          "The peer link changed",
        );

        // Re-establish live session and cache on generation-2, then unlink -> must fail unknown_link ("Unlinked").
        const capGen2 = { ...capInput, expectedGeneration: "generation-2" };
        expect(yield* client.call(capGen2)).toEqual({ ok: true });
        const resolvesAfterGen2 = resolves;
        expect(yield* client.call(capGen2)).toEqual({ ok: true });
        expect(resolves).toBe(resolvesAfterGen2);

        generation = undefined;
        expect((yield* client.call(capGen2).pipe(Effect.flip)).message).toBe("Unlinked");

        // Re-establish live session on generation-2, then evict the live session via 404 -> no live session forces re-probe.
        generation = "generation-2";
        expect(yield* client.call(capGen2)).toEqual({ ok: true });
        process++;
        expect((yield* client.call(input).pipe(Effect.flip)).message).toContain(
          "lost the MCP session",
        );
        const resolvesBeforeReopen = resolves;
        expect(yield* client.call(capGen2)).toEqual({ ok: true });
        expect(resolves).toBe(resolvesBeforeReopen + 1);
      }).pipe(Effect.provide(clientLayer(http, dynamicLinks)));
    }),
);
