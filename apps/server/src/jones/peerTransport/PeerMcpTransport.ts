import * as ToolFailures from "../../mcp/ToolFailures.ts";
import { NonBlankString, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type LINKED_SEND_RECEIPT_VERSION,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import type { PeerCallLimits, PeerMcpClient } from "../../peer/PeerMcpClient.ts";
import {
  encodeLinkedMessageOrigin,
  LINKED_MESSAGE_ORIGIN_HEADER,
  type LinkedMessageOrigin,
} from "./LinkedMessageOrigin.ts";
import * as InFlight from "./InFlight.ts";
import {
  fitLinkedRequestContext,
  LINKED_REQUEST_CONTEXT_HEADER,
  PEER_REQUEST_HEADER_BUDGET,
  REQUEST_CONTEXT_MAX_SENT_CHARS,
  requestHeaderBytes,
  UNCONTROLLED_HEADER_ALLOWANCE,
} from "./LinkedRequestContext.ts";
import { recordLinkRenewal } from "./linkRenewal.ts";
import { makeSessionAnswers } from "./sessionAnswers.ts";

export interface SendReceiptLookupInput<S extends Schema.Decoder<unknown>> {
  readonly environmentId: EnvironmentId;
  readonly expectedGeneration: string;
  readonly recordLinkMetadata?: false;
  readonly origin: LinkedMessageOrigin;
  readonly limits: PeerCallLimits;
  readonly request: {
    readonly threadId: ThreadId;
    /** The exact forwarded key captured for SEND, not a new caller key. */
    readonly clientRequestId: string;
    readonly requestDigest: string;
    readonly receiptVersion?: typeof LINKED_SEND_RECEIPT_VERSION;
  };
  readonly success: S;
}

/** Internal transport adapter; receiver availability and receipt evidence are separate. */
export const lookupSendReceipt = Effect.fn("PeerMcpTransport.lookupSendReceipt")(function* <
  S extends Schema.Decoder<unknown>,
>(client: Pick<PeerMcpClient["Service"], "call">, input: SendReceiptLookupInput<S>) {
  if (
    typeof input.expectedGeneration !== "string" ||
    input.expectedGeneration.trim().length === 0 ||
    input.origin === undefined ||
    input.origin === null
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Exact SEND receipt lookup requires its captured peer generation and origin.",
    });
  }
  return yield* client.call({
    environmentId: input.environmentId,
    expectedGeneration: input.expectedGeneration,
    ...(input.recordLinkMetadata === false ? { recordLinkMetadata: false } : {}),
    tool: "t3_thread_send_receipt_lookup",
    arguments: {
      threadId: input.request.threadId,
      clientRequestId: input.request.clientRequestId,
      requestDigest: input.request.requestDigest,
      ...(input.request.receiptVersion === undefined
        ? {}
        : { receiptVersion: input.request.receiptVersion }),
    },
    limits: input.limits,
    origin: input.origin,
    success: input.success,
  });
});

/** The protocol negotiated by this client with the peer's `/mcp`. */
const PROTOCOL_VERSION = "2025-06-18";
// Remote waits run up to 45 seconds; leave 15 seconds for transport and body draining.
const POST_TIMEOUT_MS = 60_000;
const Envelope = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.Union([Schema.Number, Schema.String]),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(
    Schema.Struct({
      code: Schema.Number,
      message: Schema.String,
      data: Schema.optional(Schema.Unknown),
    }),
  ),
});
const ToolResult = Schema.Struct({
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  ),
  structuredContent: Schema.optional(Schema.Unknown),
  isError: Schema.optional(Schema.Boolean),
});
const Initialization = Schema.Struct({
  protocolVersion: Schema.Literal(PROTOCOL_VERSION),
  capabilities: Schema.Record(Schema.String, Schema.Unknown),
  serverInfo: Schema.Struct({ name: Schema.String, version: Schema.String }),
});
const Failure = Schema.Struct({
  code: OrchestratorMcpFailure.fields.code,
  message: Schema.String,
  details: OrchestratorMcpFailure.fields.details,
  remoteAdmission: OrchestratorMcpFailure.fields.remoteAdmission,
  deliveryDisposition: OrchestratorMcpFailure.fields.deliveryDisposition,
});
const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeSessionKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String])),
);
const decodeEnvelope = Schema.decodeUnknownEffect(Envelope);
const decodeToolResult = Schema.decodeUnknownEffect(ToolResult);
const decodeInitialization = Schema.decodeUnknownEffect(Initialization);
const decodeFailure = Schema.decodeUnknownOption(Failure);
const invalidLinkedOrigin = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Literal("invalid_linked_message_origin") })),
);
const TaggedFailureMessage = Schema.Struct({
  _tag: NonBlankString,
  message: NonBlankString,
});
const decodeTaggedFailureMessage = Schema.decodeUnknownOption(TaggedFailureMessage);
const decodeTextTaggedFailureMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(TaggedFailureMessage),
);
const decodeTextFailure = Schema.decodeUnknownOption(Schema.fromJsonString(Failure));
/**
 * Failures the peer itself answered with: an authenticated reply that refuses
 * this one call. The link works, so they must not be recorded as a link failure.
 */
