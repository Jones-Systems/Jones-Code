import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LinkedRequestContext } from "@t3tools/contracts/jones/remoteAdmission";
import type { OrchestrationV2LinkedSender } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { ProviderUsageLimitsToolkit } from "../mcp/providerUsageLimits/tools.ts";
import * as RemoteAdmissionProtocol from "../remoteAdmissionIntegration/protocolTools.ts";
import type { LinkedMessageOrigin } from "./LinkedMessageOrigin.ts";
import { isPeerTransportFailure } from "./PeerMcpTransport.ts";
import { canonicalJson, sortKeys } from "../testing/PinnedFixtures.testkit.ts";
import { layerCallingEnvironment } from "./CallingEnvironment.testkit.ts";

/**
 * Pinned peer MCP wire exchanges: what one environment's `PeerMcpTransport` sends to a linked
 * environment's `/mcp`, and what comes back. See fixtures/wire/PROVENANCE.md.
 */
export const WIRE_FIXTURE_SCHEMA = "jones.peer-mcp-wire/v1";
export const PROVENANCE_FILE = "PROVENANCE.md";
export const FIXTURE_EXTENSION = ".ndjson";

/** The link every fixture uses. The token is synthetic: no fixture carries a real credential. */
export const PEER = {
  environmentId: EnvironmentId.make("peer-wire-receiver"),
  origin: "https://peer.invalid",
  token: "synthetic-peer-link-token",
  generation: "generation-1",
} as const;

const Json = Schema.Unknown;
const Headers = Schema.Record(Schema.String, Schema.String);
const Limits = Schema.Struct({
  runtimeMode: Schema.Literals(["approval-required", "auto-accept-edits", "auto", "full-access"]),
  interactionMode: Schema.Literals(["plan", "default"]),
});
const HandlerOutcome = Schema.Union([
  Schema.Struct({ success: Json }),
  Schema.Struct({ failure: Schema.Record(Schema.String, Json) }),
]);
export type HandlerOutcome = typeof HandlerOutcome.Type;

const FixtureLine = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("fixture"),
    schema: Schema.Literal(WIRE_FIXTURE_SCHEMA),
    name: Schema.String,
    summary: Schema.String,
    /** Tools the receiver registers; an older receiver lacks some. */
    receiverTools: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("call"),
    call: Schema.Int,
    note: Schema.String,
    /** `lookupSendReceipt` is the transport's exact SEND receipt read; `call` is any other. */
    via: Schema.Literals(["call", "lookupSendReceipt"]),
    tool: Schema.String,
    arguments: Schema.Record(Schema.String, Json),
    limits: Limits,
    expectedGeneration: Schema.optionalKey(Schema.String),
    origin: Schema.optionalKey(Json),
    sender: Schema.optionalKey(Json),
    context: Schema.optionalKey(Json),
  }),
  Schema.Struct({
    kind: Schema.Literal("request"),
    call: Schema.Int,
    method: Schema.Literal("POST"),
    url: Schema.String,
    headers: Headers,
    body: Json,
  }),
  Schema.Struct({
    kind: Schema.Literal("response"),
    call: Schema.Int,
    /** `receiver`: the real `/mcp` answered. `synthetic`: a proxy, older peer or lost connection. */
    source: Schema.Literals(["receiver", "synthetic"]),
    status: Schema.optionalKey(Schema.Int),
    headers: Schema.optionalKey(Headers),
    /** Parsed JSON body; `text` holds any other body, including an empty one. */
    body: Schema.optionalKey(Json),
    text: Schema.optionalKey(Schema.String),
    /** The connection failed before any reply: nothing arrived. */
    transportError: Schema.optionalKey(Schema.Literal("connection_lost")),
    /** What the receiver's scripted handler returned for this call. */
    handler: Schema.optionalKey(HandlerOutcome),
  }),
  Schema.Struct({
    kind: Schema.Literal("outcome"),
    call: Schema.Int,
    /** The decoded result, encoded again with the caller's success schema. */
    success: Schema.optionalKey(Json),
    failure: Schema.optionalKey(
      Schema.Struct({
        code: Schema.String,
        message: Schema.String,
        deliveryDisposition: Schema.optionalKey(Schema.String),
        remoteAdmission: Schema.optionalKey(Json),
        /** The peer could not be reached or did not answer, as opposed to refusing. */
        transport: Schema.Boolean,
      }),
    ),
    /** What the call reported for the link: `ok`, `failed`, or `none` when it reported nothing. */
    link: Schema.Literals(["ok", "failed", "none"]),
  }),
]);
export type FixtureLine = typeof FixtureLine.Type;
type LineOf<K extends FixtureLine["kind"]> = Extract<FixtureLine, { kind: K }>;
export type CallLine = LineOf<"call">;
export type RequestLine = LineOf<"request">;
export type ResponseLine = LineOf<"response">;
export type OutcomeLine = LineOf<"outcome">;
export type HeaderLine = LineOf<"fixture">;

