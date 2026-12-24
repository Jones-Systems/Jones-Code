import type {
  DesktopUiVariationsBridge,
  UiVariationId,
} from "@t3tools/contracts/jones/uiVariations";

// Keep preload runtime free of `effect` and `@t3tools/contracts` value imports so
// Electron's sandboxed preload bundle stays lightweight and passes verify-preload-bundle.
const PRELOAD_UI_VARIATIONS_CHANNELS = {
  list: "desktop:ui-variations:list",
  select: "desktop:ui-variations:select",
  remove: "desktop:ui-variations:remove",
  openFolder: "desktop:ui-variations:open-folder",
  changed: "desktop:ui-variations:changed",
} as const;

export function createUiVariationsBridge(
  ipc: Pick<Electron.IpcRenderer, "invoke" | "on" | "removeListener">,
): DesktopUiVariationsBridge {
  return {
    list: () => ipc.invoke(PRELOAD_UI_VARIATIONS_CHANNELS.list),
    select: (variationId: UiVariationId | null) =>
      ipc.invoke(PRELOAD_UI_VARIATIONS_CHANNELS.select, variationId),
    remove: (variationId: UiVariationId) =>
      ipc.invoke(PRELOAD_UI_VARIATIONS_CHANNELS.remove, variationId),
    openFolder: () => ipc.invoke(PRELOAD_UI_VARIATIONS_CHANNELS.openFolder),
    onChange: (listener) => {
      const handler = () => listener();
      ipc.on(PRELOAD_UI_VARIATIONS_CHANNELS.changed, handler);
      return () => ipc.removeListener(PRELOAD_UI_VARIATIONS_CHANNELS.changed, handler);
    },
  };
}
