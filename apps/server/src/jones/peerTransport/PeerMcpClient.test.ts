/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { INSTALL_STATUS_TOOL } from "@t3tools/contracts/jones/jonesUpdateDiagnostics";
import type { LinkedRequestContext } from "@t3tools/contracts/jones/remoteAdmission";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { readNewestOrRetry, refusesBeforePosition } from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { LINKED_MESSAGE_ORIGIN_HEADER, type LinkedMessageOrigin } from "./LinkedMessageOrigin.ts";
import {
  LINKED_REQUEST_CONTEXT_HEADER,
  PEER_REQUEST_HEADER_BUDGET,
  REQUEST_CONTEXT_MAX_SENT_CHARS,
  UNCONTROLLED_HEADER_ALLOWANCE,
  requestHeaderBytes,
} from "./LinkedRequestContext.ts";
import { layerCallingEnvironment } from "./CallingEnvironment.testkit.ts";

const input = {
  environmentId: EnvironmentId.make("peer-test"),
  tool: "mutate",
  arguments: { commandId: "stable-command" },
  limits: { runtimeMode: "auto", interactionMode: "default" } as const,
  success: Schema.Struct({ count: Schema.Number }),
};
const initialized = (id: unknown, sessionId: string) =>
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
    { headers: { "mcp-session-id": sessionId } },
  );
const answer = (id: unknown, result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
const content = (value: unknown) => [{ type: "text", text: JSON.stringify(value) }];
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
const fixture = (
  respond: (
    body: { id: unknown; method: string },
    request: HttpClientRequest.HttpClientRequest,
  ) => Response,
  options: {
    readonly token?: string;
    readonly sessionId?: string;
    readonly linkLayer?: typeof links;
    readonly onRequest?: (method: string) => void;
    readonly inspect?: (method: string, request: HttpClientRequest.HttpClientRequest) => void;
  } = {},
) => {
  let opens = 0;
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON request");
      const body = JSON.parse(new TextDecoder().decode(request.body.body));
      options.onRequest?.(body.method);
      options.inspect?.(body.method, request);
      const response =
        body.method === "initialize"
          ? initialized(body.id, options.sessionId ?? `session-${++opens}`)
          : body.method === "notifications/initialized"
            ? new Response(null, { status: 202 })
            : respond(body, request);
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
  return PeerMcpClient.layer.pipe(
    Layer.provide(
      options.linkLayer ??
        (options.token === undefined
          ? links
          : Layer.mock(PeerLinks.PeerLinks)({
              resolve: () =>
                Effect.succeed({
                  url: "https://peer.invalid",
                  token: options.token!,
                  generation: "generation-1",
                  link: {},
                } as PeerLinks.ResolvedPeerLink),
              recordOutcome: () => Effect.void,
              currentGeneration: () => Effect.succeedSome("generation-1"),
            })),
    ),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(layerCallingEnvironment),
  );
};

it.effect("reports a legacy peer rejecting a long origin on a linked call", () =>
  Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const error = yield* client
      .call({
        ...input,
        origin: {
          schemaVersion: "t3.linked-message-origin/v1",
          environmentId: "source",
          thread: { threadId: "t".repeat(300) },
        },
      })
      .pipe(Effect.flip);
    expect(error.message).toContain("Update both environments");
  }).pipe(
    Effect.provide(
      fixture(() => Response.json({ error: "invalid_linked_message_origin" }, { status: 400 })),
    ),
  ),
);

const requestContext: LinkedRequestContext = {
  schemaVersion: "t3.linked-request-context/v1",
  sentAt: "2026-10-26T12:34:56.789Z",
  thread: { threadId: "t".repeat(256), title: "界".repeat(120) },
  parent: { threadId: "親".repeat(256), title: "界".repeat(120), environmentId: "e".repeat(256) },
  project: {
    projectId: "項".repeat(256),
    title: "界".repeat(120),
    icon: { kind: "emoji", emoji: "🚀".repeat(16) },
  },
};

