import {
  NAVIGATION_ENTRY_LABELS,
  OPTIONAL_NAVIGATION_ENTRIES,
} from "@t3tools/client-runtime/navigation-entries";
import {
  DEFAULT_SIDEBAR_BUTTONS,
  SIDEBAR_BUTTON_IDS,
  SIDEBAR_BUTTON_PLACES,
  type SidebarButtonId,
  type SidebarButtonLayout,
  type SidebarButtonPlace,
} from "@t3tools/contracts/jones/sidebarButtons";
import {
  ChartNoAxesColumnIcon,
  GiftIcon,
  InboxIcon,
  LayersIcon,
  MicIcon,
  type LucideIcon,
} from "lucide-react";
import { msg } from "gt-react";
import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";

/**
 * Everything the old per-device hidden list may contain. Upstream ids stay first and keep their
 * names, so a list written by upstream code or before the shared setting still decodes.
 */
export const HIDEABLE_NAVIGATION_ENTRIES = [
  ...OPTIONAL_NAVIGATION_ENTRIES,
  "workQueue",
  "requests",
  "conversations",
] as const;

export type HideableNavigationEntry = (typeof HIDEABLE_NAVIGATION_ENTRIES)[number];

export const SIDEBAR_BUTTONS = {
  pullRequests: {
    path: "/pull-requests",
    label: msg("Pull Requests"),
    icon: PullRequestGlyph.pullRequest,
    description: msg("Browse and manage pull requests"),
  },
  usage: {
    path: "/usage",
    label: NAVIGATION_ENTRY_LABELS.usage,
    icon: ChartNoAxesColumnIcon,
    description: msg("Provider usage and token accounting"),
  },
  uiVariations: {
    path: "/settings/jones-code/appearance",
    label: msg("UI Variations"),
    icon: LayersIcon,
    description: msg("Try another version of the interface"),
  },
  requests: {
    path: "/requests",
    label: msg("Requests"),
    icon: InboxIcon,
    description: msg("Review incoming remote tasks"),
  },
  prompts: {
    path: "/work-queue",
    label: msg("Prompts"),
    icon: MicIcon,
    description: msg("Review pending, queued and sent prompts"),
  },
  wrapped: {
    path: "/wrapped",
    label: msg("Wrapped 2026"),
    icon: GiftIcon,
    description: msg("Your year in Jones Code."),
  },
} as const satisfies Record<
  SidebarButtonId,
  { path: string; label: string; icon: LucideIcon; description: string }
>;

/** The old per-device list named some buttons differently, and never offered the others. */
const HIDDEN_ENTRY_BUTTONS: Partial<Record<HideableNavigationEntry, SidebarButtonId>> = {
  pullRequests: "pullRequests",
  usage: "usage",
  workQueue: "prompts",
  requests: "requests",
};

type StoredLayout = Readonly<Record<SidebarButtonPlace, ReadonlyArray<string>>>;

export function isDefaultSidebarLayout(layout: StoredLayout): boolean {
  return SIDEBAR_BUTTON_PLACES.every(
    (place) => layout[place].join() === DEFAULT_SIDEBAR_BUTTONS[place].join(),
  );
}

/**
 * Turns the saved setting into a complete layout: unknown and repeated ids drop out, and a button
 * it does not name takes its default place. Until someone changes the setting, buttons hidden on
 * this device by the old list stay hidden.
 */
export function resolveSidebarButtons(
  stored: StoredLayout,
  hiddenOnDevice: ReadonlyArray<HideableNavigationEntry>,
): SidebarButtonLayout {
  const legacyHidden = isDefaultSidebarLayout(stored)
    ? hiddenOnDevice.flatMap((entry) => HIDDEN_ENTRY_BUTTONS[entry] ?? [])
    : [];
  const placed = new Set<SidebarButtonId>();
  const layout: Record<SidebarButtonPlace, SidebarButtonId[]> = { bar: [], more: [], hidden: [] };
  const add = (place: SidebarButtonPlace, ids: ReadonlyArray<string>) => {
    for (const saved of ids) {
      const id = SIDEBAR_BUTTON_IDS.find((known) => known === saved);
      if (id === undefined || placed.has(id)) continue;
      placed.add(id);
      layout[place].push(id);
    }
  };
  add("hidden", legacyHidden);
  for (const place of SIDEBAR_BUTTON_PLACES) add(place, stored[place]);
  for (const place of SIDEBAR_BUTTON_PLACES) add(place, DEFAULT_SIDEBAR_BUTTONS[place]);
  return layout;
}

/** Moves a button to the end of another place. */
export function placeSidebarButton(
  layout: SidebarButtonLayout,
  id: SidebarButtonId,
  target: SidebarButtonPlace,
): SidebarButtonLayout {
  const without = (place: SidebarButtonPlace) => layout[place].filter((other) => other !== id);
  const next = { bar: without("bar"), more: without("more"), hidden: without("hidden") };
  return { ...next, [target]: [...next[target], id] };
}

/** Swaps a button with its neighbor in the same place. */
export function shiftSidebarButton(
  layout: SidebarButtonLayout,
  place: SidebarButtonPlace,
  index: number,
  offset: -1 | 1,
): SidebarButtonLayout {
  const ids = [...layout[place]];
  const [moved] = ids.splice(index, 1);
  if (moved === undefined) return layout;
  ids.splice(index + offset, 0, moved);
  return { ...layout, [place]: ids };
}
