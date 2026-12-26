import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";

/** One in-memory channel for profile commits from both the event sink and profile service. */
export class SidebarProfileChanges extends Context.Service<
  SidebarProfileChanges,
  PubSub.PubSub<void>
>()("t3/jones/sidebarProfiles/changes/SidebarProfileChanges") {}

export const layer = Layer.effect(SidebarProfileChanges, PubSub.unbounded<void>());