it.effect(
  "fits non-ASCII context within the whole header budget and preserves every existing header",
  () => {
    const calls: Array<Readonly<Record<string, string>>> = [];
    const origin: LinkedMessageOrigin = {
      schemaVersion: "t3.linked-message-origin/v1",
      environmentId: "e".repeat(256),
      thread: { threadId: "t".repeat(256), title: "界".repeat(512) },
    };
    const setupHeaders: Array<string | undefined> = [];
    return Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      yield* client.call({ ...input, origin });
      yield* client.call({ ...input, origin, context: requestContext });
      yield* client.call({ ...input, origin });
      const header = calls[1]![LINKED_REQUEST_CONTEXT_HEADER]!;
      expect(header).toBeDefined();
      expect(header.length).toBeLessThanOrEqual(REQUEST_CONTEXT_MAX_SENT_CHARS);
      const generatedNames = new Set(["content-type", "content-length", "b3", "traceparent"]);
      const controlled = Object.fromEntries(
        Object.entries(calls[1]!).filter(([name]) => !generatedNames.has(name)),
      );
      const generated = Object.fromEntries(
        Object.entries(calls[1]!).filter(([name]) => generatedNames.has(name)),
      );
      expect(requestHeaderBytes(controlled) + UNCONTROLLED_HEADER_ALLOWANCE).toBeLessThanOrEqual(
        PEER_REQUEST_HEADER_BUDGET,
      );
      expect(Object.keys(generated).sort()).toEqual([...generatedNames].sort());
      expect(requestHeaderBytes(generated)).toBeLessThan(UNCONTROLLED_HEADER_ALLOWANCE);
      expect(requestHeaderBytes(calls[1]!)).toBeLessThanOrEqual(PEER_REQUEST_HEADER_BUDGET);
      const decoded = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
      expect(decoded.schemaVersion).toBe(requestContext.schemaVersion);
      expect(decoded.sentAt).toBe(requestContext.sentAt);
      expect(decoded.project).toBeUndefined();
      expect(decoded.parent).toBeUndefined();
      const { [LINKED_REQUEST_CONTEXT_HEADER]: _context, ...existing } = calls[1]!;
      const withoutTrace = (headers: Readonly<Record<string, string>>) =>
        Object.fromEntries(
          Object.entries(headers).filter(([name]) => name !== "b3" && name !== "traceparent"),
        );
      expect(withoutTrace(existing)).toEqual(withoutTrace(calls[0]!));
      expect(withoutTrace(calls[2]!)).toEqual(withoutTrace(calls[0]!));
      for (const headers of calls) {
        expect(headers.b3).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-[01](?:-[0-9a-f]{16})?$/i);
        expect(headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/i);
      }
      expect(setupHeaders).toEqual([undefined, undefined]);
    }).pipe(
      Effect.provide(
        fixture(
          (body, request) => {
            calls.push(request.headers);
            return answer(body.id, { content: content({ count: 1 }) });
          },
          {
            token: "x".repeat(3500),
            inspect: (method, request) => {
              if (method !== "tools/call") {
                setupHeaders.push(request.headers[LINKED_REQUEST_CONTEXT_HEADER]);
              }
            },
          },
        ),
      ),
    );
  },
);

it.effect.each([6400, 6500, 9000])(
  "omits context when existing headers leave no usable room (token %s)",
  (tokenLength) => {
    let headers: Readonly<Record<string, string>> = {};
    return Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      yield* client.call({ ...input, context: requestContext });
      expect(headers[LINKED_REQUEST_CONTEXT_HEADER]).toBeUndefined();
      expect(headers.authorization).toBe(`Bearer ${"x".repeat(tokenLength)}`);
      expect(headers["mcp-session-id"]).toBe("s".repeat(500));
    }).pipe(
      Effect.provide(
        fixture(
          (body, request) => {
            headers = request.headers;
            return answer(body.id, { content: content({ count: 1 }) });
          },
          { token: "x".repeat(tokenLength), sessionId: "s".repeat(500) },
        ),
      ),
    );
  },
);

it.effect.each([404, 431, 500])("never replays without context after HTTP %s", (status) => {
  const calls: Array<string | undefined> = [];
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const result = yield* client.call({ ...input, context: requestContext }).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBeDefined();
  }).pipe(
    Effect.provide(
      fixture((_body, request) => {
        calls.push(request.headers[LINKED_REQUEST_CONTEXT_HEADER]);
        return new Response(null, { status });
      }),
    ),
  );
});

it.effect("adds context only to tools/call and never replays after a fetch failure", () => {
  const seen: Array<{ readonly method: string; readonly context: string | null }> = [];
  const fetch: typeof globalThis.fetch = async (_url, options) => {
    const payload = options?.body;
    if (typeof payload !== "string" && !(payload instanceof Uint8Array)) {
      throw new Error("Expected a synthetic JSON request body");
    }
    const body = JSON.parse(
      typeof payload === "string" ? payload : new TextDecoder().decode(payload),
    );
    seen.push({
      method: body.method,
      context: new Headers(options?.headers).get(LINKED_REQUEST_CONTEXT_HEADER),
    });
    if (body.method === "initialize") return initialized(body.id, "fetch-session");
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    throw new Error("Synthetic connection loss after dispatch");
  };
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const result = yield* client.call({ ...input, context: requestContext }).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(seen.map((entry) => entry.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
    ]);
    expect(seen[0]?.context).toBeNull();
    expect(seen[1]?.context).toBeNull();
    expect(seen[2]?.context).toBeTruthy();
    expect(seen[2]!.context!.length).toBeLessThanOrEqual(REQUEST_CONTEXT_MAX_SENT_CHARS);
  }).pipe(
    Effect.provide(
      PeerMcpClient.layer.pipe(
        Layer.provide(links),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(layerCallingEnvironment),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  );
});

