import type { SidebarProfile } from "@t3tools/contracts/jones/sidebarProfiles";
import type { CSSProperties } from "react";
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

export function profileCircleStyle(
  color: string | null,
  selected: boolean,
): CSSProperties | undefined {
  return color === null
    ? selected
      ? { ["--tw-ring-color" as string]: "color-mix(in srgb, var(--foreground) 65%, transparent)" }
      : undefined
    : {
        backgroundColor: `color-mix(in srgb, ${color} ${selected ? 38 : 20}%, transparent)`,
        ["--tw-ring-color" as string]: color,
      };
}
