import { useLocalStorage, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { SIDEBAR_APPEARANCE_STORAGE_KEY, StoredSidebarAppearance } from "./model";
import { THREAD_BOARD_APPEARANCE_KEY, StoredThreadBoardAppearance } from "./threadBoardAppearance";

/**
 * "Restore device defaults" also resets the Jones board appearance, which is device state:
 * the thread board measurements and colors plus the sidebar card appearance. Both stores
 * hold `null` whenever they equal their defaults, so a stored value is a customization.
 */
export function useBoardAppearanceRestore() {
  const [board] = useLocalStorage(THREAD_BOARD_APPEARANCE_KEY, null, StoredThreadBoardAppearance);
  const [sidebar] = useLocalStorage(SIDEBAR_APPEARANCE_STORAGE_KEY, null, StoredSidebarAppearance);
  const dirty = (board !== null && Object.keys(board).length > 0) || sidebar !== null;
  return { dirty, restore: restoreBoardAppearanceDefaults };
}

export function restoreBoardAppearanceDefaults() {
  writeLocalStorageValue(THREAD_BOARD_APPEARANCE_KEY, null, null, StoredThreadBoardAppearance);
  writeLocalStorageValue(SIDEBAR_APPEARANCE_STORAGE_KEY, null, null, StoredSidebarAppearance);
}