const receiptFixture = (
  respond: Parameters<typeof fixture>[0],
  linkLayer = links,
  onRequest?: (method: string) => void,
) => fixture(respond, { linkLayer, ...(onRequest === undefined ? {} : { onRequest }) });

const receiptInput = {
  environmentId: input.environmentId,
  expectedGeneration: "generation-1",
  origin: {
    schemaVersion: "t3.linked-message-origin/v1",
    environmentId: "original-source",
    thread: { threadId: "original-caller", title: "Original caller" },
  } satisfies LinkedMessageOrigin,
  limits: input.limits,
  request: {
    threadId: ThreadId.make("original-destination-thread"),
    clientRequestId: "fwd:original-forwarded-send-key",
    requestDigest: "sha256:original-finalized-send-digest",
  },
  success: input.success,
};

it.effect("receipt lookup forwards only the exact captured identity without SEND", () => {
  const methods: Array<string> = [];
  const calls: Array<unknown> = [];
  const origins: Array<string | undefined> = [];
  const limits: Array<string | undefined> = [];
  const requestWithExtra = { ...receiptInput.request, unexpected: "must-not-forward" };
  return Effect.gen(function* () {
    // The unchanged production preimages deliberately fail this assertion, not collection.
    expect(typeof PeerMcpClient.lookupSendReceipt).toBe("function");
    const client = yield* PeerMcpClient.PeerMcpClient;
    expect(
      yield* PeerMcpClient.lookupSendReceipt(client, {
        ...receiptInput,
        request: requestWithExtra,
      }),
    ).toEqual({ count: 7 });
    expect(calls).toEqual([
      { name: "t3_thread_send_receipt_lookup", arguments: receiptInput.request },
    ]);
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(JSON.parse(Buffer.from(origins[0]!, "base64url").toString("utf8"))).toEqual(
      receiptInput.origin,
    );
    expect(limits).toEqual(["auto/default"]);
  }).pipe(
    Effect.provide(
      receiptFixture(
        (body, request) => {
          if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON request");
          const sent = JSON.parse(new TextDecoder().decode(request.body.body));
          calls.push(sent.params);
          origins.push(request.headers[LINKED_MESSAGE_ORIGIN_HEADER]);
          limits.push(request.headers["t3-mode-limit"]);
          return answer(body.id, { content: [], structuredContent: { count: 7 } });
        },
        links,
        (method) => methods.push(method),
      ),
    ),
  );
});

it.effect.each([
  { expectedGeneration: undefined },
  { expectedGeneration: "" },
  { expectedGeneration: "  " },
  { origin: undefined },
])("receipt lookup rejects an incomplete original capture before client effects: %j", (invalid) => {
  let calls = 0;
  const client: Pick<PeerMcpClient.PeerMcpClient["Service"], "call"> = {
    call: () => {
      calls++;
      return Effect.die("An incomplete capture must not invoke the client");
    },
  };
  return Effect.gen(function* () {
    const capture = { ...receiptInput };
    // Simulate malformed JavaScript input at the typed adapter boundary.
    Object.assign(capture, invalid);
    const failure = yield* PeerMcpClient.lookupSendReceipt(client, capture).pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
    expect(calls).toBe(0);
  });
});

it.effect.each(["during-resolution", "before-dispatch"] as const)(
  "receipt lookup refuses relinking %s without dispatching a lookup",
  (when) => {
    let checks = 0;
    const methods: Array<string> = [];
    const relinkingLinks = Layer.mock(PeerLinks.PeerLinks)({
      resolve: () =>
        Effect.succeed({
          url: "https://peer.invalid",
          token: "synthetic-token",
          generation: when === "during-resolution" ? "generation-2" : "generation-1",
          link: {},
        } as PeerLinks.ResolvedPeerLink),
      currentGeneration: () =>
        Effect.sync(() =>
          Option.some(
            when === "during-resolution" || ++checks >= 3 ? "generation-2" : "generation-1",
          ),
        ),
      recordOutcome: () => Effect.void,
    });
    return Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      const failure = yield* PeerMcpClient.lookupSendReceipt(client, receiptInput).pipe(
        Effect.flip,
      );
      expect(failure.code).toBe("invalid_request");
      expect(failure.message).toContain("not dispatched");
      expect(methods).toEqual(
        when === "during-resolution" ? [] : ["initialize", "notifications/initialized"],
      );
    }).pipe(
      Effect.provide(
        receiptFixture(
          (body) => answer(body.id, { content: [], structuredContent: { count: 1 } }),
          relinkingLinks,
          (method) => methods.push(method),
        ),
      ),
    );
  },
);

