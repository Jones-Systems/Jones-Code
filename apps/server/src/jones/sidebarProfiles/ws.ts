import {
  type PutSidebarProfilesInput,
  SidebarProfilesError,
} from "@t3tools/contracts/jones/sidebarProfiles";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { SidebarProfiles } from "./service.ts";

/** Reduced server fixtures may share the RPC group without providing profile storage. */
export const sidebarProfilesRpcHandlers = Effect.fn("sidebarProfilesRpcHandlers")(function* () {
  const service = Option.getOrUndefined(yield* Effect.serviceOption(SidebarProfiles));
  const unavailable = Effect.fail(new SidebarProfilesError({ code: "storage_unavailable" }));
  return {
    "sidebarProfiles.subscribe": () => service?.changes ?? Stream.fromEffect(unavailable),
    "sidebarProfiles.put": (input: PutSidebarProfilesInput) => service?.put(input) ?? unavailable,
  };
});
