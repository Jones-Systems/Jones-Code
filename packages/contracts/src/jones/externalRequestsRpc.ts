import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import {
  ExternalRequest,
  ExternalRequestArm,
  ExternalRequestArmInput,
  ExternalRequestDecideInput,
  ExternalRequestError,
  ExternalRequestIdInput,
  ExternalRequestLinkCreate,
  ExternalRequestLinkCreated,
  ExternalRequestLinkIdInput,
  ExternalRequestLinkSummary,
  ExternalRequestListInput,
  ExternalRequestSetRouteInput,
  ExternalRequestSummary,
} from "./externalRequests.ts";

export const EXTERNAL_REQUEST_RPC_SCOPES = {
  "externalRequests.list": AuthOrchestrationReadScope,
  "externalRequests.get": AuthOrchestrationReadScope,
  "externalRequests.subscribe": AuthOrchestrationReadScope,
  "externalRequests.setRoute": AuthOrchestrationOperateScope,
  "externalRequests.arm": AuthOrchestrationOperateScope,
  "externalRequests.decide": AuthOrchestrationOperateScope,
  "externalRequests.links.list": AuthOrchestrationReadScope,
  "externalRequests.links.create": AuthOrchestrationOperateScope,
  "externalRequests.links.revoke": AuthOrchestrationOperateScope,
} as const;

const error = Schema.Union([ExternalRequestError, EnvironmentAuthorizationError]);
const summaries = Schema.Array(ExternalRequestSummary);

export const externalRequestRpcs = [
  Rpc.make("externalRequests.list", {
    payload: ExternalRequestListInput,
    success: summaries,
    error,
  }),
  Rpc.make("externalRequests.get", {
    payload: ExternalRequestIdInput,
    success: ExternalRequest,
    error,
  }),
  Rpc.make("externalRequests.subscribe", {
    payload: ExternalRequestListInput,
    success: summaries,
    error,
    stream: true,
  }),
  Rpc.make("externalRequests.setRoute", {
    payload: ExternalRequestSetRouteInput,
    success: ExternalRequest,
    error,
  }),
  Rpc.make("externalRequests.arm", {
    payload: ExternalRequestArmInput,
    success: ExternalRequestArm,
    error,
  }),
  Rpc.make("externalRequests.decide", {
    payload: ExternalRequestDecideInput,
    success: ExternalRequest,
    error,
  }),
  Rpc.make("externalRequests.links.list", {
    payload: Schema.Struct({}),
    success: Schema.Array(ExternalRequestLinkSummary),
    error,
  }),
  Rpc.make("externalRequests.links.create", {
    payload: ExternalRequestLinkCreate,
    success: ExternalRequestLinkCreated,
    error,
  }),
  Rpc.make("externalRequests.links.revoke", {
    payload: ExternalRequestLinkIdInput,
    success: ExternalRequestLinkSummary,
    error,
  }),
] as const;
