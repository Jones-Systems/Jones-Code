import {
  DispatcherSlotError,
  type DispatcherBindInput,
  type DispatcherFailoverOrder,
  type DispatcherRotateInput,
} from "@t3tools/contracts/jones/dispatcher";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { DispatcherSlotService } from "./DispatcherSlotService.ts";

// Reduced server fixtures can use the same RPC group without the Dispatcher layer.
export const dispatcherRpcHandlers = Effect.gen(function* () {
  const service = Option.getOrUndefined(yield* Effect.serviceOption(DispatcherSlotService));
  const unavailable = Effect.fail(new DispatcherSlotError({ code: "storage_unavailable" }));
  return {
    "jones.dispatcher.get": () => service?.get ?? unavailable,
    "jones.dispatcher.getFailoverOrder": () => service?.getFailoverOrder ?? unavailable,
    "jones.dispatcher.setFailoverOrder": (input: DispatcherFailoverOrder) =>
      service?.setFailoverOrder(input) ?? unavailable,
    "jones.dispatcher.bind": (input: DispatcherBindInput) => service?.bind(input) ?? unavailable,
    "jones.dispatcher.rotate": (input: DispatcherRotateInput) =>
      service?.rotate(input) ?? unavailable,
    "jones.dispatcher.subscribe": () => service?.subscribe ?? Stream.fromEffect(unavailable),
  };
});
