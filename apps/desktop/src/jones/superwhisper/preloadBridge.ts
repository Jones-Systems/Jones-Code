import {
  DESKTOP_SUPERWHISPER_CHANNELS as channels,
  SuperwhisperEventSchema,
  type DesktopSuperwhisperBridge,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isSuperwhisperEvent = Schema.is(SuperwhisperEventSchema);

export function createSuperwhisperBridge(
  ipc: Pick<Electron.IpcRenderer, "invoke" | "on" | "removeListener">,
): DesktopSuperwhisperBridge {
  return {
    getStatus: () => ipc.invoke(channels.getStatus),
    arm: (input) => ipc.invoke(channels.arm, input),
    cancel: (input) => ipc.invoke(channels.cancel, input),
    listActiveArms: () => ipc.invoke(channels.listActiveArms),
    listPendingDeliveries: () => ipc.invoke(channels.listPendingDeliveries),
    acknowledgeDelivery: (input) => ipc.invoke(channels.acknowledgeDelivery, input),
    setRootOverride: (input) => ipc.invoke(channels.setRootOverride, input),
    onEvent: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
        if (isSuperwhisperEvent(value)) listener(value);
      };
      ipc.on(channels.event, handler);
      return () => ipc.removeListener(channels.event, handler);
    },
  };
}
