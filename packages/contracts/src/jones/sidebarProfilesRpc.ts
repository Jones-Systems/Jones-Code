import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  PutSidebarProfilesInput,
  PutSidebarProfilesResult,
  SidebarProfilesError,
  SidebarProfilesSnapshot,
} from "./sidebarProfiles.ts";

const Failure = Schema.Union([SidebarProfilesError, EnvironmentAuthorizationError]);

export const SubscribeSidebarProfilesRpc = Rpc.make("sidebarProfiles.subscribe", {
  payload: Schema.Struct({}),
  success: SidebarProfilesSnapshot,
  error: Failure,
  stream: true,
});

export const PutSidebarProfilesRpc = Rpc.make("sidebarProfiles.put", {
  payload: PutSidebarProfilesInput,
  success: PutSidebarProfilesResult,
  error: Failure,
});