it.effect.each([
  "peer-refusal",
  "lost-session",
  "http-failure",
  "unsupported-tool",
  "malformed-result",
  "lost-body",
] as const)("receipt lookup preserves %s failure with one attempt and no fallback", (kind) => {
  const tools: Array<string> = [];
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* PeerMcpClient.lookupSendReceipt(client, receiptInput).pipe(Effect.flip);
    expect(failure._tag).toBe("OrchestratorMcpFailure");
    if (kind === "peer-refusal") {
      expect(failure.code).toBe("capability_denied");
      expect(failure.message).toBe("Exact original authorization unavailable");
    }
    expect(tools).toEqual(["t3_thread_send_receipt_lookup"]);
  }).pipe(
    Effect.provide(
      receiptFixture((body, request) => {
        if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON request");
        const sent = JSON.parse(new TextDecoder().decode(request.body.body));
        tools.push(sent.params.name);
        if (kind === "lost-session") return new Response(null, { status: 404 });
        if (kind === "http-failure") return new Response(null, { status: 503 });
        if (kind === "unsupported-tool")
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32601, message: "Unknown tool" },
          });
        if (kind === "lost-body")
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("Synthetic response loss"));
              },
            }),
          );
        if (kind === "peer-refusal")
          return answer(body.id, {
            content: [],
            isError: true,
            structuredContent: {
              code: "capability_denied",
              message: "Exact original authorization unavailable",
            },
          });
        return answer(body.id, { content: [], structuredContent: { count: "malformed" } });
      }),
    ),
  );
});

it.effect.each([
  { name: "omitted", expectedGeneration: undefined, refused: false },
  { name: "matching", expectedGeneration: "generation-1", refused: false },
  { name: "mismatched", expectedGeneration: "generation-0", refused: true },
])("$name captured generation gates all MCP HTTP effects", ({ expectedGeneration, refused }) => {
  const methods: Array<string> = [];
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const result = yield* client
      .call({ ...input, ...(expectedGeneration === undefined ? {} : { expectedGeneration }) })
      .pipe(Effect.result);
    if (refused) {
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.code).toBe("invalid_request");
        expect(result.failure.message).toContain("not dispatched");
      }
      expect(methods).toEqual([]);
    } else {
      expect(result).toMatchObject({ _tag: "Success", success: { count: 1 } });
      expect(methods).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    }
  }).pipe(
    Effect.provide(
      receiptFixture(
        (body) => answer(body.id, { content: content({ count: 1 }) }),
        links,
        (method) => methods.push(method),
      ),
    ),
  );
});

it.effect(
  "refuses an admitted generation replaced during resolution even when the new link is current",
  () => {
    let generation = "generation-1";
    const expectedGeneration = generation;
    let resolutions = 0;
    const methods: Array<string> = [];
    const replacingLinks = Layer.mock(PeerLinks.PeerLinks)({
      resolve: () =>
        Effect.sync(() => {
          resolutions++;
          generation = "generation-2";
          return {
            url: "https://replacement.invalid",
            token: "synthetic-replacement-token",
            generation,
            link: {},
          } as PeerLinks.ResolvedPeerLink;
        }),
      currentGeneration: () => Effect.sync(() => Option.some(generation)),
      recordOutcome: () => Effect.void,
    });
    return Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      const failure = yield* client.call({ ...input, expectedGeneration }).pipe(Effect.flip);
      expect(failure.code).toBe("invalid_request");
      expect(failure.message).toContain("not dispatched");
      expect(resolutions).toBe(1);
      expect(generation).toBe("generation-2");
      expect(methods).toEqual([]);
    }).pipe(
      Effect.provide(
        receiptFixture(
          (body) => answer(body.id, { content: content({ count: 1 }) }),
          replacingLinks,
          (method) => methods.push(method),
        ),
      ),
    );
  },
);

it.effect("a matching capture still refuses relinking immediately before tool dispatch", () => {
  let checks = 0;
  const methods: Array<string> = [];
  const relinkingLinks = Layer.mock(PeerLinks.PeerLinks)({
    resolve: () =>
      Effect.succeed({
        url: "https://peer.invalid",
        token: "synthetic-token",
        generation: "generation-1",
        link: {},
      } as PeerLinks.ResolvedPeerLink),
    currentGeneration: () =>
      Effect.sync(() => Option.some(++checks >= 3 ? "generation-2" : "generation-1")),
    recordOutcome: () => Effect.void,
  });
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* client
      .call({ ...input, expectedGeneration: "generation-1" })
      .pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
    expect(failure.message).toContain("not dispatched");
    expect(checks).toBe(3);
    expect(methods).toEqual(["initialize", "notifications/initialized"]);
  }).pipe(
    Effect.provide(
      receiptFixture(
        (body) => answer(body.id, { content: content({ count: 1 }) }),
        relinkingLinks,
        (method) => methods.push(method),
      ),
    ),
  );
});