const peerRefusals = new WeakSet<object>();
const peerRefusal = (fields: ConstructorParameters<typeof OrchestratorMcpFailure>[0]) => {
  const failure = new OrchestratorMcpFailure(fields);
  peerRefusals.add(failure);
  return ToolFailures.atStage(failure, "peer_refusal");
};
const malformed = () =>
  ToolFailures.atStage(
    new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "The linked environment answered in an unexpected shape.",
    }),
    "peer_response",
  );

/** What is known about a lost transport. `unreachable` names the peer and the addresses that stayed silent. */
const TransportLoss = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("unreachable"),
    label: Schema.String,
    urls: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("unreachableDetail"),
    detail: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("sessionNotStarted") }),
  Schema.Struct({ kind: Schema.Literal("replyLost") }),
  Schema.Struct({ kind: Schema.Literal("timeout") }),
  Schema.Struct({
    kind: Schema.Literal("gateway"),
    status: Schema.Number,
    toolRequestSent: Schema.Boolean,
  }),
]);
type TransportLoss = typeof TransportLoss.Type;

const NOT_RUN = "The call did not run there.";
const MAY_HAVE_RUN = "The call was not replayed and may still have run there.";
const RETRY_NOT_RUN = "Retry once in a moment. If it fails again, tell the user.";
const RETRY_OUTCOME_UNKNOWN =
  "Retry a read once. Reconcile a send or launch with the linked environment. If it confirms the operation did not run, retry with the same operation key. If the outcome remains unknown, tell the user.";

/** What happened and whether the call can have run there, in words a user reads too. */
const diagnose = (loss: TransportLoss) => {
  switch (loss.kind) {
    case "unreachable":
      return `${PeerLinks.didNotAnswer(loss)} It may be offline or asleep, or its address may have changed, and the call did not run there.`;
    case "unreachableDetail":
      return `${loss.detail} It may be offline or asleep, or its address may have changed, and the call did not run there.`;
    case "sessionNotStarted":
      return `The linked environment answered a reachability check, then did not start a session. It may be waking up or restarting. ${NOT_RUN}`;
    case "replyLost":
      return `The connection to the linked environment dropped before its reply arrived. ${MAY_HAVE_RUN}`;
    case "timeout":
      return `The linked environment timed out. ${MAY_HAVE_RUN}`;
    case "gateway":
      return `The linked environment's address answered HTTP ${loss.status} instead of T3 Code. That is usually a tunnel or proxy reporting that T3 Code there is down, restarting, or took too long. ${loss.toolRequestSent ? MAY_HAVE_RUN : NOT_RUN}`;
  }
};

/** What the agent that asked should do next. A user is never shown this. */
const advise = (loss: TransportLoss) => {
  if (loss.kind === "unreachable" || loss.kind === "unreachableDetail") {
    return "Retrying right away rarely helps: go on with other work and try again later, or tell the user it is unreachable.";
  }
  return loss.kind === "replyLost" ||
    loss.kind === "timeout" ||
    (loss.kind === "gateway" && loss.toolRequestSent)
    ? RETRY_OUTCOME_UNKNOWN
    : RETRY_NOT_RUN;
};

/**
 * A lost transport. Its `message` is for the agent that asked: what kind of failure it was,
 * whether the call can have run there, and how to proceed without blindly replaying mutations.
 * `diagnosis` is the same without the agent advice, for a user.
 */
