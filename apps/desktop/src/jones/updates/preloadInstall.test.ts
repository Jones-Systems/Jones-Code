/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { it as effectIt } from "@effect/vitest";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import {
  UPDATE_INSTALL_CHANNEL,
  UPDATE_DOWNLOAD_CHANNEL,
  UPDATE_DISCARD_CHANNEL,
  FLEET_UPDATES_CHANNEL,
} from "../../ipc/channels.ts";
import { make as makeDesktopIpc, type DesktopIpcHandleListener } from "../../ipc/DesktopIpc.ts";
import { discardUpdate, downloadUpdate, installUpdate } from "../../ipc/methods/updates.ts";
import * as DesktopUpdates from "../../updates/DesktopUpdatesService.ts";
import { createInitialDesktopUpdateState } from "../../updates/updateMachine.ts";
import { registerDesktopUpdateIpc } from "./updateIpcRegistration.ts";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue({ accepted: true }),
  expose: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: mocks.expose },
  ipcRenderer: {
    invoke: mocks.invoke,
    sendSync: vi.fn((channel: string) =>
      channel === "desktop:jones-install-plan-available" ? true : undefined,
    ),
    on: mocks.on,
    removeListener: mocks.removeListener,
  },
  webFrame: {},
  webUtils: {},
}));
vi.mock("@clerk/electron/preload", () => ({ exposeClerkBridge: vi.fn() }));
vi.mock("electron-updater", () => ({ autoUpdater: {} }));

let bridge: DesktopBridge;
beforeAll(async () => {
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  vi.stubGlobal("document", Object.assign(new EventTarget(), { fullscreenElement: null }));
  // The build injects the connect config; a test run has no build.
  vi.stubGlobal("__T3CODE_BUILD_CONNECT_CONFIG__", null);
  await import("../../preload.ts");
  bridge = mocks.expose.mock.calls.find(([name]) => name === "desktopBridge")![1];
});
afterAll(() => vi.unstubAllGlobals());

describe("desktop preload install bridge", () => {
  it("keeps native plan mutation limited to the typed request and disposes its event subscription", async () => {
    await bridge.installPlan!({ type: "read" });
    expect(mocks.invoke).toHaveBeenLastCalledWith("desktop:jones-install-plan", { type: "read" });
    const listener = vi.fn();
    const unsubscribe = bridge.onInstallPlan!(listener);
    const [channel, wrapped] = mocks.on.mock.calls.at(-1)!;
    expect(channel).toBe("desktop:jones-install-plan-state");
    unsubscribe();
    expect(mocks.removeListener).toHaveBeenCalledWith(channel, wrapped);
    expect("bindLaptopInstall" in bridge).toBe(false);
    expect("recordLaptopOutcome" in bridge).toBe(false);
  });

  it("forwards the exact Download selection and preserves argument-free upstream requests", async () => {
    const selection = { artifactId: 123, sourceSha: "a".repeat(40) };
    await bridge.downloadUpdate(selection);
    expect(mocks.invoke).toHaveBeenLastCalledWith(UPDATE_DOWNLOAD_CHANNEL, selection);
    await bridge.downloadUpdate();
    expect(mocks.invoke).toHaveBeenLastCalledWith(UPDATE_DOWNLOAD_CHANNEL);
  });

  it("forwards the exact discard handle", async () => {
    await bridge.discardUpdate!("staged-build-123");
    expect(mocks.invoke).toHaveBeenLastCalledWith(UPDATE_DISCARD_CHANNEL, "staged-build-123");
  });

  it("forwards an explicit native campaign and exposes no outcome setter", async () => {
    const campaignId = "11111111-1111-4111-8111-111111111111";
    await bridge.installUpdate("staged-build-123", campaignId);
    expect(mocks.invoke).toHaveBeenLastCalledWith(UPDATE_INSTALL_CHANNEL, {
      stagedHandle: "staged-build-123",
      campaignId,
    });
    await bridge.fleetUpdates!({ action: "read" });
    expect(mocks.invoke).toHaveBeenLastCalledWith(FLEET_UPDATES_CHANNEL, { action: "read" });
  });

  it("preserves the exact Jones staged handle across Electron IPC", async () => {
    await bridge.installUpdate("staged-build-123");
    expect(mocks.invoke).toHaveBeenLastCalledWith(UPDATE_INSTALL_CHANNEL, "staged-build-123");
  });

  it("preserves upstream's no-argument install request", async () => {
    await bridge.installUpdate();
    expect(mocks.invoke).toHaveBeenLastCalledWith(UPDATE_INSTALL_CHANNEL);
  });
});

