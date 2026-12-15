import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  type AuthEnvironmentScope,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { GlobalFlag } from "effect/cli";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { resolveCliAuthConfig } from "../../cli/config.ts";
import * as ServerConfig from "../../config.ts";
import { readLiveServerRuntimeState } from "../../serverRuntimeState.ts";

/**
 * The CLI reaches the server over the authenticated `/ws` RPC route, so RpcAuthorization checks
 * every call: a short-lived session holding only the command's scopes spends one `rpc` ticket and
 * is revoked when the command ends. It never opens the server's database.
 */

export const HISTORY_MIRROR_CLI_SUBJECT = "jones-history-mirror-cli";
const SESSION_TTL = Duration.minutes(5);

/** Every failure the CLI reports. `code` is stable for `--json` callers. */
export const HistoryMirrorCliErrorCode = Schema.Literals([
  "usage",
  "confirmation_required",
  "server_not_running",
  "unreachable",
  "timeout",
  "denied",
  "not_found",
  "ambiguous",
  "unexpected",
  "unavailable",
  "conflict",
  "inactive_link",
  "invalid_request",
]);
export type HistoryMirrorCliErrorCode = typeof HistoryMirrorCliErrorCode.Type;

export class HistoryMirrorCliError extends Schema.TaggedError<HistoryMirrorCliError>()(
  "HistoryMirrorCliError",
  {
    code: HistoryMirrorCliErrorCode,
    detail: Schema.String,
    requiredScope: Schema.optional(Schema.String),
  },
) {
  // The command prints the one-line message itself, so the runtime does not log a stack.
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

export const isHistoryMirrorCliError = Schema.is(HistoryMirrorCliError);

type WsClient = RpcClient.FromGroup<typeof WsRpcGroup, RpcClientError.RpcClientError>;

/** The RPCs the CLI calls: the eight mirror controls and the linked environments' names. */
export type HistoryMirrorRpcClient = Pick<
  WsClient,
  | "jones.historyMirror.listGrants"
  | "jones.historyMirror.setGrant"
  | "jones.historyMirror.listSubscriptions"
  | "jones.historyMirror.setSubscription"
  | "jones.historyMirror.syncNow"
  | "jones.historyMirror.purgeMirror"
  | "jones.historyMirror.listRoutes"
  | "jones.historyMirror.setRoute"
  | "peerLinks.names"
>;

export interface HistoryMirrorConnection {
  readonly origin: string;
  readonly client: HistoryMirrorRpcClient;
}

export interface HistoryMirrorConnectionFlags {
  readonly baseDir: Option.Option<string>;
}

/** The `/ws` URL of the server at `origin` for this client's orchestration protocol. */
export const rpcSocketUrl = (origin: string, ticket?: string) => {
  const url = new URL("/ws", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  if (ticket !== undefined) url.searchParams.set("wsTicket", ticket);
  return url.href;
};

/** An RPC client on the `/ws` socket at `url`, open for the scope. Errors surface per call. */
export const openRpcClient = Effect.fn("historyMirror.cli.openRpcClient")(function* (url: string) {
  const protocol = yield* Layer.build(
    Layer.effect(
      RpcClient.Protocol,
      RpcClient.makeProtocolSocket({ retryTransientErrors: false }),
    ).pipe(
      Layer.provide(
        Layer.merge(
          Socket.layerWebSocket(url).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)),
          RpcSerialization.layerJson,
        ),
      ),
    ),
  );
  const client: HistoryMirrorRpcClient = yield* RpcClient.make(WsRpcGroup).pipe(
    Effect.provide(protocol),
  );
  return client;
});

const connectLocalServerUnmapped = Effect.fn("historyMirror.cli.connectLocalServer")(function* (
  flags: HistoryMirrorConnectionFlags,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  // Resolving the data directory can log; keep stdout clean for --json.
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  const runtime = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtime)) {
    return yield* new HistoryMirrorCliError({
      code: "server_not_running",
      detail: "No running Jones Code server uses " + config.baseDir + ". Start it, then retry.",
    });
  }
  const origin = runtime.value.origin;
  const auth = yield* Layer.build(
    EnvironmentAuth.layerRuntime.pipe(
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
    ),
  );
  const ticket = yield* Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* Effect.acquireRelease(
      environmentAuth.issueSession({
        scopes,
        subject: HISTORY_MIRROR_CLI_SUBJECT,
        label: "Jones Code history mirror CLI",
        ttl: SESSION_TTL,
      }),
      ({ sessionId }) =>
        environmentAuth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
    );
    const issued = yield* environmentAuth.issueWebSocketTicket(session, { use: "rpc" });
    return Redacted.value(issued.ticket);
  }).pipe(Effect.provide(auth));
  const client = yield* openRpcClient(rpcSocketUrl(origin, ticket));
  return { origin, client } satisfies HistoryMirrorConnection;
});

/**
 * Connects to the running server of this data directory as a session holding `scopes`. The
 * session and socket live until the caller's scope closes.
 */
export const connectLocalServer = (
  flags: HistoryMirrorConnectionFlags,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) =>
  connectLocalServerUnmapped(flags, scopes).pipe(
    Effect.mapError((cause) =>
      isHistoryMirrorCliError(cause)
        ? cause
        : new HistoryMirrorCliError({
            code: "unavailable",
            detail:
              "Could not sign in to the local server: " +
              (Predicate.hasProperty(cause, "message") ? String(cause.message) : String(cause)),
          }),
    ),
  );