export class PeerTransportFailure extends OrchestratorMcpFailure.extend<PeerTransportFailure>(
  "PeerTransportFailure",
)({ loss: TransportLoss, cause: Schema.optionalKey(Schema.Defect()) }) {
  static from(loss: TransportLoss, cause?: PeerLinkError) {
    const unreachable = loss.kind === "unreachable" || loss.kind === "unreachableDetail";
    return ToolFailures.atStage(
      new PeerTransportFailure({
        code: "orchestration_error",
        message: `${diagnose(loss)} ${advise(loss)}`,
        ...(unreachable ? { deliveryDisposition: "destination_unreachable" as const } : {}),
        loss,
        ...(cause === undefined ? {} : { cause }),
      }),
      unreachable
        ? "discovery"
        : loss.kind === "sessionNotStarted"
          ? "handshake"
          : loss.kind === "replyLost"
            ? "reply_lost"
            : loss.kind === "timeout"
              ? "timeout"
              : loss.toolRequestSent
                ? "gateway_after_send"
                : "gateway_before_send",
    );
  }
  get diagnosis() {
    return diagnose(this.loss);
  }
}

/** Whether `failure` means the peer could not be reached or answered no usable reply, as opposed to the peer refusing. */
export const isPeerTransportFailure = Schema.is(PeerTransportFailure);

/** Shared by live peer calls and the linked-environment eval fixtures. */
export const peerTransportFailures = {
  unreachable: (detail: string) => PeerTransportFailure.from({ kind: "unreachableDetail", detail }),
  sessionNotStarted: () => PeerTransportFailure.from({ kind: "sessionNotStarted" }),
  replyLost: () => PeerTransportFailure.from({ kind: "replyLost" }),
};

/** A peer link problem, as the agent that asked hears it. */
const fromLinkError = (error: PeerLinkError) =>
  PeerLinks.isLinkedPeerSilent(error)
    ? PeerTransportFailure.from(
        { kind: "unreachable", label: error.label, urls: error.urls },
        error,
      )
    : error.reason === "unreachable"
      ? PeerTransportFailure.from({ kind: "unreachableDetail", detail: error.message }, error)
      : ToolFailures.atStage(
          new OrchestratorMcpFailure({
            code:
              error.reason === "unknown_link"
                ? "invalid_request"
                : error.reason === "expired" || error.reason === "incompatible"
                  ? "capability_denied"
                  : "orchestration_error",
            message: error.message,
          }),
          "discovery",
        );

const linkedEnvironmentsOffThere = ToolFailures.atStage(
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "The linked environment has linked environments turned off. A managed policy there may turn them off, or it may run an older Jones Code version: update it.",
  }),
  "peer_refusal",
);

/** JSON-RPC invalid params: how Effect's MCP server refuses a tools/call before any handler. */
const INVALID_PARAMS = -32602;

/**
 * The peer's words for a call Effect's MCP server refused before any handler ran: a tool it
 * does not offer this caller, or arguments its parameter schema rejected. Any other untyped
 * RPC error, including other `-32602` text a handler can raise, stays uncertain.
 */
const refusedBeforeDispatch = (
  error: { readonly code: number; readonly message: string },
  tool: string,
) => {
  if (error.code !== INVALID_PARAMS) return undefined;
  if (error.message === `Tool '${tool}' not found`) return `Unknown tool: ${tool}`;
  return error.message.startsWith(`Invalid parameters for tool '${tool}': `)
    ? error.message
    : undefined;
};