it.effect(
  "carries a caller's origin per request and preserves it on explicit retry without leaking it",
  () => {
    const origin: LinkedMessageOrigin = {
      schemaVersion: "t3.linked-message-origin/v1",
      environmentId: "source",
      thread: { threadId: "sender", title: "Sender" },
    };
    const origins: Array<string | undefined> = [];
    const layer = fixture((body, request) => {
      origins.push(request.headers[LINKED_MESSAGE_ORIGIN_HEADER]);
      return origins.length === 1
        ? new Response(null, { status: 404 })
        : answer(body.id, { content: content({ count: 1 }) });
    });
    return Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      expect((yield* client.call({ ...input, origin }).pipe(Effect.result))._tag).toBe("Failure");
      expect(origins).toHaveLength(1);
      yield* client.call({ ...input, origin });
      yield* client.call(input);
      expect(JSON.parse(Buffer.from(origins[0]!, "base64url").toString("utf8"))).toEqual(origin);
      expect(origins[1]).toBe(origins[0]);
      expect(origins[2]).toBeUndefined();
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "does not replay a committed mutation after 404; only an explicit retry opens a new session",
  () => {
    let mutations = 0;
    const sessions: Array<string | undefined> = [];
    const layer = fixture((body, request) => {
      mutations++;
      sessions.push(request.headers["mcp-session-id"]);
      return mutations === 1
        ? new Response(null, { status: 404 })
        : answer(body.id, { content: content({ count: mutations }) });
    });
    return Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      const first = yield* client.call(input).pipe(Effect.result);
      expect(first._tag).toBe("Failure");
      expect(mutations).toBe(1);
      expect(yield* client.call(input)).toEqual({ count: 2 });
      expect(sessions).toEqual(["session-1", "session-2"]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("prefers structuredContent over the text fallback", () =>
  Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    expect(yield* client.call(input)).toEqual({ count: 3 });
  }).pipe(
    Effect.provide(
      fixture((body) =>
        answer(body.id, { content: content({ count: 1 }), structuredContent: { count: 3 } }),
      ),
    ),
  ),
);

it.effect("reads SSE events separately and ignores notifications and other response IDs", () =>
  Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    expect(yield* client.call(input)).toEqual({ count: 4 });
  }).pipe(
    Effect.provide(
      fixture(
        (body) =>
          new Response(
            [
              'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\r\n\r\n',
              'data: {"jsonrpc":"2.0","id":"other","result":{"content":[]}}\r\n\r\n',
              `event: message\r\ndata: {"jsonrpc":"2.0","id":${JSON.stringify(body.id)},\r\ndata: "result":{"content":[],"structuredContent":{"count":4}}}\r\n\r\n`,
            ].join(""),
            { headers: { "content-type": "text/event-stream" } },
          ),
      ),
    ),
  ),
);

it.effect.each([
  {
    name: "wrong response ID",
    envelope: { jsonrpc: "2.0", id: "wrong", result: { content: content({ count: 1 }) } },
  },
  {
    name: "wrong protocol",
    envelope: { jsonrpc: "1.0", id: 1, result: { content: content({ count: 1 }) } },
  },
  {
    name: "both result and error",
    envelope: {
      jsonrpc: "2.0",
      id: 1,
      result: { content: content({ count: 1 }) },
      error: { code: -1, message: "failure" },
    },
  },
  { name: "missing result and error", envelope: { jsonrpc: "2.0", id: 1 } },
] as const)("rejects $name", ({ envelope }) =>
  Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const result = yield* client.call(input).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure.code).toBe("orchestration_error");
  }).pipe(Effect.provide(fixture(() => Response.json(envelope)))),
);

it.effect("preserves the peer's typed failure from structuredContent", () =>
  Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* client.call(input).pipe(Effect.flip);
    expect(failure.code).toBe("capability_denied");
    expect(failure.message).toBe("Peer refused");
  }).pipe(
    Effect.provide(
      fixture((body) =>
        answer(body.id, {
          content: [{ type: "text", text: "fallback" }],
          structuredContent: { code: "capability_denied", message: "Peer refused" },
          isError: true,
        }),
      ),
    ),
  ),
);

it.effect("preserves the message from a peer's declared non-orchestrator tool failure", () =>
  Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* client.call(input).pipe(Effect.flip);
    expect(failure.code).toBe("orchestration_error");
    expect(failure.message).toBe("Setting sidebarButtons has an invalid value.");
  }).pipe(
    Effect.provide(
      fixture((body) =>
        answer(body.id, {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                _tag: "AgentSettingsError",
                code: "invalid_value",
                key: "sidebarButtons",
                message: "Setting sidebarButtons has an invalid value.",
              }),
            },
          ],
          isError: true,
        }),
      ),
    ),
  ),
);

