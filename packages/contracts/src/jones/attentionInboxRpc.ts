import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  AttentionInboxError,
  AttentionInboxEvent,
  AttentionInboxInput,
  AttentionInboxSnapshot,
  GuardHoldListInput,
  GuardHoldListResult,
} from "./attentionInbox.ts";
import {
  DestructiveGuardHold,
  DestructiveGuardHoldError,
  DestructiveGuardHoldResolution,
} from "./destructiveGuardHold.ts";

const ATTENTION_INBOX_RPC_METHODS = {
  list: "attentionInbox.list",
  subscribe: "attentionInbox.subscribe",
  guardHoldList: "guardHold.list",
  guardHoldResolve: "guardHold.resolve",
} as const;

const inboxError = Schema.Union([AttentionInboxError, EnvironmentAuthorizationError]);
const holdError = Schema.Union([DestructiveGuardHoldError, EnvironmentAuthorizationError]);

export const AttentionInboxListRpc = Rpc.make(ATTENTION_INBOX_RPC_METHODS.list, {
  payload: AttentionInboxInput,
  success: AttentionInboxSnapshot,
  error: inboxError,
});
export const AttentionInboxSubscribeRpc = Rpc.make(ATTENTION_INBOX_RPC_METHODS.subscribe, {
  payload: AttentionInboxInput,
  success: AttentionInboxEvent,
  error: inboxError,
  stream: true,
});
export const GuardHoldListRpc = Rpc.make(ATTENTION_INBOX_RPC_METHODS.guardHoldList, {
  payload: GuardHoldListInput,
  success: GuardHoldListResult,
  error: holdError,
});
export const GuardHoldResolveRpc = Rpc.make(ATTENTION_INBOX_RPC_METHODS.guardHoldResolve, {
  payload: DestructiveGuardHoldResolution,
  success: DestructiveGuardHold,
  error: holdError,
});