const decodeLine = Schema.decodeUnknownSync(FixtureLine);
const encodeLine = Schema.encodeSync(FixtureLine);

export interface Fixture {
  readonly header: HeaderLine;
  readonly lines: ReadonlyArray<FixtureLine>;
}

export const renderFixture = (lines: ReadonlyArray<FixtureLine>): string =>
  lines.map((line) => `${canonicalJson(encodeLine(line))}\n`).join("");

/** Parses one fixture and refuses any byte that is not its canonical form. */
export const parseFixture = (name: string, text: string): Fixture => {
  if (!text.endsWith("\n")) throw new Error(`${name}: must end with a newline`);
  const lines = text
    .slice(0, -1)
    .split("\n")
    .map((raw, index) => {
      const value: unknown = JSON.parse(raw);
      if (canonicalJson(value) !== raw)
        throw new Error(`${name}:${index + 1}: not compact sorted-key JSON`);
      return decodeLine(value);
    });
  const header = lines[0];
  if (header?.kind !== "fixture") throw new Error(`${name}: first line must be the fixture header`);
  if (`${header.name}${FIXTURE_EXTENSION}` !== name)
    throw new Error(`${name}: header names ${header.name}`);
  if (renderFixture(lines) !== text) throw new Error(`${name}: not in canonical form`);
  return { header, lines };
};

/** Requests and their responses, in order, for each call. */
export const callsOf = (fixture: Fixture) => {
  const calls: Array<{
    readonly call: CallLine;
    readonly exchanges: Array<{ request: RequestLine; response: ResponseLine }>;
    outcome?: OutcomeLine;
  }> = [];
  let pending: RequestLine | undefined;
  for (const line of fixture.lines.slice(1)) {
    const current = calls.at(-1);
    switch (line.kind) {
      case "call":
        if (line.call !== calls.length) throw new Error(`${fixture.header.name}: call order`);
        calls.push({ call: line, exchanges: [] });
        break;
      case "request":
        if (current === undefined || pending !== undefined || line.call !== current.call.call)
          throw new Error(`${fixture.header.name}: request out of order`);
        pending = line;
        break;
      case "response":
        if (current === undefined || pending === undefined || line.call !== current.call.call)
          throw new Error(`${fixture.header.name}: response without a request`);
        current.exchanges.push({ request: pending, response: line });
        pending = undefined;
        break;
      case "outcome":
        if (current === undefined || pending !== undefined || current.outcome !== undefined)
          throw new Error(`${fixture.header.name}: outcome out of order`);
        current.outcome = line;
        break;
      case "fixture":
        throw new Error(`${fixture.header.name}: second header`);
    }
  }
  if (calls.some((entry) => entry.outcome === undefined))
    throw new Error(`${fixture.header.name}: a call has no outcome`);
  return calls as ReadonlyArray<{
    readonly call: CallLine;
    readonly exchanges: ReadonlyArray<{ request: RequestLine; response: ResponseLine }>;
    readonly outcome: OutcomeLine;
  }>;
};

/**
 * The wire contract of every tool a fixture calls, taken from the toolkits the server registers.
 * A caller decodes with the same success schema: `PeerForwarding` passes `tool.successSchema`.
 */
