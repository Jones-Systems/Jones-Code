import type {
  AccountRoutingPreviewInput,
  AccountRoutingReadInput,
  AccountRoutingRearmInput,
  AccountRoutingUpdateInput,
} from "@t3tools/contracts/jones/accountRouting";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  AccountRoutingControlService,
  unavailableAccountRoutingControl,
} from "./AccountRoutingControlService.ts";

// Services supplied to the route layer are not inherited by per-socket handlers.
export const accountRoutingSocketLayer = Effect.serviceOption(AccountRoutingControlService).pipe(
  Effect.map(
    Option.match({
      onNone: () => Layer.empty,
      onSome: (service) => Layer.succeed(AccountRoutingControlService, service),
    }),
  ),
);

export const makeAccountRoutingRpcHandlers = Effect.gen(function* () {
  const service = Option.getOrUndefined(yield* Effect.serviceOption(AccountRoutingControlService));
  const unavailable = Effect.fail(unavailableAccountRoutingControl());
  return {
    [WS_METHODS.serverGetAccountRoutingPolicy]: (input: typeof AccountRoutingReadInput.Type) =>
      service?.status(input.family) ?? unavailable,
    [WS_METHODS.serverUpdateAccountRoutingPolicy]: (input: AccountRoutingUpdateInput) =>
      service?.update(input) ?? unavailable,
    [WS_METHODS.serverPreviewAccountRouting]: (input: AccountRoutingPreviewInput) =>
      service?.preview(input) ?? unavailable,
    [WS_METHODS.serverRearmAccountRouting]: (input: typeof AccountRoutingRearmInput.Type) =>
      service?.rearm(input) ?? unavailable,
  };
});
