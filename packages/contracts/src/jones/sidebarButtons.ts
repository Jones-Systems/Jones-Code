import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Buttons whose place in the sidebar's bottom bar can change. Settings and More always stay. */
export const SIDEBAR_BUTTON_IDS = [
  "pullRequests",
  "usage",
  "uiVariations",
  "requests",
  "prompts",
  "wrapped",
] as const;
export type SidebarButtonId = (typeof SIDEBAR_BUTTON_IDS)[number];

export const SIDEBAR_BUTTON_PLACES = ["bar", "more", "hidden"] as const;
export type SidebarButtonPlace = (typeof SIDEBAR_BUTTON_PLACES)[number];

export type SidebarButtonLayout = Readonly<
  Record<SidebarButtonPlace, ReadonlyArray<SidebarButtonId>>
>;

export const DEFAULT_SIDEBAR_BUTTONS: SidebarButtonLayout = {
  bar: ["pullRequests", "usage", "uiVariations"],
  more: ["requests", "prompts", "wrapped"],
  hidden: [],
};

const StoredButtons = Schema.Array(Schema.String);

/** Stored ids stay plain strings, so a client can still read settings that name a newer button. */
export const SidebarButtons = Schema.Struct({
  bar: StoredButtons,
  more: StoredButtons,
  hidden: StoredButtons,
}).pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_BUTTONS)));

const ButtonIds = Schema.Array(Schema.Literals(SIDEBAR_BUTTON_IDS));

/**
 * A write names all three places. Settings patches merge by key, so a partial write could leave
 * one button in two places. A button named nowhere goes back to its default place.
 */
export const SidebarButtonsPatch = Schema.Struct({
  bar: ButtonIds,
  more: ButtonIds,
  hidden: ButtonIds,
}).check(
  Schema.makeFilter(({ bar, more, hidden }) => {
    const ids = [...bar, ...more, ...hidden];
    return new Set(ids).size === ids.length || "List each sidebar button only once.";
  }),
);
