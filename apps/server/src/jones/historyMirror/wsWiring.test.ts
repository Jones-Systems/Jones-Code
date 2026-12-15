// Settings → Connections reaches the history mirror over /ws. These tests drive the real Ws.layer
// with the mirror provided the way server.ts provides it: to the route layers, not to
// HttpRouter.serve. A per-socket `Effect.serviceOption(HistoryMirror)` cannot see a service that
// only the route layer's construction received, and its `R = never` hides that from the compiler.
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, WsRpcGroup } from "@t3tools/contracts";
import { HistoryMirrorError } from "@t3tools/contracts/jones/historyMirror";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { serveHistoryMirrorWs } from "./wsServer.testkit.ts";

const SOURCE = EnvironmentId.make("synthetic-ws-mirror-source");
const MIRROR = EnvironmentId.make("synthetic-ws-mirror-peer");

/** Serves /ws with server.ts's composition: the mirror reaches the route layer, not the server. */
const connect = (options: { readonly mirror: boolean }) =>
  Effect.gen(function* () {
    const { rpcUrl } = yield* serveHistoryMirrorWs(options);
    const protocol = yield* Layer.build(
      Layer.effect(
        RpcClient.Protocol,
        RpcClient.makeProtocolSocket({ retryTransientErrors: false }),
      ).pipe(
        Layer.provide(
          Layer.merge(
            Socket.layerWebSocket(rpcUrl).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)),
            RpcSerialization.layerJson,
          ),
        ),
      ),
    );
    return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(protocol));
  });

const isHistoryMirrorError = Schema.is(HistoryMirrorError);
const failureReason = (exit: Exit.Exit<unknown, unknown>) => {
  const error = Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : exit;
  return isHistoryMirrorError(error) ? error.reason : error;
};

describe("history mirror over /ws", () => {
  it.live("reaches the server's mirror for every mirror RPC", () =>
    Effect.gen(function* () {
      const client = yield* connect({ mirror: true });

      assert.deepStrictEqual(yield* client["jones.historyMirror.listSubscriptions"]({}), {
        subscriptions: [],
      });
      const subscription = yield* client["jones.historyMirror.setSubscription"]({
        sourceEnvironmentId: SOURCE,
        enabled: true,
      });
      assert.strictEqual(subscription.sourceEnvironmentId, SOURCE);
      assert.isTrue(subscription.enabled);
      const synced = yield* client["jones.historyMirror.syncNow"]({ sourceEnvironmentId: SOURCE });
      assert.strictEqual(synced.sourceEnvironmentId, SOURCE);
      // Only the mirror's own sync burst records an attempt.
      assert.isNotNull(synced.lastAttemptAt);
      const listed = yield* client["jones.historyMirror.listSubscriptions"]({});
      assert.deepStrictEqual(
        listed.subscriptions.map((row) => row.sourceEnvironmentId),
        [SOURCE],
      );

      assert.deepStrictEqual(yield* client["jones.historyMirror.listRoutes"]({}), { routes: [] });
      const { route } = yield* client["jones.historyMirror.setRoute"]({
        sourceEnvironmentId: SOURCE,
        mirrorEnvironmentId: MIRROR,
      });
      assert.strictEqual(route?.mirrorEnvironmentId, MIRROR);
      const routes = yield* client["jones.historyMirror.listRoutes"]({});
      assert.deepStrictEqual(
        routes.routes.map((row) => [row.sourceEnvironmentId, row.mirrorEnvironmentId]),
        [[SOURCE, MIRROR]],
      );

      const purge = yield* client["jones.historyMirror.purgeMirror"]({
        sourceEnvironmentId: SOURCE,
      });
      assert.isBoolean(purge.purged);
      assert.deepStrictEqual(yield* client["jones.historyMirror.listGrants"]({}), { grants: [] });
    }).pipe(Effect.scoped),
  );

  it.live("answers unavailable for mirror RPCs when a reduced server has no mirror", () =>
    Effect.gen(function* () {
      const client = yield* connect({ mirror: false });

      // Grants live in SQL alone and keep working.
      assert.deepStrictEqual(yield* client["jones.historyMirror.listGrants"]({}), { grants: [] });
      const exits: ReadonlyArray<Exit.Exit<unknown, unknown>> = [
        yield* Effect.exit(client["jones.historyMirror.listSubscriptions"]({})),
        yield* Effect.exit(
          client["jones.historyMirror.setSubscription"]({
            sourceEnvironmentId: SOURCE,
            enabled: true,
          }),
        ),
        yield* Effect.exit(client["jones.historyMirror.syncNow"]({ sourceEnvironmentId: SOURCE })),
        yield* Effect.exit(
          client["jones.historyMirror.purgeMirror"]({ sourceEnvironmentId: SOURCE }),
        ),
        yield* Effect.exit(client["jones.historyMirror.listRoutes"]({})),
        yield* Effect.exit(
          client["jones.historyMirror.setRoute"]({
            sourceEnvironmentId: SOURCE,
            mirrorEnvironmentId: MIRROR,
          }),
        ),
      ];
      assert.deepStrictEqual(exits.map(failureReason), Array(exits.length).fill("unavailable"));
    }).pipe(Effect.scoped),
  );
});