export const wireTools = {
  t3_thread_send: OrchestratorToolkit.tools.t3_thread_send,
  t3_thread_send_receipt_lookup: OrchestratorToolkit.tools.t3_thread_send_receipt_lookup,
  delegate_task: OrchestratorToolkit.tools.delegate_task,
  t3_thread_launch: ProjectToolkit.tools.t3_thread_launch,
  t3_remote_admission_observe: RemoteAdmissionProtocol.toolkit.tools.t3_remote_admission_observe,
  t3_remote_admission_ack: RemoteAdmissionProtocol.toolkit.tools.t3_remote_admission_ack,
  t3_provider_usage_limits: ProviderUsageLimitsToolkit.tools.t3_provider_usage_limits,
} as const satisfies Record<string, Tool.Any>;
export type WireToolName = keyof typeof wireTools;
const isWireToolName = (name: string): name is WireToolName => Object.hasOwn(wireTools, name);

const toolOf = (name: string): Tool.Any => {
  if (!isWireToolName(name)) throw new Error(`No wire contract for ${name}`);
  return wireTools[name] as Tool.Any;
};
const successSchemaOf = (name: string) =>
  toolOf(name).successSchema as unknown as Schema.Codec<unknown, unknown>;
const successCodecs = new Map(
  Object.keys(wireTools).map((name) => {
    // The JSON form a receiver sends: a field it holds as `undefined` is `null` in a fixture.
    const schema = Schema.toCodecJson(successSchemaOf(name));
    return [
      name,
      { decode: Schema.decodeUnknownSync(schema), encode: Schema.encodeUnknownSync(schema) },
    ] as const;
  }),
);
const successCodecOf = (name: string) => {
  const codec = successCodecs.get(name);
  if (codec === undefined) throw new Error(`No wire contract for ${name}`);
  return codec;
};
const decodeFailure = Schema.decodeUnknownSync(OrchestratorMcpFailure);

/**
 * The same name, schemas and annotations without the handler services the real toolkit needs.
 * Handlers are scripted, so the receiver needs none of them.
 */
const receiverTool = (tool: Tool.Any) =>
  Tool.make(tool.name, {
    description: tool.description ?? tool.name,
    parameters: tool.parametersSchema as unknown as Schema.Codec<unknown, unknown>,
    success: tool.successSchema as unknown as Schema.Codec<unknown, unknown>,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }).annotateMerge(tool.annotations);
type ReceiverTool = ReturnType<typeof receiverTool>;

/** The linked session a peer link authenticates as on the receiver. */
const receiverScope: McpInvocationScope = {
  environmentId: PEER.environmentId,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  requestNamespace: "client:peer-wire-link-session",
  thread: undefined,
  client: {
    sessionId: "peer-wire-link-session",
    label: "Wire fixture origin",
    access: "auto",
    linked: true,
  },
};

interface ScriptedOutcome {
  readonly tool: string;
  readonly outcome: HandlerOutcome;
}

/** Thread-bound tools keep their real declaration, so an outside caller meets the real refusal. */
const threadBound = new Set<string>(["delegate_task"]);

/**
 * Serves `McpHttpServer.layerMcpTransport` on an ephemeral port in the caller's scope. Each tool
 * call that reaches a handler consumes the next scripted outcome, which must name that tool.
 */
export const serveReceiver = (toolNames: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const script: Array<ScriptedOutcome> = [];
    const consumed: Array<ScriptedOutcome> = [];
    const handle = (name: string) => () =>
      Effect.suspend(() => {
        const next = script.shift();
        if (next === undefined || next.tool !== name)
          return Effect.die(`Unscripted call to ${name}`);
        consumed.push(next);
        if ("success" in next.outcome)
          return Effect.succeed(successCodecOf(name).decode(next.outcome.success));
        return Effect.fail(
          decodeFailure({
            _tag: "OrchestratorMcpFailure",
            ...next.outcome.failure,
          }),
        );
      });
    const tools = toolNames.map((name) => receiverTool(toolOf(name)));
    const toolkit = Toolkit.make(...tools) as unknown as Toolkit.Toolkit<
      Record<string, ReceiverTool>
    >;
    const declarations = Object.fromEntries(
      toolNames.map((name) => [
        name,
        threadBound.has(name)
          ? McpToolAccess.actsAsCaller(() => Effect.die(`${name} must refuse an outside caller`))
          : McpToolAccess.reads(handle(name)),
      ]),
    );
    const node = yield* NodeHttpServer.layerTest.pipe(Layer.fresh, Layer.build);
    const routes = McpHttpServer.layerMcpTransport(
      McpHttpServer.toolkitRegistration(
        toolkit,
        McpToolAccess.toLayer(toolkit, declarations as never),
      ),
    ).pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          // oxlint-disable-next-line effecttsgo/effect-succeed-with-undefined -- this optional result requires undefined, not the wider void type.
          resolve: () => Effect.succeed(undefined),
        }),
      ),
      Layer.provide(
        Layer.succeed(McpHttpServer.McpClientAuthenticator, {
          authenticate: (request) =>
            Effect.succeed(
              request.headers.authorization === `Bearer ${PEER.token}` ? receiverScope : undefined,
            ),
        }),
      ),
    );
    yield* HttpRouter.serve(routes, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(Layer.provide(Layer.succeedContext(node)), Layer.fresh, Layer.build);
    const address = Context.get(node, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("Expected a TCP receiver");
    return {
      origin: `http://127.0.0.1:${address.port}`,
      script: (tool: string, outcome: HandlerOutcome) => script.push({ tool, outcome }),
      /** Scripted outcomes consumed so far. */
      consumed: () => consumed.length,
      consumedAt: (index: number) => consumed[index]?.outcome,
      unconsumed: () => script.length,
    };
  });

