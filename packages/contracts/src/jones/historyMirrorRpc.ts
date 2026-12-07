import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  HistoryMirrorError,
  HistoryMirrorGrant,
  HistoryMirrorRoute,
  HistoryMirrorSourceInput,
  HistoryMirrorSubscription,
  SetHistoryMirrorGrantInput,
  SetHistoryMirrorRouteInput,
  SetHistoryMirrorSubscriptionInput,
} from "./historyMirror.ts";

const HISTORY_MIRROR_RPC_METHODS = {
  listGrants: "jones.historyMirror.listGrants",
  setGrant: "jones.historyMirror.setGrant",
  listSubscriptions: "jones.historyMirror.listSubscriptions",
  setSubscription: "jones.historyMirror.setSubscription",
  syncNow: "jones.historyMirror.syncNow",
  purgeMirror: "jones.historyMirror.purgeMirror",
  listRoutes: "jones.historyMirror.listRoutes",
  setRoute: "jones.historyMirror.setRoute",
} as const;

const error = Schema.Union([HistoryMirrorError, EnvironmentAuthorizationError]);

export const HistoryMirrorListGrantsRpc = Rpc.make(HISTORY_MIRROR_RPC_METHODS.listGrants, {
  payload: Schema.Struct({}),
  success: Schema.Struct({ grants: Schema.Array(HistoryMirrorGrant) }),
  error,
});
export const HistoryMirrorSetGrantRpc = Rpc.make(HISTORY_MIRROR_RPC_METHODS.setGrant, {
  payload: SetHistoryMirrorGrantInput,
  success: HistoryMirrorGrant,
  error,
});
export const HistoryMirrorListSubscriptionsRpc = Rpc.make(
  HISTORY_MIRROR_RPC_METHODS.listSubscriptions,
  {
    payload: Schema.Struct({}),
    success: Schema.Struct({ subscriptions: Schema.Array(HistoryMirrorSubscription) }),
    error,
  },
);
export const HistoryMirrorSetSubscriptionRpc = Rpc.make(
  HISTORY_MIRROR_RPC_METHODS.setSubscription,
  { payload: SetHistoryMirrorSubscriptionInput, success: HistoryMirrorSubscription, error },
);
export const HistoryMirrorSyncNowRpc = Rpc.make(HISTORY_MIRROR_RPC_METHODS.syncNow, {
  payload: HistoryMirrorSourceInput,
  success: HistoryMirrorSubscription,
  error,
});
export const HistoryMirrorPurgeMirrorRpc = Rpc.make(HISTORY_MIRROR_RPC_METHODS.purgeMirror, {
  payload: HistoryMirrorSourceInput,
  success: Schema.Struct({ purged: Schema.Boolean }),
  error,
});
export const HistoryMirrorListRoutesRpc = Rpc.make(HISTORY_MIRROR_RPC_METHODS.listRoutes, {
  payload: Schema.Struct({}),
  success: Schema.Struct({ routes: Schema.Array(HistoryMirrorRoute) }),
  error,
});
export const HistoryMirrorSetRouteRpc = Rpc.make(HISTORY_MIRROR_RPC_METHODS.setRoute, {
  payload: SetHistoryMirrorRouteInput,
  success: Schema.Struct({ route: Schema.NullOr(HistoryMirrorRoute) }),
  error,
});
