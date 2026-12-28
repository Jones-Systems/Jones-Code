import {
  DEFAULT_SIDEBAR_BUTTONS,
  type SidebarButtonLayout,
} from "@t3tools/contracts/jones/sidebarButtons";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { usePrimarySettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import { isDefaultSidebarLayout, resolveSidebarButtons } from "./navigationEntries";

export function useSidebarButtonLayout(): SidebarButtonLayout {
  const stored = usePrimarySettings((settings) => settings.sidebarButtons);
  const [hiddenOnDevice] = useHiddenNavigationEntries();
  return resolveSidebarButtons(stored, hiddenOnDevice);
}

/** The bottom bar's layout. It is a server setting, so `t3 settings` and agents can change it. */
export function useSidebarButtons() {
  const layout = useSidebarButtonLayout();
  const [, setHiddenOnDevice] = useHiddenNavigationEntries();
  const updateSettings = useUpdatePrimarySettings();
  // The old per-device list ends once the shared setting holds the choice.
  const save = (sidebarButtons: SidebarButtonLayout) =>
    updateSettings({ sidebarButtons }, { onSaved: () => setHiddenOnDevice([]) });
  return {
    layout,
    isDefault: isDefaultSidebarLayout(layout),
    save,
    reset: () => save(DEFAULT_SIDEBAR_BUTTONS),
  };
}
