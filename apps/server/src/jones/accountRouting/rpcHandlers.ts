import { WS_METHODS } from "@t3tools/contracts";
import type {
  AccountRoutingPreviewInput,
  AccountRoutingReadInput,
  AccountRoutingRearmInput,
  AccountRoutingUpdateInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  AccountRoutingControlService,
  unavailableAccountRoutingControl,
} from "./AccountRoutingControlService.ts";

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
