import { useAtomValue } from "@effect/atom-react";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";

/** Rows above the navigation icons that the owner can hide. The icons always stay. */
const SIDEBAR_ROWS = ["profiles", "environmentFilters"] as const;
export type SidebarRow = (typeof SIDEBAR_ROWS)[number];

export const HIDDEN_SIDEBAR_ROWS_KEY = "jones.hiddenSidebarRows";
const HiddenRows = Schema.Array(Schema.Literals(SIDEBAR_ROWS));
const NONE_HIDDEN: typeof HiddenRows.Type = [];

const readHiddenRows = () =>
  readLocalStorageValue(HIDDEN_SIDEBAR_ROWS_KEY, NONE_HIDDEN, HiddenRows);

/** Saved on this device, like the hidden navigation entries. */
export const hiddenSidebarRowsAtom = Atom.make((get): typeof HiddenRows.Type => {
  if (typeof window === "undefined") return NONE_HIDDEN;
  get.addFinalizer(
    subscribeLocalStorageKey(HIDDEN_SIDEBAR_ROWS_KEY, () => get.setSelf(readHiddenRows())),
  );
  return readHiddenRows();
}).pipe(Atom.keepAlive);

export const useSidebarRowShown = (row: SidebarRow): boolean =>
  !useAtomValue(hiddenSidebarRowsAtom).includes(row);

export function setSidebarRowShown(row: SidebarRow, shown: boolean): void {
  writeLocalStorageValue(
    HIDDEN_SIDEBAR_ROWS_KEY,
    (hidden) => {
      const others = hidden.filter((value) => value !== row);
      return shown ? others : [...others, row];
    },
    NONE_HIDDEN,
    HiddenRows,
    { keepRejected: true },
  );
}