/** Only stable response headers are pinned; dates, lengths and link expiry vary per run. */
const PINNED_RESPONSE_HEADERS = ["content-type", "mcp-session-id"] as const;

/** Session ids are random per run; fixtures name them in order of appearance. */
export class SessionNames {
  private readonly names = new Map<string, string>();
  private readonly actual = new Map<string, string>();
  pin(id: string): string {
    let name = this.names.get(id);
    if (name === undefined) {
      name = `session-${this.names.size + 1}`;
      this.names.set(id, name);
      this.actual.set(name, id);
    }
    return name;
  }
  /** The live id a pinned name stands for; an unknown name stays as written. */
  resolve(name: string): string {
    return this.actual.get(name) ?? name;
  }
}

const SERVER_VERSION = "<server-version>";

/** Response bytes as a fixture pins them: JSON parsed and sorted, server version and sessions named. */
const pinResponse = (
  raw: {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly text: string;
  },
  sessions: SessionNames,
) => {
  const headers: Record<string, string> = {};
  for (const name of PINNED_RESPONSE_HEADERS) {
    const value = raw.headers[name];
    if (value !== undefined)
      headers[name] = name === "mcp-session-id" ? sessions.pin(value) : value;
  }
  const json = (headers["content-type"] ?? "").toLowerCase().startsWith("application/json");
  if (!json || raw.text === "") return { status: raw.status, headers, text: raw.text };
  const body = JSON.parse(raw.text) as { result?: { serverInfo?: { version?: unknown } } };
  if (typeof body.result?.serverInfo?.version === "string")
    body.result.serverInfo.version = SERVER_VERSION;
  return { status: raw.status, headers, body: sortKeys(body) };
};

const requestBodyText = (request: HttpClientRequest.HttpClientRequest) => {
  if (request.body._tag !== "Uint8Array") throw new Error("Expected a JSON request body");
  return {
    contentType: request.body.contentType,
    text: new TextDecoder().decode(request.body.body),
  };
};

/**
 * Added by Effect's HttpClient for every request, not by the peer transport: trace propagation
 * ids are random per request and the length follows the body. Every other header is pinned, so
 * a header the transport starts sending changes the fixture.
 */
const UNPINNED_REQUEST_HEADERS = new Set(["b3", "traceparent", "tracestate", "content-length"]);

/** A request as a fixture pins it: the receiver's origin replaced and its session named. */
const pinRequest = (
  request: HttpClientRequest.HttpClientRequest,
  origin: string,
  sessions: SessionNames,
) => {
  const { contentType, text } = requestBodyText(request);
  const headers: Record<string, string> = { "content-type": contentType };
  for (const [name, value] of Object.entries(request.headers)) {
    if (UNPINNED_REQUEST_HEADERS.has(name)) continue;
    headers[name] = name === "mcp-session-id" ? sessions.pin(value) : value;
  }
  if (!request.url.startsWith(origin)) throw new Error(`Unexpected destination ${request.url}`);
  return {
    method: "POST" as const,
    url: `${PEER.origin}${request.url.slice(origin.length)}`,
    headers: sortKeys(headers) as Record<string, string>,
    body: sortKeys(JSON.parse(text)),
  };
};

