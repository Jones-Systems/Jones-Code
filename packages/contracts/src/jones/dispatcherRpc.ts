import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  DispatcherBindInput,
  DispatcherFailoverOrder,
  DispatcherRotateInput,
  DispatcherSlotError,
  DispatcherSlotState,
} from "./dispatcher.ts";

const error = Schema.Union([DispatcherSlotError, EnvironmentAuthorizationError]);

export const DispatcherGetFailoverOrderRpc = Rpc.make("jones.dispatcher.getFailoverOrder", {
  payload: Schema.Struct({}),
  success: Schema.NullOr(DispatcherFailoverOrder),
  error,
});
export const DispatcherSetFailoverOrderRpc = Rpc.make("jones.dispatcher.setFailoverOrder", {
  payload: DispatcherFailoverOrder,
  success: DispatcherFailoverOrder,
  error,
});

export const DispatcherGetRpc = Rpc.make("jones.dispatcher.get", {
  payload: Schema.Struct({}),
  success: DispatcherSlotState,
  error,
});
export const DispatcherBindRpc = Rpc.make("jones.dispatcher.bind", {
  payload: DispatcherBindInput,
  success: DispatcherSlotState,
  error,
});
export const DispatcherRotateRpc = Rpc.make("jones.dispatcher.rotate", {
  payload: DispatcherRotateInput,
  success: DispatcherSlotState,
  error,
});
export const DispatcherSubscribeRpc = Rpc.make("jones.dispatcher.subscribe", {
  payload: Schema.Struct({}),
  success: DispatcherSlotState,
  error,
  stream: true,
});
