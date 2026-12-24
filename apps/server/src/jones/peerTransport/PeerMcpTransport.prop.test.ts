/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { LinkedRequestContext } from "@t3tools/contracts/jones/remoteAdmission";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as Arbitrary from "effect/Arbitrary";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import type { LinkedMessageOrigin } from "./LinkedMessageOrigin.ts";
import {
  LINKED_REQUEST_CONTEXT_HEADER,
  PEER_REQUEST_HEADER_BUDGET,
  REQUEST_CONTEXT_MAX_SENT_CHARS,
  UNCONTROLLED_HEADER_ALLOWANCE,
  encodeLinkedRequestContext,
  fitLinkedRequestContext,
  requestHeaderBytes,
} from "./LinkedRequestContext.ts";
import { isPeerTransportFailure, readEnvelope } from "./PeerMcpTransport.ts";
import { layerCallingEnvironment } from "./CallingEnvironment.testkit.ts";

// Fixed seed: every run explores the same inputs, so a failure always replays.
const SEED = 0x2_0311;
const check = (runs: number, size?: number) => ({
  arbitrary: { seed: SEED, runs, ...(size === undefined ? {} : { size }) },
  timeout: 20_000,
});

const int = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
const pick = <const A>(values: ReadonlyArray<A>) =>
  Arbitrary.map(int(0, values.length - 1), (index) => values[index]!);
const oneOf = <A>(...choices: ReadonlyArray<Arbitrary.Arbitrary<A>>) =>
  Arbitrary.flatMap(int(0, choices.length - 1), (index) => choices[index]!);
const anyString = Arbitrary.schema(Schema.String);
/** Any JSON value, normalized by a JSON round trip (so `-0`, `undefined` and the like are gone). */
const jsonValue = Arbitrary.map(Arbitrary.schema(Schema.Unknown), (value): unknown => {
  const text = JSON.stringify(value);
  return text === undefined ? null : JSON.parse(text);
});

const MALFORMED = "The linked environment answered in an unexpected shape.";
const DID_NOT_RUN = "did not run there";
const MAY_HAVE_RUN = "may still have run";
const FAILURE_CODES = OrchestratorMcpFailure.fields.code.literals;

const SSE_TYPES = [
  "text/event-stream",
  "TEXT/EVENT-STREAM",
  "text/event-stream; charset=utf-8",
  "application/json, text/event-stream",
] as const;
const JSON_TYPES = [undefined, "application/json", "application/json; charset=utf-8"] as const;

/** A typed failure, never a defect: the decoder is total. */
const assertTypedFailure = <A>(exit: Exit.Exit<A, unknown>) => {
  assert.isTrue(Exit.isFailure(exit));
  if (!Exit.isFailure(exit)) return undefined;
  assert.isFalse(Cause.hasDies(exit.cause), "a defect escaped");
  const error = Cause.findErrorOption(exit.cause);
  assert.isTrue(Option.isSome(error));
  const failure = Option.getOrThrow(error);
  assert.instanceOf(failure, OrchestratorMcpFailure);
  return failure as OrchestratorMcpFailure;
};

type Terminator = "\n" | "\r\n" | "\r";
interface SseEvent {
  readonly message: unknown;
  readonly indent: 0 | 1 | 2;
  readonly spaced: boolean;
  /** Bare `data` lines contribute an empty line, which JSON whitespace absorbs. */
  readonly blankDataLines: boolean;
  readonly extras: ReadonlyArray<string>;
}

/** Joins lines with terminators, never letting a lone `\r` and a following `\n` merge into one. */
const joinLines = (lines: ReadonlyArray<string>, terminators: ReadonlyArray<Terminator>) => {
  let text = "";
  lines.forEach((line, index) => {
    text += line;
    let terminator = terminators[index % terminators.length]!;
    if (text.endsWith("\r") && terminator.startsWith("\n")) terminator = "\r";
    text += terminator;
  });
  return text;
};

