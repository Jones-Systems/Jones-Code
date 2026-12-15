import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  MessageOriginsError,
  MessageOriginsEvent,
  MessageOriginsListInput,
  MessageOriginsListResult,
} from "./ingressProvenance.ts";

export const MESSAGE_ORIGINS_RPC_METHODS = {
  list: "messageOrigins.list",
  subscribe: "messageOrigins.subscribe",
} as const;

const messageOriginsError = Schema.Union([MessageOriginsError, EnvironmentAuthorizationError]);

export const MessageOriginsListRpc = Rpc.make(MESSAGE_ORIGINS_RPC_METHODS.list, {
  payload: MessageOriginsListInput,
  success: MessageOriginsListResult,
  error: messageOriginsError,
});

export const MessageOriginsSubscribeRpc = Rpc.make(MESSAGE_ORIGINS_RPC_METHODS.subscribe, {
  payload: MessageOriginsListInput,
  success: MessageOriginsEvent,
  error: messageOriginsError,
  stream: true,
});
