import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const Result = Schema.Struct({ modes: Schema.String });
const toolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Returns this request's mode limits.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("hold", {
    description: "Holds a tool request open.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("refuse", {
    description: "Refuses the call.",
    success: Result,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);

const hereDescriptor = descriptorOf("environment-a", "A");
const layerHere = Layer.succeed(
  ServerEnvironment.ServerEnvironment,
  ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(hereDescriptor.environmentId),
    getDescriptor: Effect.succeed(hereDescriptor),
  }),
);

const layerFixedPeerLink = (
  box: ReturnType<typeof descriptorOf>,
  overrides: Partial<PeerLinks.PeerLinks["Service"]> = {},
) =>
  Layer.succeed(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.of({
      enabled: Effect.succeed(true),
      link: () => Effect.die("unused"),
      linkUnlessLinked: () => Effect.die("unused"),
      describe: () => Effect.succeedNone,
      // Jones: every call checks that the link it resolved is still the current one.
      currentGeneration: () => Effect.succeedSome("fixture-generation"),
      list: Effect.succeed([]),
      names: Effect.succeed([]),
      get: () => Effect.succeedNone,
      unlink: () => Effect.die("unused"),
      resolve: () =>
        Effect.succeed({
          link: {
            environmentId: box.environmentId,
            label: box.label,
            urls: ["https://peer.example"],
            access: "auto",
            linkedAt: DateTime.makeUnsafe(0),
            expiresAt: DateTime.makeUnsafe(1),
            lastReachedAt: null,
            lastError: null,
          },
          url: "https://peer.example",
          token: "fixture",
          generation: "fixture-generation",
          capabilities: box.capabilities,
        }),
      recordOutcome: () => Effect.void,
      recordExpiry: () => Effect.void,
      ...overrides,
    }),
  );

/** One `probe` call to a linked peer at a remote address, answered by `http`. */
const probeThrough = Effect.fn(function* (
  http: HttpClient.HttpClient,
  links: Partial<PeerLinks.PeerLinks["Service"]> = {},
) {
  const box = descriptorOf("environment-box", "Box");
  const context = yield* Layer.build(
    PeerMcpClient.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, http),
          layerHere,
          layerFixedPeerLink(box, links),
        ),
      ),
    ),
  );
  return Context.get(context, PeerMcpClient.PeerMcpClient).call({
    environmentId: box.environmentId,
    tool: "probe",
    arguments: {},
    limits: { runtimeMode: "approval-required", interactionMode: "plan" },
    success: Result,
  });
});

/** The JSON-RPC answer to request `id`: an initialized session, or the probe's result. */
const answerTo = (id: number, method: "initialize" | "tools/call") =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    result:
      method === "initialize"
        ? {
            protocolVersion: "2025-06-18",
            capabilities: {},
            serverInfo: { name: "fixture", version: "1" },
          }
        : { content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }] },
  });

const refusal = new OrchestratorMcpFailure({
  code: "thread_not_found",
  message: "Thread thread-gone was not found.",
});

