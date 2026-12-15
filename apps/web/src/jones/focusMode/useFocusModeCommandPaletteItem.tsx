import { useGT } from "gt-react";
import { FocusIcon } from "lucide-react";

import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
} from "../../components/CommandPalette.logic";
import { toggleFocusMode, useFocusModeWanted } from "./focusModeSession";

/**
 * The palette's "Toggle Focus Mode" action. It lives outside the shell's layout context on
 * purpose: the palette sits above the shell, and the toggle only needs the stored preferences and
 * the fullscreen session, so it reads those directly. No server keybinding is added, so an older
 * server keeps working.
 */
export function useFocusModeCommandPaletteItem(): CommandPaletteActionItem {
  const gt = useGT();
  const wanted = useFocusModeWanted();
  return {
    kind: "action",
    value: "action:toggle-focus-mode",
    searchTerms: ["focus", "focus mode", "center", "centered", "fullscreen", "gutter", "zen"],
    title: gt`Toggle Focus Mode`,
    description: wanted ? gt`Focus Mode is on` : gt`Focus Mode is off`,
    icon: <FocusIcon className={ITEM_ICON_CLASS} />,
    checked: wanted,
    run: async () => {
      toggleFocusMode();
    },
  };
}
