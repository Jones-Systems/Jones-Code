import { EnvironmentRpcRequestObserver } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { acknowledgeRpcRequest, trackRpcRequestSent } from "./requestLatencyState";

let nextObservedRpcRequestId = 0;

/** Feeds every environment RPC to the slow-request tracker until the server acknowledges it. */
export const layerSlowRpcRequestObserver = Layer.succeed(
  EnvironmentRpcRequestObserver,
  EnvironmentRpcRequestObserver.of({
    // Every RPC passes through this observer; the request owns its span.
    observe: Effect.fnUntraced(function* (request) {
      return yield* Effect.sync(() => {
        nextObservedRpcRequestId += 1;
        const requestId = `${request.environmentId}:${nextObservedRpcRequestId}`;
        trackRpcRequestSent(requestId, request);
        return Effect.sync(() => {
          acknowledgeRpcRequest(requestId);
        });
      });
    }),
  }),
);
