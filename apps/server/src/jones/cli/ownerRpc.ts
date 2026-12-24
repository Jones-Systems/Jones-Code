import * as NodeSocket from "@effect/platform-node/NodeSocket";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as GlobalFlag from "effect/cli/GlobalFlag";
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

const SESSION_TTL = Duration.minutes(5);

export type WsClient = RpcClient.FromGroup<typeof WsRpcGroup, RpcClientError.RpcClientError>;
class OwnerServerNotRunning extends Schema.TaggedError<OwnerServerNotRunning>()(
  "OwnerServerNotRunning",
  { detail: Schema.String },
) {}

export const isOwnerServerNotRunning = Schema.is(OwnerServerNotRunning);

/** The `/ws` URL of the server at `origin` for this client's orchestration protocol. */
export const rpcSocketUrl = (origin: string, ticket?: string) => {
  const url = new URL("/ws", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  if (ticket !== undefined) url.searchParams.set("wsTicket", ticket);
  return url.href;
};

/** An RPC client on the `/ws` socket at `url`, open for the scope. Errors surface per call. */
export const openRpcClient = Effect.fn("ownerRpc.openRpcClient")(function* (url: string) {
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
  const client: WsClient = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(protocol));
  return client;
});

export const connectOwnerRpc = Effect.fn("ownerRpc.connectLocalServer")(function* (
  flags: { readonly baseDir: Option.Option<string> },
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  identity: { readonly subject: string; readonly label: string },
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  // Resolving the data directory can log; keep stdout clean for --json.
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  const runtime = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtime)) {
    return yield* new OwnerServerNotRunning({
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
        ...identity,
        ttl: SESSION_TTL,
      }),
      ({ sessionId }) =>
        environmentAuth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
    );
    const issued = yield* environmentAuth.issueWebSocketTicket(session, { use: "rpc" });
    return Redacted.value(issued.ticket);
  }).pipe(Effect.provide(auth));
  const client = yield* openRpcClient(rpcSocketUrl(origin, ticket));
  return { origin, client };
});
