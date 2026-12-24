import type { SidebarProfile } from "@t3tools/contracts/jones/sidebarProfiles";
import { personalWorkstreamAutomaticColors } from "../workstreams/personalRail";

/** Each profile's color; without a saved one, a color no other profile was given. */
export function profileColors(profiles: readonly SidebarProfile[]): ReadonlyMap<string, string> {
  const automatic = personalWorkstreamAutomaticColors(profiles);
  return new Map(
    profiles.map((profile) => [profile.id, profile.color ?? automatic.get(profile.id)!] as const),
  );
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function profileInitial(name: string): string {
  const [first] = graphemes.segment(name.trim());
  return first?.segment.toLocaleUpperCase() ?? "";
}