it.effect.each(["JSON-RPC", "structuredContent", "text"] as const)(
  "preserves request_conflict from %s without replaying the mutation",
  (encoding) => {
    const refusal = {
      code: "request_conflict",
      message: "The request key is already bound to different content.",
    };
    let calls = 0;
    return Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      const failure = yield* client.call(input).pipe(Effect.flip);
      expect(failure.code).toBe(refusal.code);
      expect(failure.message).toBe(refusal.message);
      expect(calls).toBe(1);
    }).pipe(
      Effect.provide(
        fixture((body) => {
          calls++;
          return encoding === "JSON-RPC"
            ? Response.json({
                jsonrpc: "2.0",
                id: body.id,
                error: { code: -32000, message: "RPC wrapper", data: refusal },
              })
            : answer(
                body.id,
                encoding === "structuredContent"
                  ? {
                      content: [{ type: "text", text: "fallback" }],
                      structuredContent: refusal,
                      isError: true,
                    }
                  : { content: content(refusal), isError: true },
              );
        }),
      ),
    );
  },
);

it.effect.each([undefined, { code: "unrecognized_failure", message: "private detail" }])(
  "keeps an untyped RPC internal error uncertain without replay (data: %s)",
  (data) => {
    let calls = 0;
    return Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      const failure = yield* client.call(input).pipe(Effect.flip);
      expect(failure.code).toBe("orchestration_error");
      expect(failure.message).toBe(
        "The linked environment reported an unrecognized RPC error. The call was not replayed; its outcome remains uncertain.",
      );
      expect(calls).toBe(1);
    }).pipe(
      Effect.provide(
        fixture((body) => {
          calls++;
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32603, message: "private internal diagnostic".repeat(100), data },
          });
        }),
      ),
    );
  },
);

it.effect("disables fetch redirects before sending the bearer", () => {
  let redirectsFollowed = 0;
  const requestOptions: Array<RequestInit | undefined> = [];
  const fetch: typeof globalThis.fetch = async (_url, options) => {
    requestOptions.push(options);
    if (options?.redirect !== "manual") redirectsFollowed++;
    return new Response(null, {
      status: 307,
      headers: { location: "https://unverified.invalid/mcp" },
    });
  };
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const result = yield* client.call(input).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(redirectsFollowed).toBe(0);
    expect(requestOptions).toHaveLength(1);
  }).pipe(
    Effect.provide(
      PeerMcpClient.layer.pipe(
        Layer.provide(links),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(layerCallingEnvironment),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  );
});

it.effect.each(["JSON-RPC", "structuredContent", "text"] as const)(
  "preserves public remote admission metadata from %s without owner-only details",
  (encoding) => {
    const remoteAdmission = {
      id: "opaque-admission-id",
      bindingDigest: "a".repeat(64),
      status: "held",
    } as const;
    const refusal = {
      code: "remote_admission_pending",
      message: "Waiting for owner input.",
      remoteAdmission: { ...remoteAdmission, reason: "owner-only nested reason" },
      reason: "owner-only reason",
    };
    return Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      const failure = yield* client.call(input).pipe(Effect.flip);
      expect(failure.code).toBe("remote_admission_pending");
      expect(failure.message).toBe("Waiting for owner input.");
      expect(failure.remoteAdmission).toEqual(remoteAdmission);
      expect(failure).not.toHaveProperty("reason");
      expect(failure.remoteAdmission).not.toHaveProperty("reason");
    }).pipe(
      Effect.provide(
        fixture((body) =>
          encoding === "JSON-RPC"
            ? Response.json({
                jsonrpc: "2.0",
                id: body.id,
                error: { code: -32000, message: "RPC wrapper", data: refusal },
              })
            : answer(
                body.id,
                encoding === "structuredContent"
                  ? {
                      content: [{ type: "text", text: "fallback" }],
                      structuredContent: refusal,
                      isError: true,
                    }
                  : { content: content(refusal), isError: true },
              ),
        ),
      ),
    );
  },
);

const recordingLinks = (outcomes: Array<{ generation: string; error: string | null }>) =>
  Layer.mock(PeerLinks.PeerLinks)({
    resolve: () =>
      Effect.succeed({
        url: "https://peer.invalid",
        token: "synthetic-token",
        generation: "generation-1",
        link: {},
      } as PeerLinks.ResolvedPeerLink),
    recordOutcome: (_environmentId, generation, outcome) =>
      Effect.sync(() => {
        outcomes.push({ generation, error: outcome.error });
      }),
    currentGeneration: () => Effect.succeedSome("generation-1"),
  });

