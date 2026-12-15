import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import { EnvironmentAuthorizationError } from "../auth.ts";

import {
  SetSourceReadGrantInput,
  SourceReadGrant,
  SourceReadGrantError,
  SourceReadGrantsResult,
} from "./workspaceInspection.ts";

export const WORKSPACE_INSPECTION_RPC_METHODS = {
  peerLinksGetSourceReadGrants: "peerLinks.getSourceReadGrants",
  peerLinksSetSourceReadGrant: "peerLinks.setSourceReadGrant",
} as const;

export const GetSourceReadGrantsRpc = Rpc.make(
  WORKSPACE_INSPECTION_RPC_METHODS.peerLinksGetSourceReadGrants,
  {
    payload: Schema.Struct({}),
    success: SourceReadGrantsResult,
    error: Schema.Union([SourceReadGrantError, EnvironmentAuthorizationError]),
  },
);

export const SetSourceReadGrantRpc = Rpc.make(
  WORKSPACE_INSPECTION_RPC_METHODS.peerLinksSetSourceReadGrant,
  {
    payload: SetSourceReadGrantInput,
    success: SourceReadGrant,
    error: Schema.Union([SourceReadGrantError, EnvironmentAuthorizationError]),
  },
);