describe("desktop install IPC decoding", () => {
  function harness(jones = false) {
    const state = createInitialDesktopUpdateState(
      "1.0.0",
      { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
      "latest",
    );
    if (jones)
      state.jones = {
        source: "jones-actions",
        channel: "jones-main",
        phase: "available",
        capability: { check: true, download: true, install: false },
      };
    const result = { accepted: true, completed: false, state };
    const discardStaged = vi.fn(() => Effect.succeed(result));
    const downloadSelected = vi.fn(() => Effect.succeed(result));
    const download = vi.fn(() => result);
    const installStaged = vi.fn(() => Effect.succeed(result));
    const install = vi.fn(() => result);
    const service = DesktopUpdates.DesktopUpdates.of({
      getState: Effect.succeed(state),
      isActionActive: Effect.succeed(false),
      isInstallActive: Effect.succeed(false),
      subscribe: Effect.succeed({ latest: state, changes: Stream.empty }),
      emitState: Effect.void,
      disabledReason: Effect.succeedNone,
      configure: Effect.void,
      setChannel: () => Effect.succeed(state),
      check: () => Effect.succeed({ checked: true, state }),
      download: Effect.sync(download),
      downloadSelected,
      discardStaged,
      install: Effect.sync(install),
      installStaged,
      installPrepared: () => Effect.succeed({ ...result, failed: false }),
    });
    const invoke = (payload: unknown) =>
      installUpdate
        .handler(payload)
        .pipe(Effect.provideService(DesktopUpdates.DesktopUpdates, service));
    const invokeDownload = (payload: unknown) =>
      downloadUpdate
        .handler(payload)
        .pipe(Effect.provideService(DesktopUpdates.DesktopUpdates, service));
    const invokeDiscard = (payload: unknown) =>
      discardUpdate
        .handler(payload)
        .pipe(Effect.provideService(DesktopUpdates.DesktopUpdates, service));
    return {
      state,
      service,
      invoke,
      installStaged,
      install,
      invokeDownload,
      download,
      downloadSelected,
      invokeDiscard,
      discardStaged,
    };
  }

  effectIt.effect("binds a valid campaign ID at the real install decoder", () =>
    Effect.gen(function* () {
      const { invoke, installStaged } = harness(true);
      const campaignId = "11111111-1111-4111-8111-111111111111";
      yield* invoke({ stagedHandle: "staged-build-123", campaignId });
      expect(installStaged).toHaveBeenCalledExactlyOnceWith("staged-build-123", campaignId);
      expect(
        Exit.isFailure(
          yield* Effect.exit(invoke({ stagedHandle: "staged-build-123", campaignId: "bad" })),
        ),
      ).toBe(true);
      expect(installStaged).toHaveBeenCalledOnce();
    }),
  );

  effectIt.effect("decodes exact discard handles and rejects malformed requests", () =>
    Effect.gen(function* () {
      const { invokeDiscard, discardStaged } = harness(true);
      yield* invokeDiscard("staged-build-123");
      expect(discardStaged).toHaveBeenCalledExactlyOnceWith("staged-build-123");
      expect(Exit.isFailure(yield* Effect.exit(invokeDiscard(undefined)))).toBe(true);
      expect(discardStaged).toHaveBeenCalledOnce();
    }),
  );

  effectIt.effect("decodes Download selection and refuses missing Jones selection", () =>
    Effect.gen(function* () {
      const { invokeDownload, download, downloadSelected } = harness(true);
      const selection = { artifactId: 123, sourceSha: "a".repeat(40) };
      yield* invokeDownload(selection);
      expect(downloadSelected).toHaveBeenCalledExactlyOnceWith(selection);
      expect(yield* invokeDownload(undefined)).toMatchObject({ accepted: false });
      expect(download).not.toHaveBeenCalled();
      expect(Exit.isFailure(yield* Effect.exit(invokeDownload({ artifactId: "bad" })))).toBe(true);
      expect(downloadSelected).toHaveBeenCalledOnce();
    }),
  );

  effectIt.effect(
    "routes legacy Download through preload and the registered Electron handler",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { state, service, download, downloadSelected } = harness();
          const downloading = {
            ...state,
            status: "downloading" as const,
            availableVersion: "1.1.0",
          };
          download.mockReturnValue({ accepted: true, completed: false, state: downloading });
          const handlers = new Map<string, DesktopIpcHandleListener>();
          const event = { sender: { id: 1 } };
          const ipc = makeDesktopIpc(
            {
              handle: (channel, handler) => {
                handlers.set(channel, handler);
              },
              removeHandler: (channel) => {
                handlers.delete(channel);
              },
              on: () => {},
              removeAllListeners: () => {},
            },
            (request) => Effect.succeed(request.sender.id === event.sender.id),
          );
          yield* registerDesktopUpdateIpc(ipc).pipe(
            Effect.provideService(DesktopUpdates.DesktopUpdates, service),
          );
          mocks.invoke.mockImplementationOnce((channel: string, payload?: unknown) => {
            const handler = handlers.get(channel);
            if (handler === undefined)
              throw new Error("The legacy download handler was not registered.");
            return Promise.resolve(handler(event, payload));
          });
          expect(yield* Effect.promise(() => bridge.downloadUpdate())).toMatchObject({
            accepted: true,
            completed: false,
            state: { status: "downloading", availableVersion: "1.1.0" },
          });
          expect(mocks.invoke).toHaveBeenLastCalledWith(UPDATE_DOWNLOAD_CHANNEL);
          expect(download).toHaveBeenCalledOnce();
          expect(downloadSelected).not.toHaveBeenCalled();
        }),
      ),
  );

  effectIt.effect("routes the handle through the real IPC decoder to the staged installer", () =>
    Effect.gen(function* () {
      const { invoke, installStaged, install } = harness(true);
      yield* invoke("staged-build-123");
      expect(installStaged).toHaveBeenCalledExactlyOnceWith("staged-build-123");
      expect(install).not.toHaveBeenCalled();
    }),
  );

  effectIt.effect("routes the no-argument request to the upstream installer", () =>
    Effect.gen(function* () {
      const { invoke, installStaged, install } = harness();
      yield* invoke(undefined);
      expect(install).toHaveBeenCalledOnce();
      expect(installStaged).not.toHaveBeenCalled();
    }),
  );

  effectIt.effect("rejects malformed install payloads before either installer runs", () =>
    Effect.gen(function* () {
      const { invoke, installStaged, install } = harness();
      const exit = yield* Effect.exit(invoke(123));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(install).not.toHaveBeenCalled();
      expect(installStaged).not.toHaveBeenCalled();
    }),
  );
});