const frameEvent = (event: SseEvent): Array<string> => {
  const json = JSON.stringify(event.message, null, event.indent);
  const prefix = event.spaced ? "data: " : "data:";
  const data = json.split("\n").flatMap((line, index) => {
    const dataLine = `${prefix}${line}`;
    return event.blankDataLines && index > 0 ? ["data", dataLine] : [dataLine];
  });
  return [...event.extras, ...data];
};

/** Events become lines; a blank line ends each one. */
const frameStream = (
  events: ReadonlyArray<SseEvent>,
  terminators: ReadonlyArray<Terminator>,
  leadingBlank: boolean,
) =>
  joinLines(
    [...(leadingBlank ? [""] : []), ...events.flatMap((event) => [...frameEvent(event), ""])],
    terminators,
  );

const terminators = Arbitrary.array(pick(["\n", "\r\n", "\r"] as const), {
  minLength: 1,
  maxLength: 6,
});
const extras = Arbitrary.array(
  pick([": keep-alive", "event: message", "id: 7", "retry: 1000", ":"] as const),
  { maxLength: 2 },
);
const framing = Arbitrary.all({
  indent: pick([0, 1, 2] as const),
  spaced: pick([true, false]),
  blankDataLines: pick([false, false, true]),
  extras,
});
const eventFor = (message: unknown) =>
  Arbitrary.map(framing, (frame): SseEvent => ({ message, ...frame }));

/** Messages that never answer `id`: notifications and responses to other requests. */
const noiseFor = (id: number) =>
  oneOf<unknown>(
    Arbitrary.map(
      Arbitrary.all([pick(["notifications/progress", "notifications/message", "ping"]), jsonValue]),
      ([method, params]) => ({ jsonrpc: "2.0", method, params }),
    ),
    Arbitrary.map(Arbitrary.all([int(1, 50), jsonValue]), ([offset, result]) => ({
      jsonrpc: "2.0",
      id: id + offset,
      result,
    })),
    Arbitrary.map(jsonValue, (result) => ({ jsonrpc: "2.0", id: String(id), result })),
  );

const noiseEvents = (id: number) =>
  Arbitrary.array(Arbitrary.flatMap(noiseFor(id), eventFor), { maxLength: 4 });

/** Splices `inserted` events into `base` at generated positions. */
const interleave = (
  base: ReadonlyArray<SseEvent>,
  inserted: ReadonlyArray<SseEvent>,
  positions: ReadonlyArray<number>,
) => {
  const events = [...base];
  inserted.forEach((event, index) => {
    const at = (positions[index] ?? 0) % (events.length + 1);
    events.splice(at, 0, event);
  });
  return events;
};

const envelopeLike = (id: number) =>
  Arbitrary.map(
    Arbitrary.all({
      jsonrpc: pick(["2.0", "2.0", "1.0", 2, undefined]),
      id: pick([id, id, id + 1, String(id), null, undefined]),
      result: oneOf<unknown>(Arbitrary.Constant(undefined), jsonValue),
      error: oneOf<unknown>(
        Arbitrary.Constant(undefined),
        jsonValue,
        Arbitrary.map(
          Arbitrary.all({
            code: pick([-32602, -32000, 1, "x"]),
            message: oneOf<unknown>(anyString, Arbitrary.Constant(undefined)),
            data: oneOf<unknown>(
              Arbitrary.Constant(undefined),
              jsonValue,
              Arbitrary.map(pick(FAILURE_CODES), (code) => ({ code, message: "refused" })),
            ),
          }),
          (fields) => JSON.parse(JSON.stringify(fields)),
        ),
      ),
      method: pick([undefined, "notifications/progress", 3]),
    }),
    (fields) => JSON.parse(JSON.stringify(fields)) as unknown,
  );

const arbitraryBody = (id: number) =>
  oneOf<string>(
    anyString,
    Arbitrary.map(jsonValue, (value) => JSON.stringify(value)),
    Arbitrary.map(envelopeLike(id), (value) => JSON.stringify(value)),
    Arbitrary.map(
      Arbitrary.all([
        Arbitrary.array(
          oneOf<SseEvent>(
            Arbitrary.flatMap(envelopeLike(id), eventFor),
            Arbitrary.flatMap(noiseFor(id), eventFor),
          ),
          { maxLength: 4 },
        ),
        terminators,
        pick([true, false]),
      ]),
      ([events, lineEnds, leading]) => frameStream(events, lineEnds, leading),
    ),
    Arbitrary.map(Arbitrary.all([anyString, anyString]), ([a, b]) => `data: ${a}\n\ndata:${b}`),
  );