/** Decodes the one JSON-RPC response for `id`; exported for its property tests. */
export const readEnvelope = Effect.fn("PeerMcpTransport.readEnvelope")(function* (
  response: { readonly headers: Readonly<Record<string, string>>; readonly text: string },
  id: number,
  tool?: string,
) {
  const text = response.text;
  const raw = yield* Effect.try({
    try: () => {
      if (!response.headers["content-type"]?.toLowerCase().includes("text/event-stream")) {
        return decodeJson(text);
      }
      // Each SSE event is one message; only its own data lines may be joined.
      const matches: Array<unknown> = [];
      for (const event of text
        .split(/\r\n|\r|\n/)
        .join("\n")
        .split("\n\n")) {
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:") || line === "data")
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (data === "") continue;
        const message = decodeJson(data);
        if (
          typeof message !== "object" ||
          message === null ||
          !("jsonrpc" in message) ||
          message.jsonrpc !== "2.0"
        ) {
          throw new Error("Invalid JSON-RPC event");
        }
        if ("id" in message) {
          if (message.id === id) matches.push(message);
        } else if (!("method" in message) || typeof message.method !== "string") {
          throw new Error("Invalid JSON-RPC notification");
        }
      }
      if (matches.length !== 1) throw new Error("Missing or duplicate response");
      return matches[0];
    },
    catch: malformed,
  });
  const envelope = yield* decodeEnvelope(raw).pipe(Effect.mapError(malformed));
  if (
    envelope.id !== id ||
    Object.hasOwn(envelope, "result") === Object.hasOwn(envelope, "error")
  ) {
    return yield* malformed();
  }
  if (envelope.error !== undefined) {
    const refused = decodeFailure(envelope.error.data);
    const notDispatched =
      refused._tag === "None" && tool !== undefined
        ? refusedBeforeDispatch(envelope.error, tool)
        : undefined;
    if (notDispatched !== undefined) {
      return yield* peerRefusal({ code: "invalid_request", message: notDispatched });
    }
    return yield* refused._tag === "Some"
      ? peerRefusal(refused.value)
      : ToolFailures.atStage(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message:
              "The linked environment reported an unrecognized RPC error. The call was not replayed; its outcome remains uncertain.",
          }),
          "peer_response",
        );
  }
  return envelope;
});

