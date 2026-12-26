import {
  NAVIGATION_ENTRY_LABELS,
  OPTIONAL_NAVIGATION_ENTRIES,
} from "@t3tools/client-runtime/navigation-entries";
import { ChartNoAxesColumnIcon, InboxIcon, MicIcon, type LucideIcon } from "lucide-react";
import { msg } from "gt-react";
import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";

/**
 * Jones sidebar destinations hideable from Settings → General. "conversations"
 * stays decodable for legacy stored lists after Conversation Library removal.
 */
const JONES_NAVIGATION_ENTRIES = ["workQueue", "requests", "conversations"] as const;

/**
 * Everything the stored hidden-entries list may contain. Upstream ids stay first
 * and keep their names so a list written by upstream code still decodes ("issues"
 * and retired "conversations" stay decodable even though the Jones sidebar does
 * not render them).
 */
export const HIDEABLE_NAVIGATION_ENTRIES = [
  ...OPTIONAL_NAVIGATION_ENTRIES,
  ...JONES_NAVIGATION_ENTRIES,
] as const;

export type HideableNavigationEntry = (typeof HIDEABLE_NAVIGATION_ENTRIES)[number];

/** The entries the Jones sidebar actually renders, in sidebar order. */
export const JONES_SIDEBAR_NAVIGATION_ENTRIES = [
  "pullRequests",
  "usage",
  "workQueue",
  "requests",
] as const satisfies readonly HideableNavigationEntry[];

export type JonesSidebarNavigationEntry = (typeof JONES_SIDEBAR_NAVIGATION_ENTRIES)[number];

export const JONES_NAVIGATION_ENTRY_LABELS = {
  ...NAVIGATION_ENTRY_LABELS,
  workQueue: msg("Prompts"),
  requests: msg("Requests"),
};

export const JONES_NAVIGATION_ENTRY_ICONS = {
  pullRequests: PullRequestGlyph.pullRequest,
  usage: ChartNoAxesColumnIcon,
  workQueue: MicIcon,
  requests: InboxIcon,
} as const satisfies Record<JonesSidebarNavigationEntry, LucideIcon>;

/** Sidebar route → the navigation entry that hides it. Settings is intentionally absent. */
export function navigationEntryForPath(path: string): JonesSidebarNavigationEntry | null {
  switch (path) {
    case "/pull-requests":
      return "pullRequests";
    case "/usage":
      return "usage";
    case "/work-queue":
      return "workQueue";
    case "/requests":
      return "requests";
    default:
      return null;
  }
}

/**
 * A hidden entry stays reachable while it is the current page, so the sidebar can still
 * offer "Back to conversation" from it.
 */
export function isNavigationEntryShown(
  entry: JonesSidebarNavigationEntry | null,
  hidden: readonly HideableNavigationEntry[],
  active: boolean,
): boolean {
  return entry === null || active || !hidden.includes(entry);
}