it.effect.each([false])(
  "reuses an initialized session before its first call finishes (cancelled: %s)",
  (cancelFirst) =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const modes = McpInvocationContext.McpInvocationContext.pipe(
          Effect.map((scope) => {
            const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
            return { modes: `${ceiling.runtimeMode}/${ceiling.interactionMode}` };
          }),
        );
        const handlers = McpToolAccess.toLayer(toolkit, {
          probe: McpToolAccess.reads(() => modes),
          refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
          hold: McpToolAccess.reads(() =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(modes),
            ),
          ),
        });
        const box = descriptorOf("environment-box", "Box");
        const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
        const context = yield* Layer.build(
          layerLinkingEnvironment(descriptorOf("environment-a", "A")),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        const client = Context.get(context, PeerMcpClient.PeerMcpClient);
        yield* linkTo(links, b);
        const held = yield* client
          .call({
            environmentId: box.environmentId,
            tool: "hold",
            arguments: {},
            limits: { runtimeMode: "full-access", interactionMode: "default" },
            success: Result,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        if (cancelFirst) yield* Fiber.interrupt(held);
        const before = (yield* Ref.get(b.bearers)).length;
        expect(
          yield* client.call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: { runtimeMode: "approval-required", interactionMode: "plan" },
            success: Result,
          }),
        ).toEqual({ modes: "approval-required/plan" });
        // One tool POST; no second initialize or initialized notification.
        expect((yield* Ref.get(b.bearers)).length - before).toBe(1);
        yield* Deferred.succeed(release, undefined);
        if (!cancelFirst) expect(yield* Fiber.join(held)).toEqual({ modes: "auto/default" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a link healthy when the peer refuses a call", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      const { generation } = yield* links.resolve(box.environmentId);
      yield* links.recordOutcome(box.environmentId, generation, { error: "earlier outage" });
      const refused = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "refuse",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: Result,
        })
        .pipe(Effect.flip);
      // The agent hears the peer's own refusal; the link answered, so it is not failing.
      expect(refused).toMatchObject({ code: refusal.code, message: refusal.message });
      const link = yield* links.get(box.environmentId);
      expect(link._tag === "Some" ? link.value.lastError : "missing").toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps the expiry the peer answers with, so a used link outlives its first 30 days", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      const linked = yield* linkTo(links, b);
      const day = 24 * 60 * 60 * 1000;
      const call = client.call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: Result,
      });
      const storedExpiry = links
        .get(box.environmentId)
        .pipe(
          Effect.map((link) => (Option.isSome(link) ? link.value.expiresAt.epochMilliseconds : 0)),
        );
      const expiryThere = b.linkedSessions.pipe(
        Effect.map((sessions) => sessions[0]?.expiresAt.epochMilliseconds),
      );
      const linkedAt = linked.linkedAt.epochMilliseconds;
      expect(yield* storedExpiry).toBe(linkedAt + 30 * day);

      yield* TestClock.adjust("20 days");
      yield* call;
      expect(yield* expiryThere).toBe(linkedAt + 50 * day);
      expect(yield* storedExpiry).toBe(linkedAt + 50 * day);

      yield* TestClock.adjust("20 days");
      expect(yield* call).toEqual({ modes: "" });
      expect(yield* storedExpiry).toBe(linkedAt + 70 * day);

      // Idle for the whole window, the link expires on both sides.
      yield* TestClock.adjust("30 days");
      expect((yield* call.pipe(Effect.flip)).code).toBe("capability_denied");
      expect((yield* links.list)[0]?.status).toBe("expired");
      expect(yield* b.linkedSessions).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "does not replay a possibly delivered call after 404 and renews only for a subsequent request",
  () =>
    Effect.gen(function* () {
      const sessionHeaders: Array<string | undefined> = [];
      const statuses = [200, 202, 404, 200, 202, 200, 200, 200];
      const outcomes: Array<{ readonly generation: string; readonly error: string | null }> = [];
      const expiries: Array<string> = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const index = sessionHeaders.length;
          sessionHeaders.push(request.headers["mcp-session-id"]);
          const status = statuses[index];
          if (status === undefined) throw new Error("Unexpected retry");
          const initialization = index === 0 || index === 3;
          const body =
            status === 202 || status === 404
              ? ""
              : index === 7
                ? "{}"
                : JSON.stringify({
                    jsonrpc: "2.0",
                    id: initialization ? (index === 0 ? 0 : 2) : index === 5 ? 3 : 4,
                    result: initialization
                      ? {
                          protocolVersion: "2025-06-18",
                          capabilities: {},
                          serverInfo: { name: "fixture", version: "1" },
                        }
                      : { content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }] },
                  });
          return HttpClientResponse.fromWeb(
            request,
            new Response(body, {
              status,
              headers:
                index === 0
                  ? {
                      "mcp-session-id": "old",
                      [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: "1970-01-02T00:00:00.000Z",
                    }
                  : index === 3
                    ? { "mcp-session-id": "renewed" }
                    : {},
            }),
          );
        }),
      );
      const box = descriptorOf("environment-box", "Box");
      const context = yield* Layer.build(
        PeerMcpClient.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerHere,
              Layer.succeed(HttpClient.HttpClient, http),
              layerFixedPeerLink(box, {
                recordOutcome: (_environmentId, generation, outcome) =>
                  Effect.sync(() => {
                    outcomes.push({ generation, error: outcome.error });
                  }),
                recordExpiry: (_environmentId, _generation, expiresAt) =>
                  Effect.sync(() => void expiries.push(DateTime.formatIso(expiresAt))),
              }),
            ),
          ),
        ),
      );
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      const failed = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: Result,
        })
        .pipe(Effect.flip);
      expect(failed.code).toBe("orchestration_error");
      expect(failed.message).toContain("not replayed");
      expect(failed.message).toContain("Reconcile its outcome");
      // Initialization, notification, and exactly one possibly applied tools/call POST.
      expect(sessionHeaders).toEqual([undefined, "old", "old"]);
      for (let call = 0; call < 2; call++) {
        expect(
          yield* client.call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: { runtimeMode: "approval-required", interactionMode: "plan" },
            success: Result,
          }),
        ).toEqual({ modes: "approval-required/plan" });
      }
      // An answer with neither a result nor an error is the link's problem, not the call's.
      const empty = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: Result,
        })
        .pipe(Effect.flip);
      expect(empty.message).toBe("The linked environment answered in an unexpected shape.");
      // The lost session and the empty answer mark the link failing for the generation the
      // call resolved; each answered call clears it.
      expect(outcomes).toEqual([
        { generation: "fixture-generation", error: failed.message },
        { generation: "fixture-generation", error: null },
        { generation: "fixture-generation", error: null },
        { generation: "fixture-generation", error: empty.message },
      ]);
      // Only the handshake answered with an expiry, and it is kept.
      expect(expiries).toEqual(["1970-01-02T00:00:00.000Z"]);
      expect(sessionHeaders).toEqual([
        undefined,
        "old",
        "old",
        undefined,
        "renewed",
        "renewed",
        "renewed",
        "renewed",
      ]);
    }).pipe(Effect.scoped),
);