it.effect("normalizes the exact older server diagnostics tool refusal", () => {
  const outcomes: Array<{ generation: string; error: string | null }> = [];
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* client
      .call({ ...input, tool: INSTALL_STATUS_TOOL, recordLinkMetadata: false })
      .pipe(Effect.flip);
    expect(failure).toMatchObject({
      code: "invalid_request",
      message: `Unknown tool: ${INSTALL_STATUS_TOOL}`,
    });
    expect(outcomes).toEqual([]);
  }).pipe(
    Effect.provide(
      fixture(
        ({ id }) =>
          Response.json({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Tool '${INSTALL_STATUS_TOOL}' not found` },
          }),
        { linkLayer: recordingLinks(outcomes) },
      ),
    ),
  );
});

const heldAdmission = {
  code: "remote_admission_pending",
  message: "Waiting for owner input.",
  remoteAdmission: {
    id: "opaque-admission-id",
    bindingDigest: "a".repeat(64),
    status: "held",
  },
} as const;

it.effect.each([
  {
    name: "a typed JSON-RPC refusal",
    respond: (id: unknown) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "RPC wrapper", data: heldAdmission },
      }),
  },
  {
    name: "a typed structured refusal",
    respond: (id: unknown) =>
      answer(id, {
        content: [{ type: "text", text: "fallback" }],
        structuredContent: heldAdmission,
        isError: true,
      }),
  },
  {
    name: "a typed text refusal",
    respond: (id: unknown) => answer(id, { content: content(heldAdmission), isError: true }),
  },
  {
    name: "an untyped tool error",
    respond: (id: unknown) =>
      answer(id, { content: [{ type: "text", text: "plain refusal" }], isError: true }),
  },
])("keeps a link healthy when the peer answers with $name", ({ respond }) => {
  const outcomes: Array<{ generation: string; error: string | null }> = [];
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* client.call(input).pipe(Effect.flip);
    expect(failure._tag).toBe("OrchestratorMcpFailure");
    // The caller still hears the refusal, but the link records no failure.
    expect(outcomes).toEqual([{ generation: "generation-1", error: null }]);
  }).pipe(
    Effect.provide(fixture((body) => respond(body.id), { linkLayer: recordingLinks(outcomes) })),
  );
});

it.effect.each([
  {
    name: "an HTTP failure",
    respond: () => new Response(null, { status: 503 }),
    message: "The linked environment's address answered HTTP 503 instead of T3 Code.",
  },
  {
    name: "a revoked link",
    respond: () => new Response(null, { status: 401 }),
    message:
      "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
  },
  {
    name: "a lost session",
    respond: () => new Response(null, { status: 404 }),
    message: "The linked environment lost the MCP session (HTTP 404).",
  },
  {
    name: "a malformed result",
    respond: (id: unknown) => answer(id, { content: [], structuredContent: { count: "bad" } }),
    message:
      "The linked environment's answer did not match this version. Update both environments.",
  },
  {
    name: "an unrecognized RPC error",
    respond: (id: unknown) =>
      Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: "internal" } }),
    message: "The linked environment reported an unrecognized RPC error.",
  },
  {
    name: "neither a result nor an error",
    respond: (id: unknown) => Response.json({ jsonrpc: "2.0", id }),
    message: "The linked environment answered in an unexpected shape.",
  },
])("still marks a link failing when the peer answers with $name", ({ respond, message }) => {
  const outcomes: Array<{ generation: string; error: string | null }> = [];
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* client.call(input).pipe(Effect.flip);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.error).toContain(message);
    expect(outcomes[0]?.error).toBe(failure.message);
  }).pipe(
    Effect.provide(fixture((body) => respond(body.id), { linkLayer: recordingLinks(outcomes) })),
  );
});

const optionalAnswer = {
  ...input,
  success: Schema.Struct({
    count: Schema.Number,
    limits: Schema.optional(Schema.Struct({ used: Schema.optional(Schema.Number) })),
    note: Schema.optional(Schema.NullOr(Schema.String)),
  }),
};

it.effect.each([
  { name: "structured", result: (value: unknown) => ({ content: [], structuredContent: value }) },
  { name: "text", result: (value: unknown) => ({ content: content(value) }) },
])("reads null as a missing optional field in a $name answer", ({ result }) => {
  const outcomes: Array<{ generation: string; error: string | null }> = [];
  const answers = [
    { count: 1, limits: null, note: null },
    { count: 2, limits: { used: null } },
    { count: 3 },
  ];
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const first = yield* client.call(optionalAnswer);
    expect(first.limits).toBeUndefined();
    // A field that may really be null keeps its null.
    expect(first.note).toBeNull();
    expect((yield* client.call(optionalAnswer)).limits?.used).toBeUndefined();
    expect(yield* client.call(optionalAnswer)).toEqual({ count: 3 });
    expect(outcomes.map(({ error }) => error)).toEqual([null, null, null]);
  }).pipe(
    Effect.provide(
      fixture((body) => answer(body.id, result(answers.shift())), {
        linkLayer: recordingLinks(outcomes),
      }),
    ),
  );
});

it.effect("still refuses null for a required field", () =>
  Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* client.call(optionalAnswer).pipe(Effect.flip);
    expect(failure.message).toContain("did not match this version");
  }).pipe(
    Effect.provide(
      fixture((body) => answer(body.id, { content: [], structuredContent: { count: null } })),
    ),
  ),
);

it.effect("clears an earlier failure after a refused call, then after a success", () => {
  const outcomes: Array<{ generation: string; error: string | null }> = [];
  let calls = 0;
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    yield* client.call(input).pipe(Effect.flip);
    const ok = yield* client.call(input);
    expect(ok).toEqual({ count: 1 });
    expect(outcomes.map((outcome) => outcome.error)).toEqual([null, null]);
  }).pipe(
    Effect.provide(
      fixture(
        (body) =>
          ++calls === 1
            ? answer(body.id, { content: content(heldAdmission), isError: true })
            : answer(body.id, { content: [], structuredContent: { count: 1 } }),
        { linkLayer: recordingLinks(outcomes) },
      ),
    ),
  );
});

// Effect's MCP server words a parameter-schema rejection this way, before the tool's handler runs.
const schemaRefusal = `Invalid parameters for tool '${input.tool}': Expected either clientRequestId or both attemptId and observationKey, never mixed selectors`;

it.effect("reports a peer's parameter-schema refusal as invalid_request on a healthy link", () => {
  const outcomes: Array<{ generation: string; error: string | null }> = [];
  let calls = 0;
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* client.call(input).pipe(Effect.flip);
    // Nothing ran there, so the refusal is definite and keeps the peer's own words.
    expect(failure).toMatchObject({ code: "invalid_request", message: schemaRefusal });
    expect(calls).toBe(1);
    // The peer answered, so the link is healthy and only this call failed.
    expect(outcomes).toEqual([{ generation: "generation-1", error: null }]);
  }).pipe(
    Effect.provide(
      fixture(
        ({ id }) => {
          calls++;
          return Response.json({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: schemaRefusal },
          });
        },
        { linkLayer: recordingLinks(outcomes) },
      ),
    ),
  );
});

it.effect.each([
  // A handler that asked for client input had already started.
  "Client input is not supported by this MCP protocol",
  // A rejection of another tool's parameters does not describe this call.
  "Invalid parameters for tool 'other_tool': Expected string",
  `Invalid parameters for tool '${input.tool}'`,
])("keeps any other -32602 refusal uncertain and the link failing: %s", (message) => {
  const outcomes: Array<{ generation: string; error: string | null }> = [];
  let calls = 0;
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const failure = yield* client.call(input).pipe(Effect.flip);
    expect(failure.code).toBe("orchestration_error");
    expect(failure.message).toBe(
      "The linked environment reported an unrecognized RPC error. The call was not replayed; its outcome remains uncertain.",
    );
    expect(calls).toBe(1);
    expect(outcomes).toEqual([{ generation: "generation-1", error: failure.message }]);
  }).pipe(
    Effect.provide(
      fixture(
        ({ id }) => {
          calls++;
          return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message } });
        },
        { linkLayer: recordingLinks(outcomes) },
      ),
    ),
  );
});

it.effect("lets an older peer's beforePosition refusal fall back to its newest page", () => {
  const sent: Array<unknown> = [];
  const outcomes: Array<{ generation: string; error: string | null }> = [];
  return Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const read = (args: unknown) =>
      client.call({
        ...input,
        tool: "t3_thread_read",
        arguments: args as Record<string, unknown>,
      });
    const refused = yield* read({ limit: 5, beforePosition: 9 }).pipe(Effect.flip);
    expect(refusesBeforePosition(refused)).toBe(true);
    const page = yield* readNewestOrRetry(read, { limit: 5, beforePosition: 9 }, { limit: 5 });
    expect(page).toEqual({ count: 7 });
    expect(sent).toEqual([
      { limit: 5, beforePosition: 9 },
      { limit: 5, beforePosition: 9 },
      { limit: 5 },
    ]);
    expect(outcomes.map(({ error }) => error)).toEqual([null, null, null]);
  }).pipe(
    Effect.provide(
      fixture(
        (body) => {
          const { params } = body as unknown as {
            params: { arguments: Record<string, unknown> };
          };
          sent.push(params.arguments);
          return "beforePosition" in params.arguments
            ? Response.json({
                jsonrpc: "2.0",
                id: body.id,
                error: {
                  code: -32602,
                  message: `Invalid parameters for tool 't3_thread_read': Unknown argument "beforePosition". Accepted arguments: limit, view.`,
                },
              })
            : answer(body.id, { content: [], structuredContent: { count: 7 } });
        },
        { linkLayer: recordingLinks(outcomes) },
      ),
    ),
  );
});