const arbitraryHeaders = Arbitrary.map(
  Arbitrary.all([
    Arbitrary.schema(Schema.Record(Schema.String, Schema.String)),
    oneOf<string | undefined>(pick([...SSE_TYPES, ...JSON_TYPES, "text/plain"]), anyString),
  ]),
  ([headers, contentType]): Record<string, string> =>
    contentType === undefined ? headers : { ...headers, "content-type": contentType },
);

describe("PeerMcpTransport.readEnvelope (properties)", () => {
  it.effect.prop(
    "is total over arbitrary headers and bodies: the one matching result, or a typed failure",
    [
      Arbitrary.flatMap(int(0, 5), (id) =>
        Arbitrary.all({
          id: Arbitrary.Constant(id),
          headers: arbitraryHeaders,
          text: arbitraryBody(id),
          tool: pick([undefined, "mutate"]),
        }),
      ),
    ],
    ([{ id, headers, text, tool }]) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(readEnvelope({ headers, text }, id, tool));
        if (Exit.isSuccess(exit)) {
          assert.strictEqual(exit.value.id, id);
          assert.isTrue(Object.hasOwn(exit.value, "result"));
          assert.isFalse(Object.hasOwn(exit.value, "error"));
          return;
        }
        assertTypedFailure(exit);
      }),
    check(500, 60),
  );

  it.effect.prop(
    "round-trips one valid response through JSON and SSE framing with any line endings and noise",
    [
      Arbitrary.flatMap(int(0, 1_000), (id) =>
        Arbitrary.flatMap(jsonValue, (result) =>
          Arbitrary.all({
            id: Arbitrary.Constant(id),
            result: Arbitrary.Constant(result),
            sse: pick([true, true, false]),
            contentType: pick([...SSE_TYPES]),
            jsonType: pick([...JSON_TYPES]),
            target: eventFor({ jsonrpc: "2.0", id, result }),
            noise: noiseEvents(id),
            positions: Arbitrary.array(int(0, 8), { maxLength: 4 }),
            lineEnds: terminators,
            leading: pick([true, false]),
          }),
        ),
      ),
    ],
    ([input]) =>
      Effect.gen(function* () {
        const response = input.sse
          ? {
              headers: { "content-type": input.contentType },
              text: frameStream(
                interleave(input.noise, [input.target], input.positions),
                input.lineEnds,
                input.leading,
              ),
            }
          : {
              headers:
                input.jsonType === undefined
                  ? ({} as Record<string, string>)
                  : { "content-type": input.jsonType },
              text: JSON.stringify({ jsonrpc: "2.0", id: input.id, result: input.result }),
            };
        const envelope = yield* readEnvelope(response, input.id);
        assert.strictEqual(envelope.id, input.id);
        assert.deepStrictEqual(envelope.result, input.result);
      }),
    check(400, 60),
  );

  it.effect.prop(
    "refuses an ambiguous stream: zero or two responses for the id are malformed",
    [
      Arbitrary.flatMap(int(0, 1_000), (id) =>
        Arbitrary.all({
          id: Arbitrary.Constant(id),
          duplicates: pick([0, 2]),
          first: Arbitrary.flatMap(jsonValue, (result) => eventFor({ jsonrpc: "2.0", id, result })),
          second: Arbitrary.flatMap(jsonValue, (result) =>
            eventFor({ jsonrpc: "2.0", id, result }),
          ),
          noise: noiseEvents(id),
          positions: Arbitrary.array(int(0, 8), { maxLength: 4 }),
          contentType: pick([...SSE_TYPES]),
          lineEnds: terminators,
        }),
      ),
    ],
    ([input]) =>
      Effect.gen(function* () {
        const matching = input.duplicates === 0 ? [] : [input.first, input.second];
        const text = frameStream(
          interleave(input.noise, matching, input.positions),
          input.lineEnds,
          false,
        );
        const exit = yield* Effect.exit(
          readEnvelope({ headers: { "content-type": input.contentType }, text }, input.id),
        );
        const failure = assertTypedFailure(exit);
        assert.strictEqual(failure?.code, "orchestration_error");
        assert.strictEqual(failure?.message, MALFORMED);
      }),
    check(300, 60),
  );
});