const toWebResponse = (response: ResponseLine) => {
  const text = response.body === undefined ? (response.text ?? "") : JSON.stringify(response.body);
  const status = response.status ?? 200;
  return new Response(status === 204 || status === 304 ? null : text, {
    status,
    headers: response.headers ?? {},
  });
};

const connectionLost = (request: HttpClientRequest.HttpClientRequest) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, description: "socket hang up" }),
  });

/** Records what `PeerLinks.recordOutcome` heard, so a fixture pins how each failure counted. */
const linkLayer = (origin: string, outcomes: Array<string | null>) =>
  Layer.mock(PeerLinks.PeerLinks)({
    resolve: () =>
      Effect.succeed({
        url: origin,
        token: PEER.token,
        generation: PEER.generation,
        link: {},
      } as unknown as PeerLinks.ResolvedPeerLink),
    currentGeneration: () => Effect.succeedSome(PEER.generation),
    recordOutcome: (_environmentId, _generation, outcome) =>
      Effect.sync(() => {
        outcomes.push(outcome.error);
      }),
  });

export const clientLayer = (
  http: HttpClient.HttpClient,
  origin: string,
  outcomes: Array<string | null>,
) =>
  PeerMcpClient.layer.pipe(
    Layer.provide(linkLayer(origin, outcomes)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(layerCallingEnvironment),
  );

const encodeSuccess = (tool: string, value: unknown) =>
  sortKeys(successCodecOf(tool).encode(value));

/** Runs one fixture call through the real transport and pins what the caller observed. */
export const runCall = (
  call: CallLine,
  outcomes: Array<string | null>,
): Effect.Effect<Omit<OutcomeLine, "kind" | "call">, never, PeerMcpClient.PeerMcpClient> =>
  Effect.gen(function* () {
    const client = yield* PeerMcpClient.PeerMcpClient;
    const before = outcomes.length;
    const success = successSchemaOf(call.tool) as Schema.Decoder<unknown>;
    const common = {
      environmentId: PEER.environmentId,
      limits: call.limits,
      ...(call.origin === undefined ? {} : { origin: call.origin as LinkedMessageOrigin }),
    };
    const exit = yield* Effect.exit(
      call.via === "lookupSendReceipt"
        ? PeerMcpClient.lookupSendReceipt(client, {
            ...common,
            expectedGeneration: call.expectedGeneration ?? "",
            origin: call.origin as LinkedMessageOrigin,
            request: {
              threadId: ThreadId.make(String(call.arguments.threadId)),
              clientRequestId: String(call.arguments.clientRequestId),
              requestDigest: String(call.arguments.requestDigest),
            },
            success,
          })
        : client.call({
            ...common,
            tool: call.tool,
            arguments: call.arguments,
            ...(call.expectedGeneration === undefined
              ? {}
              : { expectedGeneration: call.expectedGeneration }),
            ...(call.sender === undefined
              ? {}
              : { sender: call.sender as OrchestrationV2LinkedSender }),
            ...(call.context === undefined
              ? {}
              : { context: call.context as LinkedRequestContext }),
            success,
          }),
    );
    const reported = outcomes.slice(before);
    const link =
      reported.length === 0
        ? ("none" as const)
        : reported.at(-1) === null
          ? ("ok" as const)
          : ("failed" as const);
    if (Exit.isSuccess(exit)) return { success: encodeSuccess(call.tool, exit.value), link };
    const failure = Option.getOrThrow(Exit.findErrorOption(exit));
    return {
      failure: {
        code: failure.code,
        message: failure.message,
        ...(failure.deliveryDisposition === undefined
          ? {}
          : { deliveryDisposition: failure.deliveryDisposition }),
        ...(failure.remoteAdmission === undefined
          ? {}
          : { remoteAdmission: sortKeys(failure.remoteAdmission) }),
        transport: isPeerTransportFailure(failure),
      },
      link,
    };
  });

/**
 * An HttpClient that answers from a fixture: every request must equal the next pinned request,
 * and gets its pinned response. A mismatch fails the replay with both sides shown.
 */
export const replayHttp = (
  exchanges: Array<{ request: RequestLine; response: ResponseLine }>,
  mismatches: Array<string>,
) => {
  const sessions = new SessionNames();
  return HttpClient.make((request) =>
    Effect.suspend(() => {
      const next = exchanges.shift();
      const actual = pinRequest(request, PEER.origin, sessions);
      if (next === undefined) {
        mismatches.push(`Unexpected request: ${canonicalJson(actual)}`);
        return Effect.fail(connectionLost(request));
      }
      const { kind: _kind, call: _call, ...expected } = next.request;
      if (canonicalJson(actual) !== canonicalJson(expected))
        mismatches.push(
          `Request differs\n  pinned: ${canonicalJson(expected)}\n  actual: ${canonicalJson(actual)}`,
        );
      if (next.response.transportError !== undefined) return Effect.fail(connectionLost(request));
      return Effect.succeed(HttpClientResponse.fromWeb(request, toWebResponse(next.response)));
    }),
  );
};

/**
 * An HttpClient that sends to the receiver over real HTTP and records each exchange, unless the
 * step answers a request itself (a proxy error, an older peer, a lost connection).
 */
export const recordingHttp = (input: {
  readonly origin: string;
  readonly sessions: SessionNames;
  readonly intercept: (request: HttpClientRequest.HttpClientRequest) => ResponseLine | undefined;
  readonly recorded: (
    request: Omit<RequestLine, "kind" | "call">,
    response: Omit<ResponseLine, "kind" | "call">,
  ) => void;
  readonly handled: () => HandlerOutcome | undefined;
}) =>
  Effect.gen(function* () {
    const fetch = yield* HttpClient.HttpClient;
    return HttpClient.make((request) =>
      Effect.gen(function* () {
        const pinned = pinRequest(request, input.origin, input.sessions);
        const synthetic = input.intercept(request);
        if (synthetic !== undefined) {
          const { kind: _kind, call: _call, ...response } = synthetic;
          input.recorded(pinned, response);
          if (synthetic.transportError !== undefined) return yield* connectionLost(request);
          return HttpClientResponse.fromWeb(request, toWebResponse(synthetic));
        }
        const response = yield* fetch.execute(request);
        const text = yield* response.text;
        const handler = input.handled();
        input.recorded(pinned, {
          source: "receiver",
          ...pinResponse(
            { status: response.status, headers: response.headers, text },
            input.sessions,
          ),
          ...(handler === undefined ? {} : { handler }),
        });
        return HttpClientResponse.fromWeb(
          request,
          new Response(response.status === 202 && text === "" ? null : text, {
            status: response.status,
            headers: response.headers,
          }),
        );
      }),
    );
  }).pipe(Effect.provide(FetchHttpClient.layer));

/**
 * Sends a fixture's pinned receiver requests to a live receiver, in order, and returns each
 * response pinned the same way. Synthetic exchanges never reached a receiver, so they are skipped.
 */
export const replayReceiver = (fixture: Fixture) =>
  Effect.gen(function* () {
    const receiver = yield* serveReceiver(fixture.header.receiverTools);
    const sessions = new SessionNames();
    const fetch = yield* HttpClient.HttpClient;
    const results: Array<{ pinned: Omit<ResponseLine, "kind" | "call">; actual: unknown }> = [];
    for (const { exchanges } of callsOf(fixture)) {
      for (const { request, response } of exchanges) {
        if (response.source !== "receiver") continue;
        if (response.handler !== undefined)
          receiver.script(
            String((request.body as { params?: { name?: unknown } }).params?.name),
            response.handler,
          );
        const headers = Object.fromEntries(
          Object.entries(request.headers).map(([name, value]) => [
            name,
            name === "mcp-session-id" ? sessions.resolve(value) : value,
          ]),
        );
        const { "content-type": contentType, ...rest } = headers;
        const before = receiver.consumed();
        const answered = yield* fetch.post(`${receiver.origin}/mcp`, {
          headers: rest,
          body: HttpBody.text(canonicalJson(request.body), contentType ?? "application/json"),
        });
        const text = yield* answered.text;
        const handled = receiver.consumed() > before;
        const { kind: _kind, call: _call, ...pinned } = response;
        results.push({
          pinned,
          actual: {
            source: "receiver",
            ...pinResponse({ status: answered.status, headers: answered.headers, text }, sessions),
            ...(handled ? { handler: receiver.consumedAt(before)! } : {}),
          },
        });
      }
    }
    return { results, unconsumed: receiver.unconsumed() };
  }).pipe(Effect.provide(FetchHttpClient.layer));