it.effect("bounds the session handshake, not a tool call that waits longer", () =>
  Effect.gen(function* () {
    const arrived = yield* Queue.unbounded<number>();
    const answer = yield* Deferred.make<void>();
    let requests = 0;
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const index = requests++;
        yield* Queue.offer(arrived, index);
        // The first initialize, then the next initialized notification, never answer;
        // the third session's tool call answers late.
        if (index === 0 || index === 2) return yield* Effect.never;
        if (index === 5) yield* Deferred.await(answer);
        // Each request with an id gets one from the client's counter: the first two
        // sessions' initializes take 0 and 1, the third's 2, and its tool call 3.
        const body =
          index === 1
            ? answerTo(1, "initialize")
            : index === 3
              ? answerTo(2, "initialize")
              : index === 5
                ? answerTo(3, "tools/call")
                : "";
        return HttpClientResponse.fromWeb(
          request,
          new Response(body, {
            status: index === 4 ? 202 : 200,
            headers: { "mcp-session-id": "session" },
          }),
        );
      }),
    );
    const probe = yield* probeThrough(http);

    for (const requestsBeforeStall of [1, 2]) {
      const stalled = yield* probe.pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.takeN(arrived, requestsBeforeStall);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(stalled)).toMatchObject({
        code: "orchestration_error",
        message: expect.stringMatching(
          /did not start a session.*The call did not run there\..*Retry once in a moment/,
        ),
      });
    }

    const waiting = yield* Effect.forkScoped(probe);
    yield* Queue.takeN(arrived, 3);
    // Five times the handshake bound. A tool call keeps the transport's 60-second
    // per-request deadline (PeerMcpSessions.test.ts), so the wait stays inside it, as the
    // longest supported remote wait does.
    yield* TestClock.adjust(Duration.seconds(50));
    yield* Deferred.succeed(answer, undefined);
    expect(yield* Fiber.join(waiting)).toEqual({ modes: "approval-required/plan" });
  }),
);

/** Answers each request in order with a status, or drops the connection for "drop". */
const answering = (answers: ReadonlyArray<number | "drop">) => {
  let requests = 0;
  return HttpClient.make((request) => {
    const answer = answers[requests++];
    if (answer === undefined) return Effect.die("Unexpected retry");
    return answer === "drop"
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "ECONNRESET" }),
          }),
        )
      : Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(answer === 200 ? answerTo(0, "initialize") : "", {
              status: answer,
              headers: { "mcp-session-id": "session" },
            }),
          ),
        );
  });
};

it.effect.each([
  {
    name: "a peer no address answers as",
    answers: [],
    silent: true,
    says: [
      /^Box did not answer at https:\/\/peer\.example, https:\/\/box\.example\. /,
      /the call did not run there/,
      /Retrying right away rarely helps/,
    ],
  },
  {
    name: "a session that never starts",
    answers: ["drop"],
    says: [/did not start a session/, /The call did not run there/, /Retry once/],
  },
  {
    name: "a gateway error before the session starts",
    answers: [502],
    says: [/answered HTTP 502 instead of T3 Code/, /The call did not run there/, /Retry once/],
  },
  {
    name: "a reply lost after the tool request left",
    answers: [200, 202, "drop"],
    says: [/dropped before its reply arrived/, /may still have run there/, /Retry a read once/],
  },
  {
    name: "a tunnel timeout on the tool request",
    answers: [200, 202, 524],
    says: [/answered HTTP 524 instead of T3 Code/, /may still have run there/, /Retry a read once/],
  },
] as const)("tells the agent what failed and whether to retry: $name", (failure) =>
  Effect.gen(function* () {
    const outcomes: Array<{ generation: string; error: string | null }> = [];
    const probe = yield* probeThrough(answering(failure.answers), {
      recordOutcome: (_environmentId, generation, outcome) =>
        Effect.sync(() => {
          outcomes.push({ generation, error: outcome.error });
        }),
      ...("silent" in failure
        ? {
            resolve: () =>
              Effect.fail(
                PeerLinks.LinkedPeerSilent.at({
                  label: "Box",
                  urls: ["https://peer.example", "https://box.example"],
                }),
              ),
          }
        : {}),
    });
    const failed = yield* Effect.flip(probe);
    // Still the code RemoteDelegation follows again, unlike a revoked or expired link.
    expect(failed.code).toBe("orchestration_error");
    for (const said of failure.says) expect(failed.message).toMatch(said);
    // A user is shown the same failure without the last pattern, the advice to the agent.
    const diagnosis = PeerMcpClient.isPeerTransportFailure(failed) ? failed.diagnosis : "";
    for (const said of failure.says.slice(0, -1)) expect(diagnosis).toMatch(said);
    expect(diagnosis).not.toMatch(failure.says.at(-1)!);
    // Jones: resolved transport failures record a generation-fenced link outcome so route preference resets;
    // silent unreachable failures fail before resolution and record nothing.
    expect(outcomes).toEqual(
      "silent" in failure ? [] : [{ generation: "fixture-generation", error: failed.message }],
    );
  }),
);
