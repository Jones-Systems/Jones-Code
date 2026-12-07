import * as Schema from "effect/Schema";
// Jones: the hideable set also covers Jones sidebar destinations; see jones/navigation.
import { HIDEABLE_NAVIGATION_ENTRIES } from "../jones/navigation/navigationEntries";
import { useLocalStorage } from "./useLocalStorage";

const HiddenNavigationEntries = Schema.Array(Schema.Literals(HIDEABLE_NAVIGATION_ENTRIES));
const DEFAULT_HIDDEN_ENTRIES: typeof HiddenNavigationEntries.Type = [];

export function useHiddenNavigationEntries() {
  return useLocalStorage(
    "t3code.hiddenNavigationEntries",
    DEFAULT_HIDDEN_ENTRIES,
    HiddenNavigationEntries,
  );
}
