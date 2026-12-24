import type { UiVariationsSnapshot } from "@t3tools/contracts/jones/uiVariations";
import type * as Electron from "electron";

export function buildUiVariationsMenuItem(input: {
  readonly snapshot: UiVariationsSnapshot;
  readonly isDevelopment: boolean;
  readonly onSelect: (variationId: string | null) => void;
  readonly onOpenFolder: () => void;
  readonly onRefresh: () => void;
}): Electron.MenuItemConstructorOptions {
  const { snapshot, isDevelopment, onSelect, onOpenFolder, onRefresh } = input;
  const defaultActive =
    snapshot.activeVariationId === null && snapshot.activeCustomFrontend === null;

  const variationItems: Electron.MenuItemConstructorOptions[] =
    snapshot.variations.length > 0
      ? snapshot.variations.map((entry) => ({
          label: entry.name.replaceAll("&", "&&"),
          type: "radio",
          checked: snapshot.activeVariationId === entry.id,
          click: () => onSelect(entry.id),
        }))
      : [
          {
            label: "No variations found in ui-variations",
            enabled: false,
          },
        ];

  return {
    label: "UI Variations",
    submenu: [
      {
        label: isDevelopment ? "Default (Dev)" : "Default (Bundled)",
        type: "radio",
        checked: defaultActive,
        click: () => onSelect(null),
      },
      { type: "separator" },
      ...variationItems,
      { type: "separator" },
      {
        label: "Open Variations Folder…",
        click: onOpenFolder,
      },
      {
        label: "Refresh Variations",
        click: onRefresh,
      },
    ],
  };
}