type Method = "initialize" | "notifications/initialized" | "tools/call";
type Fault =
  | { readonly _tag: "status"; readonly status: number }
  | { readonly _tag: "fetchError" }
  | { readonly _tag: "hang" };
type Reply =
  | { readonly _tag: "fault"; readonly fault: Fault }
  | { readonly _tag: "json"; readonly body: unknown; readonly sse: boolean };

const callInput = {
  environmentId: EnvironmentId.make("peer-prop"),
  tool: "mutate",
  arguments: { commandId: "stable-command" },
  limits: { runtimeMode: "auto", interactionMode: "default" } as const,
  success: Schema.Struct({ count: Schema.Number }),
};
const resolvedLink = {
  url: "https://peer.invalid",
  token: "synthetic-token",
  generation: "generation-1",
  link: {},
} as PeerLinks.ResolvedPeerLink;

interface Harness {
  readonly sent: Array<Method>;
  readonly outcomes: Array<string | null>;
  readonly headers: Array<Readonly<Record<string, string>>>;
}

/**
 * Runs one call against a scripted peer. `script` answers each method; a hang only ends when the
 * transport's own deadline aborts it, which the test clock reaches.
 */
const runCall = (input: {
  readonly script: (method: Method, id: unknown) => Reply;
  readonly resolveFails?: boolean;
  readonly token?: string;
  readonly call?: Partial<Parameters<PeerMcpClient.PeerMcpClient["Service"]["call"]>[0]>;
}) =>
  Effect.gen(function* () {
    const harness: Harness = { sent: [], outcomes: [], headers: [] };
    let hung: () => void = () => {};
    const hanging = new Promise<void>((resolve) => {
      hung = resolve;
    });
    const fetch: typeof globalThis.fetch = async (_url, options) => {
      const payload = options?.body;
      const body = JSON.parse(
        typeof payload === "string" ? payload : new TextDecoder().decode(payload as Uint8Array),
      ) as { readonly id?: unknown; readonly method: Method };
      harness.sent.push(body.method);
      harness.headers.push(Object.fromEntries(new Headers(options?.headers).entries()));
      const reply =
        body.method === "initialize" || body.method === "notifications/initialized"
          ? input.script(body.method, body.id)
          : input.script("tools/call", body.id);
      if (reply._tag === "fault") {
        switch (reply.fault._tag) {
          case "fetchError":
            throw new TypeError("Synthetic connection loss");
          case "hang":
            hung();
            return new Promise<Response>((_resolve, reject) => {
              options?.signal?.addEventListener("abort", () => reject(options.signal?.reason));
            });
          case "status":
            return new Response(null, { status: reply.fault.status });
        }
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      const text = JSON.stringify(reply.body);
      return reply.sse
        ? new Response(`event: message\r\ndata: ${text}\r\n\r\n`, {
            headers: {
              "content-type": "text/event-stream",
              ...(body.method === "initialize" ? { "mcp-session-id": "session-1" } : {}),
            },
          })
        : new Response(text, {
            headers: {
              "content-type": "application/json",
              ...(body.method === "initialize" ? { "mcp-session-id": "session-1" } : {}),
            },
          });
    };
    const links = Layer.mock(PeerLinks.PeerLinks)({
      resolve: () =>
        input.resolveFails === true
          ? Effect.fail(
              new PeerLinkError({ reason: "unreachable", message: "The peer did not answer." }),
            )
          : Effect.succeed(
              input.token === undefined ? resolvedLink : { ...resolvedLink, token: input.token },
            ),
      recordOutcome: (_environmentId, _generation, outcome) =>
        Effect.sync(() => {
          harness.outcomes.push(outcome.error ?? null);
        }),
      currentGeneration: () => Effect.succeedSome("generation-1"),
    });
    const exit = yield* Effect.gen(function* () {
      const client = yield* PeerMcpClient.PeerMcpClient;
      const fiber = yield* client.call({ ...callInput, ...input.call }).pipe(Effect.forkChild);
      // Real promises settle between scheduler turns; a hang waits for the transport deadline.
      const settled = yield* Effect.raceFirst(
        Fiber.await(fiber).pipe(Effect.as(true)),
        Effect.promise(() => hanging).pipe(Effect.as(false)),
      );
      if (!settled) yield* TestClock.adjust("61 seconds");
      return yield* Fiber.await(fiber);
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
    return { exit, harness };
  });

const initializeOk = (id: unknown): Reply => ({
  _tag: "json",
  sse: false,
  body: {
    jsonrpc: "2.0",
    id,
    result: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      serverInfo: { name: "peer", version: "1" },
    },
  },
});

type ToolReplyKind =
  | "success"
  | "rpcRefusal"
  | "toolNotFound"
  | "invalidParams"
  | "otherInvalidParams"
  | "isErrorStructured"
  | "isErrorText"
  | "isErrorPlain"
  | "unknownRpcError"
  | "malformed"
  | "redirect"
  | "unauthorized"
  | "forbidden"
  | "sessionLost"
  | "otherStatus"
  | "serverError"
  | "fetchError"
  | "hang";
type Expected = "success" | "refusal" | "transport" | "failure";
const EXPECTED: Record<ToolReplyKind, Expected> = {
  success: "success",
  rpcRefusal: "refusal",
  toolNotFound: "refusal",
  invalidParams: "refusal",
  otherInvalidParams: "failure",
  isErrorStructured: "refusal",
  isErrorText: "refusal",
  isErrorPlain: "refusal",
  unknownRpcError: "failure",
  malformed: "failure",
  redirect: "failure",
  unauthorized: "failure",
  forbidden: "failure",
  sessionLost: "failure",
  otherStatus: "failure",
  serverError: "transport",
  fetchError: "transport",
  hang: "transport",
};

const toolReplyCase = Arbitrary.all({
  kind: pick(Object.keys(EXPECTED) as Array<ToolReplyKind>),
  code: pick(FAILURE_CODES),
  message: anyString,
  count: int(0, 1_000_000),
  sse: pick([true, false]),
  redirect: pick([300, 301, 302, 303, 307, 308]),
  otherStatus: pick([201, 202, 204, 400, 405, 409, 418, 422, 429]),
  serverError: pick([500, 502, 503, 504, 520, 599]),
  // -32602 text that is not Effect's parameter-schema refusal of this call's own tool.
  otherInvalidParams: pick([
    "Client input is not supported by this MCP protocol",
    "Invalid method parameters",
    "Invalid parameters for tool 'other_tool': Expected string",
    `Invalid parameters for tool '${callInput.tool}'`,
    `invalid parameters for tool '${callInput.tool}': Expected string`,
  ]),
});
type ToolReplyCase = typeof toolReplyCase extends Arbitrary.Arbitrary<infer A> ? A : never;

const toolReply = (testCase: ToolReplyCase, id: unknown): Reply => {
  const rpc = (fields: object): Reply => ({
    _tag: "json",
    sse: testCase.sse,
    body: { jsonrpc: "2.0", id, ...fields },
  });
  const failure = { code: testCase.code, message: testCase.message };
  switch (testCase.kind) {
    case "success":
      return rpc({ result: { content: [], structuredContent: { count: testCase.count } } });
    case "rpcRefusal":
      return rpc({ error: { code: -32000, message: "refused", data: failure } });
    case "toolNotFound":
      return rpc({ error: { code: -32602, message: `Tool '${callInput.tool}' not found` } });
    case "invalidParams":
      return rpc({
        error: {
          code: -32602,
          message: `Invalid parameters for tool '${callInput.tool}': ${testCase.message}`,
        },
      });
    case "otherInvalidParams":
      return rpc({ error: { code: -32602, message: testCase.otherInvalidParams } });
    case "isErrorStructured":
      return rpc({ result: { content: [], structuredContent: failure, isError: true } });
    case "isErrorText":
      return rpc({
        result: { content: [{ type: "text", text: JSON.stringify(failure) }], isError: true },
      });
    case "isErrorPlain":
      return rpc({
        result: { content: [{ type: "text", text: `plain: ${testCase.message}` }], isError: true },
      });
    case "unknownRpcError":
      return rpc({ error: { code: -32603, message: testCase.message } });
    case "malformed":
      return rpc({ result: { content: "not an array" } });
    case "redirect":
      return { _tag: "fault", fault: { _tag: "status", status: testCase.redirect } };
    case "unauthorized":
      return { _tag: "fault", fault: { _tag: "status", status: 401 } };
    case "forbidden":
      return { _tag: "fault", fault: { _tag: "status", status: 403 } };
    case "sessionLost":
      return { _tag: "fault", fault: { _tag: "status", status: 404 } };
    case "otherStatus":
      return { _tag: "fault", fault: { _tag: "status", status: testCase.otherStatus } };
    case "serverError":
      return { _tag: "fault", fault: { _tag: "status", status: testCase.serverError } };
    case "fetchError":
      return { _tag: "fault", fault: { _tag: "fetchError" } };
    case "hang":
      return { _tag: "fault", fault: { _tag: "hang" } };
  }
};

/** A message may say the call did not run only when the request was never written. */
const assertHonestDisposition = (failure: OrchestratorMcpFailure, harness: Harness) => {
  const written = harness.sent.includes("tools/call");
  if (written) assert.notInclude(failure.message, DID_NOT_RUN);
  else assert.notInclude(failure.message, MAY_HAVE_RUN);
  // The transport never replays a tool call.
  assert.isAtMost(harness.sent.filter((method) => method === "tools/call").length, 1);
};

describe("PeerMcpTransport.call (properties)", () => {
  it.effect.each(["text", "structured", "rpc"] as const)(
    "preserves routing details in a %s refusal",
    (kind) =>
      Effect.gen(function* () {
        const refusal = {
          code: "provider_unavailable",
          message: "Waiting for allowance.",
          details: {
            accountRouting: {
              code: "no_available_allowance",
              reason: "phaseStalled",
              nextResetAt: "2026-12-19T21:00:00.000Z",
            },
          },
        };
        const { exit } = yield* runCall({
          script: (method, id) =>
            method !== "tools/call"
              ? initializeOk(id)
              : {
                  _tag: "json",
                  sse: false,
                  body: {
                    jsonrpc: "2.0",
                    id,
                    ...(kind === "rpc"
                      ? { error: { code: -32000, message: "refused", data: refusal } }
                      : {
                          result: {
                            isError: true,
                            ...(kind === "text"
                              ? { content: [{ type: "text", text: JSON.stringify(refusal) }] }
                              : { content: [], structuredContent: refusal }),
                          },
                        }),
                  },
                },
        });
        const failure = assertTypedFailure(exit)!;
        assert.equal(failure.code, refusal.code);
        assert.equal(failure.message, refusal.message);
        assert.deepStrictEqual(failure.details, refusal.details);
      }),
  );
  it.effect.prop(
    "classifies every peer answer into exactly one of success, refusal, transport loss or failure",
    [toolReplyCase],
    ([testCase]) =>
      Effect.gen(function* () {
        const { exit, harness } = yield* runCall({
          script: (method, id) =>
            method === "tools/call" ? toolReply(testCase, id) : initializeOk(id),
        });
        const expected = EXPECTED[testCase.kind];
        assert.deepStrictEqual(harness.sent, [
          "initialize",
          "notifications/initialized",
          "tools/call",
        ]);
        assert.strictEqual(harness.outcomes.length, 1, "exactly one link outcome is recorded");
        if (expected === "success") {
          assert.isTrue(Exit.isSuccess(exit));
          if (Exit.isSuccess(exit)) assert.deepStrictEqual(exit.value, { count: testCase.count });
          assert.isNull(harness.outcomes[0]);
          return;
        }
        const failure = assertTypedFailure(exit)!;
        assertHonestDisposition(failure, harness);
        const transport = isPeerTransportFailure(failure);
        assert.strictEqual(transport, expected === "transport");
        if (expected === "refusal") {
          // A refusal is still an answer: the link works, so it is never recorded as failed.
          assert.isNull(harness.outcomes[0]);
          const code =
            testCase.kind === "toolNotFound" || testCase.kind === "invalidParams"
              ? "invalid_request"
              : testCase.kind === "isErrorPlain"
                ? "orchestration_error"
                : testCase.code;
          assert.strictEqual(failure.code, code);
          // The schema refusal keeps the peer's own words, which name the rejected arguments.
          if (testCase.kind === "invalidParams")
            assert.strictEqual(
              failure.message,
              `Invalid parameters for tool '${callInput.tool}': ${testCase.message}`,
            );
        } else {
          assert.strictEqual(harness.outcomes[0], failure.message);
        }
        if (expected === "transport") assert.include(failure.message, MAY_HAVE_RUN);
      }),
    check(250),
  );

  const faultArb = oneOf<Fault>(
    Arbitrary.map(pick([500, 502, 503, 504, 599]), (status) => ({
      _tag: "status" as const,
      status,
    })),
    Arbitrary.Constant({ _tag: "fetchError" as const }),
    Arbitrary.Constant({ _tag: "hang" as const }),
  );

  it.effect.prop(
    "reports 'did not run there' only before the request is written and 'may still have run' after",
    [
      Arbitrary.all({
        at: pick(["resolve", "initialize", "notifications/initialized", "tools/call"] as const),
        fault: faultArb,
      }),
    ],
    ([{ at, fault }]) =>
      Effect.gen(function* () {
        const { exit, harness } = yield* runCall({
          resolveFails: at === "resolve",
          script: (method, id) =>
            method === at
              ? { _tag: "fault", fault }
              : method === "initialize"
                ? initializeOk(id)
                : toolReply(
                    {
                      kind: "success",
                      code: "orchestration_error",
                      message: "",
                      count: 1,
                      sse: false,
                      redirect: 302,
                      otherStatus: 400,
                      serverError: 500,
                      otherInvalidParams: "Invalid method parameters",
                    },
                    id,
                  ),
        });
        const failure = assertTypedFailure(exit)!;
        assert.isTrue(isPeerTransportFailure(failure));
        assertHonestDisposition(failure, harness);
        const written = harness.sent.includes("tools/call");
        assert.strictEqual(written, at === "tools/call");
        if (written) {
          assert.include(failure.message, MAY_HAVE_RUN);
        } else {
          assert.include(failure.message, DID_NOT_RUN);
        }
        // Transport loss marks the link as failing, unless no link was resolved to record against.
        assert.deepStrictEqual(harness.outcomes, at === "resolve" ? [] : [failure.message]);
      }),
    check(120),
  );
});

const LONG_FILLS = ["e", "é", "界", "🚀", "𝔘"] as const;
const stretch = (fill: string, maxLength: number) =>
  fill.repeat(Math.floor(maxLength / fill.length));
/** Schema-valid contexts, half of them stretched to every field's maximum length in wide characters. */
const contextArb: Arbitrary.Arbitrary<LinkedRequestContext> = Arbitrary.map(
  Arbitrary.all([Arbitrary.schema(LinkedRequestContext), pick([undefined, ...LONG_FILLS])]),
  ([context, fill]) => {
    if (fill === undefined) return context;
    const id = stretch(fill, 256);
    const title = stretch(fill, 120);
    return {
      ...context,
      thread: { threadId: id, title },
      parent: { threadId: id, title, environmentId: id },
      project: { projectId: id, title, icon: { kind: "emoji", emoji: stretch("🚀", 16) } },
    } as LinkedRequestContext;
  },
);
const decodeContextJson = Schema.decodeSync(Schema.fromJsonString(LinkedRequestContext));
const decodeContextHeader = (header: string) =>
  decodeContextJson(Buffer.from(header, "base64url").toString("utf8"));

describe("LinkedRequestContext budget (properties)", () => {
  it.prop(
    "fitLinkedRequestContext never exceeds its character cap and always yields a decodable context",
    [contextArb, int(0, 4_096)],
    ([context, maxChars]) => {
      const fitted = fitLinkedRequestContext(context, maxChars);
      const full = encodeLinkedRequestContext(context);
      const minimal = encodeLinkedRequestContext({
        schemaVersion: context.schemaVersion,
        sentAt: context.sentAt,
      });
      if (fitted === undefined) {
        assert.isAbove(minimal.length, maxChars);
        return;
      }
      assert.isAtMost(fitted.length, maxChars);
      assert.match(fitted, /^[A-Za-z0-9_-]*$/);
      // base64url is ASCII, so the header's bytes equal its characters.
      assert.strictEqual(Buffer.byteLength(fitted, "utf8"), fitted.length);
      const decoded = decodeContextHeader(fitted);
      assert.strictEqual(decoded.schemaVersion, context.schemaVersion);
      assert.strictEqual(decoded.sentAt, context.sentAt);
      if (full.length <= maxChars) assert.strictEqual(fitted, full);
    },
    check(300, 60),
  );

  it.effect.prop(
    "a sent context header keeps every controlled request header inside the peer budget",
    [
      Arbitrary.all({
        context: contextArb,
        tokenLength: int(0, 9_000),
        originTitle: oneOf<string | undefined>(Arbitrary.Constant(undefined), anyString),
        senderTitle: oneOf<string | undefined>(Arbitrary.Constant(undefined), anyString),
        fill: pick(LONG_FILLS),
      }),
    ],
    ([input]) =>
      Effect.gen(function* () {
        const origin: LinkedMessageOrigin | undefined =
          input.originTitle === undefined
            ? undefined
            : {
                schemaVersion: "t3.linked-message-origin/v1",
                environmentId: "e".repeat(256),
                thread: {
                  threadId: "t".repeat(256),
                  title: input.originTitle + stretch(input.fill, 512),
                },
              };
        const { exit, harness } = yield* runCall({
          token: "x".repeat(input.tokenLength),
          script: (method, id) =>
            method === "tools/call"
              ? {
                  _tag: "json",
                  sse: false,
                  body: {
                    jsonrpc: "2.0",
                    id,
                    result: { content: [], structuredContent: { count: 1 } },
                  },
                }
              : initializeOk(id),
          call: {
            context: input.context,
            ...(origin === undefined ? {} : { origin }),
            ...(input.senderTitle === undefined
              ? {}
              : {
                  sender: {
                    environmentId: EnvironmentId.make("sender-env"),
                    threadId: ThreadId.make("sender-thread"),
                    title: input.senderTitle,
                  },
                }),
          },
        });
        assert.isTrue(Exit.isSuccess(exit));
        const toolHeaders = harness.headers[harness.sent.indexOf("tools/call")]!;
        for (const headers of harness.headers) {
          if (headers !== toolHeaders) {
            assert.isUndefined(headers[LINKED_REQUEST_CONTEXT_HEADER]);
          }
        }
        const header = toolHeaders[LINKED_REQUEST_CONTEXT_HEADER];
        if (header === undefined) return;
        assert.isAtMost(header.length, REQUEST_CONTEXT_MAX_SENT_CHARS);
        const generated = new Set(["content-type", "content-length", "b3", "traceparent"]);
        const controlled = Object.fromEntries(
          Object.entries(toolHeaders).filter(([name]) => !generated.has(name)),
        );
        assert.isAtMost(
          requestHeaderBytes(controlled) + UNCONTROLLED_HEADER_ALLOWANCE,
          PEER_REQUEST_HEADER_BUDGET,
        );
        assert.strictEqual(decodeContextHeader(header).sentAt, input.context.sentAt);
      }),
    check(120, 60),
  );
});
