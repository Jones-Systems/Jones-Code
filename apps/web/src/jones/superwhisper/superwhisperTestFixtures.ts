import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopSuperwhisperBridge,
  SuperwhisperArmStatus,
  SuperwhisperDeliveryPayload,
  SuperwhisperEvent,
  SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { vi } from "vite-plus/test";

export const localId = EnvironmentId.make("superwhisper-local");
export const remoteId = EnvironmentId.make("superwhisper-remote");
export const providerId = ProviderInstanceId.make("codex");
export const createdAt = "2026-12-06T15:00:00.000Z";

export function screenshotFixture(id: string) {
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQkAAAAASUVORK5CYII=";
  const file = new File(
    [Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0))],
    "screenshot.png",
    {
      type: "image/png",
    },
  );
  return {
    type: "image" as const,
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
    previewUrl: `data:image/png;base64,${png}`,
  };
}

export function fileFixture(id: string) {
  const file = new File(["Notes from the fixture"], "notes.txt", { type: "text/plain" });
  return {
    type: "file" as const,
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
}

export function projectFixture(environmentId = localId, name = "fixture"): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(name),
    title: name,
    workspaceRoot: `/workspace/${name}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt,
    updatedAt: createdAt,
  };
}

export function armFixture(target: SuperwhisperTarget, armId = "arm-1"): SuperwhisperArmStatus {
  return {
    armId,
    target,
    state: "armed",
    modeProfile: "auto",
    armedAt: createdAt,
    boundFolderId: null,
    boundAt: null,
    modeName: null,
    languageModelName: null,
    deliveryId: null,
    reason: null,
  };
}

export function deliveryFixture(
  target: SuperwhisperTarget,
  deliveryId: string,
): SuperwhisperDeliveryPayload {
  return {
    armId: "arm-1",
    deliveryId,
    target,
    folderId: "folder-1",
    text: "A formatted recording.",
    rawText: "a formatted recording",
    usedLlmResult: true,
    modeName: "Default",
    languageModelName: null,
    durationMs: 1000,
  };
}

export function bridgeFixture({ questionTargets }: { questionTargets?: boolean } = {}) {
  const root = {
    status: "ready" as const,
    recordingsDir: "/synthetic/recordings",
    overrideDir: null,
    candidates: ["/synthetic/recordings"],
    message: null,
  };
  const listeners = new Set<(event: SuperwhisperEvent) => void>();
  const bridge = {
    getStatus: vi.fn<DesktopSuperwhisperBridge["getStatus"]>(async () => ({
      supported: true,
      root,
      activeArms: [],
      ...(questionTargets === undefined ? {} : { questionTargets }),
    })),
    arm: vi.fn<DesktopSuperwhisperBridge["arm"]>(async ({ target }) => armFixture(target)),
    cancel: vi.fn<DesktopSuperwhisperBridge["cancel"]>(async () => ({
      cancelled: true,
      arm: null,
    })),
    listActiveArms: vi.fn<DesktopSuperwhisperBridge["listActiveArms"]>(async () => []),
    listPendingDeliveries: vi.fn<DesktopSuperwhisperBridge["listPendingDeliveries"]>(
      async () => [],
    ),
    acknowledgeDelivery: vi.fn<DesktopSuperwhisperBridge["acknowledgeDelivery"]>(async () => ({
      acknowledged: true,
    })),
    setRootOverride: vi.fn<DesktopSuperwhisperBridge["setRootOverride"]>(async () => root),
    onEvent: vi.fn<DesktopSuperwhisperBridge["onEvent"]>((listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  } satisfies DesktopSuperwhisperBridge;
  return {
    bridge,
    root,
    emit: (event: SuperwhisperEvent) => {
      for (const listener of listeners) listener(event);
    },
  };
}
