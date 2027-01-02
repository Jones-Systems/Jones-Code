import type {
  DesktopSuperwhisperBridge,
  SuperwhisperEvent,
} from "@t3tools/contracts/jones/superwhisper";

// Keep preload runtime free of `effect` and `@t3tools/contracts` value imports so
// Electron's sandboxed preload bundle stays lightweight and passes verify-preload-bundle.
const PRELOAD_SUPERWHISPER_CHANNELS = {
  getStatus: "desktop:superwhisper:get-status",
  arm: "desktop:superwhisper:arm",
  cancel: "desktop:superwhisper:cancel",
  listActiveArms: "desktop:superwhisper:list-active-arms",
  listPendingDeliveries: "desktop:superwhisper:list-pending-deliveries",
  acknowledgeDelivery: "desktop:superwhisper:acknowledge-delivery",
  setRootOverride: "desktop:superwhisper:set-root-override",
  detectRecording: "desktop:superwhisper:detect-recording",
  listLosses: "desktop:superwhisper:list-losses",
  forgetLosses: "desktop:superwhisper:forget-losses",
  settleInterrupted: "desktop:superwhisper:settle-interrupted",
  event: "desktop:superwhisper:event",
} as const;

const ARM_STATES = new Set([
  "armed",
  "bound",
  "stabilizing",
  "delivering",
  "delivered",
  "cancelled",
  "expired",
  "held",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSuperwhisperTarget(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.kind === "draft") {
    return typeof value.draftId === "string" && value.draftId.trim().length > 0;
  }
  if (value.kind === "thread" || value.kind === "question") {
    return (
      typeof value.environmentId === "string" &&
      value.environmentId.trim().length > 0 &&
      typeof value.threadId === "string" &&
      value.threadId.trim().length > 0 &&
      (value.kind === "thread" ||
        (typeof value.requestId === "string" &&
          value.requestId.length > 0 &&
          typeof value.questionId === "string" &&
          value.questionId.length > 0))
    );
  }
  return false;
}

function isSuperwhisperArmStatus(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.armId === "string" &&
    value.armId.trim().length > 0 &&
    isSuperwhisperTarget(value.target) &&
    typeof value.state === "string" &&
    ARM_STATES.has(value.state) &&
    typeof value.armedAt === "string"
  );
}

function isSuperwhisperDeliveryPayload(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.armId === "string" &&
    value.armId.trim().length > 0 &&
    typeof value.deliveryId === "string" &&
    value.deliveryId.trim().length > 0 &&
    isSuperwhisperTarget(value.target) &&
    typeof value.folderId === "string" &&
    value.folderId.trim().length > 0 &&
    typeof value.text === "string" &&
    typeof value.rawText === "string" &&
    typeof value.usedLlmResult === "boolean"
  );
}

function isSuperwhisperEvent(value: unknown): value is SuperwhisperEvent {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.type === "arm-updated" || value.type === "arm-ended") {
    return isSuperwhisperArmStatus(value.arm);
  }
  if (value.type === "delivery-ready") {
    return isSuperwhisperDeliveryPayload(value.delivery);
  }
  return false;
}

export function createSuperwhisperBridge(
  ipc: Pick<Electron.IpcRenderer, "invoke" | "on" | "removeListener">,
): DesktopSuperwhisperBridge {
  return {
    getStatus: () => ipc.invoke(PRELOAD_SUPERWHISPER_CHANNELS.getStatus),
    arm: (input) => ipc.invoke(PRELOAD_SUPERWHISPER_CHANNELS.arm, input),
    cancel: (input) => ipc.invoke(PRELOAD_SUPERWHISPER_CHANNELS.cancel, input),
    listActiveArms: () => ipc.invoke(PRELOAD_SUPERWHISPER_CHANNELS.listActiveArms),
    listPendingDeliveries: () => ipc.invoke(PRELOAD_SUPERWHISPER_CHANNELS.listPendingDeliveries),
    acknowledgeDelivery: (input) =>
      ipc.invoke(PRELOAD_SUPERWHISPER_CHANNELS.acknowledgeDelivery, input),
    setRootOverride: (input) => ipc.invoke(PRELOAD_SUPERWHISPER_CHANNELS.setRootOverride, input),
    detectRecording: () => ipc.invoke(PRELOAD_SUPERWHISPER_CHANNELS.detectRecording),
    listLosses: () => ipc.invoke(PRELOAD_SUPERWHISPER_CHANNELS.listLosses),
    forgetLosses: (input) => ipc.invoke(PRELOAD_SUPERWHISPER_CHANNELS.forgetLosses, input),
    settleInterrupted: (input) =>
      ipc.invoke(PRELOAD_SUPERWHISPER_CHANNELS.settleInterrupted, input),
    onEvent: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
        if (isSuperwhisperEvent(value)) listener(value);
      };
      ipc.on(PRELOAD_SUPERWHISPER_CHANNELS.event, handler);
      return () => ipc.removeListener(PRELOAD_SUPERWHISPER_CHANNELS.event, handler);
    },
  };
}