export const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const ids = yield* Ref.make(0);
  const nextId = Ref.getAndUpdate(ids, (current) => current + 1);
  interface SessionEntry {
    readonly environmentId: EnvironmentId;
    readonly generation: string;
    session?: { readonly id: string };
  }
  const sessions = new Map<string, SessionEntry>();
  yield* Effect.addFinalizer(() => Effect.sync(() => sessions.clear()));

  const hasLiveSession = (environmentId: EnvironmentId, generation: string) => {
    for (const entry of sessions.values()) {
      if (
        entry.environmentId === environmentId &&
        entry.generation === generation &&
        entry.session !== undefined
      ) {
        return true;
      }
    }
    return false;
  };

  const answers = makeSessionAnswers();

  const post = (
    url: string,
    token: string,
    body: unknown,
    headers: Record<string, string>,
    phase: "handshake" | "tool",
  ) =>
    httpClient
      .execute(
        HttpClientRequest.post(`${url}/mcp`).pipe(
          HttpClientRequest.setHeaders({
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...headers,
          }),
          HttpClientRequest.setBody(HttpBody.text(JSON.stringify(body), "application/json")),
        ),
      )
      .pipe(
        // Resolve verified the original destination; a redirect has not proved peer identity.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        // Drain even error and notification bodies so connections can be reused.
        Effect.flatMap((response) =>
          response.text.pipe(
            Effect.map((text) => ({ status: response.status, headers: response.headers, text })),
          ),
        ),
        Effect.catchTags({
          HttpClientError: () =>
            Effect.fail(
              phase === "handshake"
                ? peerTransportFailures.sessionNotStarted()
                : peerTransportFailures.replyLost(),
            ),
        }),
        // Only the handshake can establish that a tool timeout happened before dispatch.
        Effect.timeoutOrElse({
          duration: POST_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(
              phase === "handshake"
                ? peerTransportFailures.sessionNotStarted()
                : PeerTransportFailure.from({ kind: "timeout" }),
            ),
        }),
        Effect.flatMap((response) => {
          if (response.status >= 300 && response.status < 400)
            return Effect.fail(
              ToolFailures.atStage(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message:
                    "The linked environment redirected the request. Verify its address before retrying.",
                }),
                "peer_response",
              ),
            );
          if (response.status === 403) return Effect.fail(linkedEnvironmentsOffThere);
          if (response.status === 401)
            return Effect.fail(
              ToolFailures.atStage(
                new OrchestratorMcpFailure({
                  code: "capability_denied",
                  message:
                    "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
                }),
                "handshake",
              ),
            );
          if (response.status >= 500)
            return Effect.fail(
              PeerTransportFailure.from({
                kind: "gateway",
                status: response.status,
                toolRequestSent: phase === "tool",
              }),
            );
          return Effect.succeed(response);
        }),
      );

  const openSession = Effect.fn("PeerMcpTransport.openSession")(
    function* (url: string, token: string, limitHeader: Record<string, string>) {
      const id = yield* nextId;
      const initialized = yield* post(
        url,
        token,
        {
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "t3code-peer", version: "1" },
          },
        },
        limitHeader,
        "handshake",
      );
      const sessionId = initialized.headers["mcp-session-id"];
      if (initialized.status !== 200 || !sessionId)
        return yield* ToolFailures.atStage(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `The linked environment refused to start an MCP session (HTTP ${initialized.status}).`,
          }),
          "handshake",
        );
      const envelope = yield* readEnvelope(initialized, id);
      yield* decodeInitialization(envelope.result).pipe(Effect.mapError(malformed));
      const notified = yield* post(
        url,
        token,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        {
          ...limitHeader,
          "mcp-session-id": sessionId,
          "mcp-protocol-version": PROTOCOL_VERSION,
        },
        "handshake",
      );
      if (notified.status !== 200 && notified.status !== 202)
        return yield* ToolFailures.atStage(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `The linked environment refused MCP initialization (HTTP ${notified.status}).`,
          }),
          "handshake",
        );
      return {
        id: sessionId,
        linkExpiresAt: initialized.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER],
      };
    },
    // Only the handshake is bounded by the route's probe time: a tool call keeps its own
    // per-request deadline, which covers a supported remote wait.
    (effect, url) =>
      Effect.timeoutOrElse(effect, {
        duration: PeerLinks.probeTimeout(url),
        orElse: () => Effect.fail(peerTransportFailures.sessionNotStarted()),
      }),
  );

  const openings = yield* InFlight.make<
    { readonly id: string },
    Effect.Error<ReturnType<typeof openSession>>
  >();
  const changed = () =>
    new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The peer link changed; not dispatched. Resolve the current link before retrying.",
    });
  const checkGeneration = (
    environmentId: EnvironmentId,
    generation: string,
    current: Option.Option<string>,
  ) =>
    Option.isNone(current)
      ? Effect.fail(
          fromLinkError(
            new PeerLinkError({
              reason: "unknown_link",
              message: `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`,
            }),
          ),
        )
      : current.value === generation
        ? Effect.void
        : Effect.fail(changed());
  const requireCurrent = (environmentId: EnvironmentId, generation: string) =>
    links.currentGeneration(environmentId).pipe(
      Effect.mapError(fromLinkError),
      Effect.flatMap((current) => checkGeneration(environmentId, generation, current)),
    );
  const retireObsolete = Effect.fn("PeerMcpTransport.retireObsolete")(function* (
    environmentId: EnvironmentId,
  ) {
    // Snapshot before the SQL read: stale cleanup can only remove those exact entries.
    const observed = [...sessions].filter(([, entry]) => entry.environmentId === environmentId);
    const current = yield* links
      .currentGeneration(environmentId)
      .pipe(Effect.mapError(fromLinkError));
    for (const [key, entry] of observed) {
      if (
        (Option.isNone(current) || entry.generation !== current.value) &&
        sessions.get(key) === entry
      ) {
        sessions.delete(key);
        openings.forget(key);
      }
    }
    return current;
  });
  const sessionFor = Effect.fn("PeerMcpTransport.sessionFor")(function* (
    environmentId: EnvironmentId,
    resolved: PeerLinks.ResolvedPeerLink,
    limitHeader: Record<string, string>,
    recordRenewal: (linkExpiresAt: string | undefined) => Effect.Effect<void>,
  ) {
    const current = yield* retireObsolete(environmentId);
    yield* checkGeneration(environmentId, resolved.generation, current);
    const key = encodeSessionKey([
      environmentId,
      resolved.url,
      resolved.token,
      resolved.generation,
    ]);
    let entry = sessions.get(key);
    if (entry === undefined) {
      entry = { environmentId, generation: resolved.generation };
      sessions.set(key, entry);
    }
    const own = entry;
    const warm = own.session !== undefined;
    const session =
      own.session ??
      (yield* openings.run(
        key,
        Effect.gen(function* () {
          if (own.session !== undefined) return own.session;
          const { id, linkExpiresAt } = yield* openSession(
            resolved.url,
            resolved.token,
            limitHeader,
          );
          // Kept even if the call that follows is lost, and outside the handshake's deadline.
          yield* recordRenewal(linkExpiresAt);
          yield* requireCurrent(environmentId, resolved.generation);
          if (sessions.get(key) !== own) return yield* changed();
          own.session = { id };
          // A new session can mean the peer restarted, possibly as another version.
          answers.forget(environmentId);
          return own.session;
        }).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (Exit.isFailure(exit) && sessions.get(key) === own) sessions.delete(key);
            }),
          ),
        ),
      ));
    return { key, entry: own, session, warm };
  });

  const call: PeerMcpClient["Service"]["call"] = Effect.fn("PeerMcpTransport.call")(
    function* (input) {
      if (input.reuseForSession) {
        const current = yield* links
          .currentGeneration(input.environmentId)
          .pipe(Effect.mapError(fromLinkError));
        const cachedGeneration =
          Option.isSome(current) &&
          (input.expectedGeneration === undefined || current.value === input.expectedGeneration)
            ? current.value
            : undefined;
        if (
          cachedGeneration !== undefined &&
          hasLiveSession(input.environmentId, cachedGeneration)
        ) {
          const held = answers.read(input.environmentId, cachedGeneration, input.tool);
          if (held !== undefined) return held.value as (typeof input.success)["Type"];
        }
      }
      let outcomeGeneration: string | undefined;
      const recordLinkMetadata = input.recordLinkMetadata !== false;
      return yield* Effect.gen(function* () {
        if (!recordLinkMetadata && input.expectedGeneration !== undefined)
          yield* requireCurrent(input.environmentId, input.expectedGeneration);
        const resolved = yield* links
          .resolve(
            input.environmentId,
            recordLinkMetadata ? undefined : { recordLinkMetadata: false },
          )
          .pipe(
            Effect.mapError(fromLinkError),
            Effect.tapError(() => retireObsolete(input.environmentId).pipe(Effect.ignore)),
          );
        if (
          input.expectedGeneration !== undefined &&
          input.expectedGeneration !== resolved.generation
        ) {
          return yield* changed();
        }
        if (recordLinkMetadata) outcomeGeneration = resolved.generation;
        // A lookup leaves the stored link as it is; the next ordinary call keeps the later end.
        const recordRenewal = (linkExpiresAt: string | undefined) =>
          recordLinkMetadata ? recordLinkRenewal(links, resolved, linkExpiresAt) : Effect.void;
        const limitHeader = {
          [McpInvocationContext.MODE_LIMIT_HEADER]: `${input.limits.runtimeMode}/${input.limits.interactionMode}`,
        };
        const {
          key: sessionKey,
          entry,
          session,
          warm,
        } = yield* sessionFor(input.environmentId, resolved, limitHeader, recordRenewal);
        const hold = answers.recorder(input.environmentId, resolved.generation);
        const id = yield* nextId;
        if (!warm) yield* requireCurrent(input.environmentId, resolved.generation);
        const headers: Record<string, string> = {
          ...limitHeader,
          ...(input.sender === undefined
            ? {}
            : {
                [McpInvocationContext.SENDER_THREAD_HEADER]: [
                  input.sender.environmentId,
                  input.sender.threadId,
                  Array.from(input.sender.title).slice(0, 200).join(""),
                ]
                  .map((part) => encodeURIComponent(part.toWellFormed()))
                  .join("/"),
              }),
          ...(input.questionCursor === undefined
            ? {}
            : { [McpInvocationContext.QUESTION_CURSOR_HEADER]: input.questionCursor }),
          ...(input.origin === undefined
            ? {}
            : { [LINKED_MESSAGE_ORIGIN_HEADER]: encodeLinkedMessageOrigin(input.origin) }),
          // The peer keeps the name this environment paired with; this one follows a rename.
          [McpInvocationContext.LINK_LABEL_HEADER]: encodeURIComponent(
            `${PeerLinks.LINK_CLIENT_NAME_PREFIX}${(yield* environment.getDescriptor).label}`.toWellFormed(),
          ),
          "mcp-session-id": session.id,
          "mcp-protocol-version": PROTOCOL_VERSION,
        };
        if (input.context !== undefined) {
          const room =
            PEER_REQUEST_HEADER_BUDGET -
            UNCONTROLLED_HEADER_ALLOWANCE -
            requestHeaderBytes({
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${resolved.token}`,
              ...headers,
            }) -
            (Buffer.byteLength(LINKED_REQUEST_CONTEXT_HEADER, "utf8") + 4);
          const fitted =
            room > 0
              ? fitLinkedRequestContext(
                  input.context,
                  Math.min(REQUEST_CONTEXT_MAX_SENT_CHARS, room),
                )
              : undefined;
          if (fitted !== undefined) headers[LINKED_REQUEST_CONTEXT_HEADER] = fitted;
        }
        const response = yield* post(
          resolved.url,
          resolved.token,
          {
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: input.tool, arguments: input.arguments },
          },
          headers,
          "tool",
        );
        yield* recordRenewal(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]);
        if (response.status === 404) {
          yield* Effect.sync(() => {
            if (sessions.get(sessionKey) === entry && entry.session === session) {
              sessions.delete(sessionKey);
            }
          });
          // HTTP failure does not prove that a mutation was not committed remotely.
          return yield* ToolFailures.atStage(
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message:
                "The linked environment lost the MCP session (HTTP 404). The call was not replayed. Reconcile its outcome before explicitly retrying with the same operation key.",
            }),
            "peer_response",
          );
        }
        if (
          response.status === 400 &&
          (input.origin?.thread?.threadId.length ?? 0) > 256 &&
          Option.isSome(invalidLinkedOrigin(response.text))
        )
          return yield* peerRefusal({
            code: "capability_denied",
            message:
              "The linked environment rejected the long sender thread ID. Update both environments before retrying.",
          });
        if (response.status !== 200)
          return yield* ToolFailures.atStage(
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `The linked environment answered HTTP ${response.status}.`,
            }),
            "peer_response",
          );
        const envelope = yield* readEnvelope(response, id, input.tool);
        const result = yield* decodeToolResult(envelope.result).pipe(Effect.mapError(malformed));
        const text = result.content
          .filter((part) => part.type === "text")
          .map((part) => part.text ?? "")
          .join("");
        const hasStructured = Object.hasOwn(result, "structuredContent");
        if (result.isError === true) {
          // A refusal keeps the peer's own code, so the agent sees why it was refused.
          const refused = hasStructured
            ? decodeFailure(result.structuredContent)
            : decodeTextFailure(text);
          const taggedMessage = hasStructured
            ? decodeTaggedFailureMessage(result.structuredContent)
            : decodeTextTaggedFailureMessage(text);
          return yield* peerRefusal(
            refused._tag === "Some"
              ? refused.value
              : {
                  code: "orchestration_error",
                  message:
                    taggedMessage._tag === "Some"
                      ? taggedMessage.value.message
                      : text || "The linked environment refused the call.",
                },
          );
        }
        // The peer encodes with this JSON form, which sends an optional field held as `undefined` as null.
        const success = Schema.toCodecJson(input.success);
        const value = yield* (
          hasStructured
            ? Schema.decodeUnknownEffect(success)(result.structuredContent)
            : Schema.decodeEffect(Schema.fromJsonString(success))(text)
        ).pipe(
          Effect.mapError(() =>
            ToolFailures.atStage(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message:
                  "The linked environment's answer did not match this version. Update both environments.",
              }),
              "peer_response",
            ),
          ),
        );
        if (input.reuseForSession) hold(input.tool, value);
        return value;
      }).pipe(
        // Anything but the peer's own refusal can be a peer that went away and comes back changed.
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (!peerRefusals.has(error)) answers.forget(input.environmentId);
          }),
        ),
        Effect.tapError((error) =>
          outcomeGeneration === undefined
            ? Effect.void
            : links.recordOutcome(input.environmentId, outcomeGeneration, {
                // A refusal is still an answer: the link works, so only this call fails.
                error: peerRefusals.has(error) ? null : error.message,
              }),
        ),
        Effect.tap(() =>
          outcomeGeneration === undefined
            ? Effect.void
            : links.recordOutcome(input.environmentId, outcomeGeneration, { error: null }),
        ),
      );
    },
  );
  return { call };
});
