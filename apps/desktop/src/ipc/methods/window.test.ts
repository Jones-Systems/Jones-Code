import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { DesktopBridge, ManagedPolicyLimits } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import type * as Electron from "electron";

const { focusedWebContents, ownerWindow, exposeInMainWorld, invoke, buildFromTemplate } =
  vi.hoisted(() => ({
    focusedWebContents: vi.fn(),
    ownerWindow: vi.fn(),
    exposeInMainWorld: vi.fn(),
    invoke: vi.fn(),
    buildFromTemplate:
      vi.fn<(template: Electron.MenuItemConstructorOptions[]) => Pick<Electron.Menu, "popup">>(),
  }));
vi.mock("electron", () => ({
  webContents: { getFocusedWebContents: focusedWebContents },
  BrowserWindow: { fromWebContents: ownerWindow },
  Menu: { buildFromTemplate },
  contextBridge: { exposeInMainWorld },
  ipcRenderer: { invoke, sendSync: vi.fn(() => false) },
  webFrame: {},
  webUtils: {},
}));

vi.mock("@clerk/electron/preload", () => ({ exposeClerkBridge: vi.fn() }));

import * as DesktopAppIdentity from "../../app/DesktopAppIdentity.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopBackendConfiguration from "../../backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "../../shell/DesktopShellEnvironment.ts";
import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as DesktopWslEnvironment from "../../wsl/DesktopWslEnvironment.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronMenu from "../../electron/ElectronMenu.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  getLocalEnvironmentBootstraps,
  installRelayTelemetryEnabled,
  pickFolder,
  getPreviewAutomationRuntimeIdentity,
  probeRemoteEditors,
  readMedia,
  showContextMenu,
  syncHtmlFullscreen,
  toLocalBackendPath,
} from "./window.ts";

const readyWslConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "wsl.exe",
  args: ["-d", "Ubuntu", "--", "node", "/app/bin.mjs"],
  entryPath: "/app/bin.mjs",
  cwd: "/app",
  env: {},
  extendEnv: false,
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3774,
    host: "0.0.0.0",
    desktopBootstrapToken: "bootstrap-token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  bootstrapDelivery: "stdin",
  httpBaseUrl: new URL("http://127.0.0.1:3774"),
  captureOutput: true,
  preflightFailure: Option.none(),
  runningDistro: "Ubuntu",
};

const defaultWslInstance: DesktopBackendManager.DesktopBackendInstance = {
  id: DesktopBackendManager.BackendInstanceId("wsl:default"),
  label: Effect.succeed("WSL (default distro)"),
  start: Effect.void,
  stop: () => Effect.void,
  currentConfig: Effect.succeedSome(readyWslConfig),
  snapshot: Effect.succeed({
    desiredRunning: true,
    ready: true,
    activePid: Option.some(123),
    restartAttempt: 0,
    restartScheduled: false,
  }),
  waitForReady: () => Effect.succeed(true),
};

const backendConfigurationLayer = Layer.succeed(
  DesktopBackendConfiguration.DesktopBackendConfiguration,
  {
    resolvePrimary: Effect.die("unexpected resolvePrimary"),
    resolvePrimaryLabel: Effect.succeed("Windows"),
    resolveWsl: () => Effect.die("unexpected resolveWsl"),
    currentBootstrapToken: Effect.succeed("current-window-token"),
  } satisfies DesktopBackendConfiguration.DesktopBackendConfiguration["Service"],
);

const bootstrapsLayer = (instances: ReadonlyArray<DesktopBackendManager.DesktopBackendInstance>) =>
  Layer.merge(DesktopBackendPool.layerTest([...instances]), backendConfigurationLayer);

describe("getLocalEnvironmentBootstraps", () => {
  it.effect("hands out the current window's token to a backend launched with the secret", () =>
    Effect.gen(function* () {
      const result = yield* getLocalEnvironmentBootstraps.handler();

      assert.deepEqual(result, [
        {
          id: "wsl:default",
          label: "WSL (Ubuntu)",
          runningDistro: "Ubuntu",
          httpBaseUrl: "http://127.0.0.1:3774/",
          wsBaseUrl: "ws://127.0.0.1:3774/",
          bootstrapToken: "current-window-token",
        },
      ]);
    }).pipe(
      Effect.provide(
        bootstrapsLayer([
          {
            ...defaultWslInstance,
            currentConfig: Effect.succeedSome({
              ...readyWslConfig,
              bootstrap: {
                ...readyWslConfig.bootstrap,
                desktopBootstrapSecret: "desktop-secret",
              },
            }),
          },
        ]),
      ),
    ),
  );

  it.effect("includes the token only once the backend has reported ready", () =>
    Effect.gen(function* () {
      const result = yield* getLocalEnvironmentBootstraps.handler();

      assert.deepEqual(result, [
        {
          id: "wsl:default",
          label: "WSL (Ubuntu)",
          runningDistro: "Ubuntu",
          httpBaseUrl: "http://127.0.0.1:3774/",
          wsBaseUrl: "ws://127.0.0.1:3774/",
        },
      ]);
    }).pipe(
      Effect.provide(
        bootstrapsLayer([
          {
            ...defaultWslInstance,
            snapshot: Effect.succeed({
              desiredRunning: true,
              ready: false,
              activePid: Option.some(123),
              restartAttempt: 0,
              restartScheduled: false,
            }),
          },
        ]),
      ),
    ),
  );
});

describe("pickFolder", () => {
  const pick = (
    targetEnvironmentId: string,
    selectedFolder: string,
    { wslOnly = false, instances = [defaultWslInstance], wslInstalled = true } = {},
  ) =>
    pickFolder.handler({ targetEnvironmentId }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "win32",
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          Layer.mock(ElectronDialog.ElectronDialog)({
            pickFolder: () => Effect.succeedSome(selectedFolder),
          }),
          Layer.mock(ElectronWindow.ElectronWindow)({ focusedMainOrFirst: Effect.succeedNone }),
          DesktopBackendPool.layerTest(instances),
          DesktopAppSettings.layerTest({
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: true,
            wslBackendEnabled: true,
            wslOnly,
          }),
          // Debian became the Windows default after wsl:default started on Ubuntu.
          DesktopWslEnvironment.layerTest({
            isAvailable: true,
            recheckAvailability: () => wslInstalled,
            distros: [
              { name: "Ubuntu", isDefault: false, version: 2 },
              { name: "Debian", isDefault: true, version: 2 },
            ],
          }),
        ),
      ),
    );

  it.effect("converts a WSL folder only for the distro the target backend runs", () =>
    Effect.gen(function* () {
      const debian = "\\\\wsl$\\Debian\\tmp\\demo";
      const spaced = "\\\\wsl$\\Debian Dev\\tmp\\demo";
      assert.strictEqual(yield* pick("wsl:default", debian), debian);
      assert.strictEqual(yield* pick("wsl:default", spaced), spaced);
      assert.strictEqual(
        yield* pick("wsl:default", "\\\\wsl.localhost\\ubuntu\\tmp\\demo"),
        "/tmp/demo",
      );
      // An unpooled target has no known distro, so the renderer routes the folder.
      assert.strictEqual(yield* pick("wsl:Arch", debian), debian);
      // WSL-only mode runs the WSL backend as the primary instance.
      const primaryOnly = {
        wslOnly: true,
        instances: [
          { ...defaultWslInstance, id: DesktopBackendManager.BackendInstanceId("primary") },
        ],
      };
      assert.strictEqual(yield* pick("wsl:Ubuntu", debian, primaryOnly), debian);
      assert.strictEqual(
        yield* pick("wsl:Ubuntu", "\\\\wsl$\\Ubuntu\\tmp\\demo", primaryOnly),
        "/tmp/demo",
      );
      // WSL uninstalled while the picker still targets it: no dialog, and no wsl.exe behind it.
      assert.isNull(yield* pick("wsl:default", debian, { wslInstalled: false }));
    }),
  );
});

describe("toLocalBackendPath", () => {
  const { runningDistro: _, ...windowsConfig } = readyWslConfig;
  it.effect("converts paths through wslpath only for backends running in WSL", () =>
    Effect.gen(function* () {
      const convert = (backendId: string, path = "C:\\Users\\me\\project") =>
        toLocalBackendPath.handler({ backendId, path });
      assert.strictEqual(yield* convert("primary"), "C:\\Users\\me\\project");
      assert.strictEqual(yield* convert("wsl:default"), "/drives/c/Users/me/project");
      assert.strictEqual(yield* convert("wsl:missing"), null);
      assert.strictEqual(
        yield* convert("wsl:default", "\\\\wsl.localhost\\ubuntu\\home\\me\\repo"),
        "/home/me/repo",
      );
      assert.strictEqual(yield* convert("wsl:default", "\\\\wsl$\\Debian\\home\\me\\repo"), null);
      assert.strictEqual(
        yield* convert("primary", "\\\\wsl$\\Debian\\home\\me\\repo"),
        "\\\\wsl$\\Debian\\home\\me\\repo",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          DesktopBackendPool.layerTest([
            {
              ...defaultWslInstance,
              id: DesktopBackendManager.BackendInstanceId("primary"),
              currentConfig: Effect.succeedSome(windowsConfig),
            },
            defaultWslInstance,
          ]),
          DesktopWslEnvironment.layerTest({
            windowsToWslPath: (distro, windowsPath) =>
              distro === "Ubuntu" && windowsPath === "C:\\Users\\me\\project"
                ? Option.some("/drives/c/Users/me/project")
                : Option.none(),
          }),
        ),
      ),
    ),
  );
});

describe("installRelayTelemetryEnabled", () => {
  // The renderer reads this over sync IPC, so the answer must not wait on the filesystem.
  const relayTelemetryEnabled = (
    env: NodeJS.ProcessEnv,
    policy?: Parameters<typeof DesktopManagedPolicy.layerTest>[0],
    loginShellEnv: NodeJS.ProcessEnv = {},
  ) =>
    Effect.gen(function* () {
      const listeners = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
      const ipcMain: DesktopIpc.DesktopIpcMain = {
        removeHandler: () => undefined,
        handle: () => undefined,
        removeAllListeners: (channel) => void listeners.delete(channel),
        on: (channel, listener) => void listeners.set(channel, listener),
      };
      let discoveryFinished = false;
      const ask = () => {
        const event = { returnValue: undefined as unknown };
        listeners.get(IpcChannels.GET_RELAY_TELEMETRY_ENABLED_CHANNEL)?.(event as never);
        return event.returnValue;
      };
      yield* installRelayTelemetryEnabled().pipe(
        Effect.provideService(HostProcess.Environment, env),
        Effect.provideService(DesktopShellEnvironment.DesktopShellEnvironment, {
          installIntoProcess: Effect.succeed(true),
          awaitDiscovery: Effect.succeed(true),
          awaitUserShellDiscovery: Effect.succeed(true),
          discoveryFinished: Effect.sync(() => discoveryFinished),
          updates: Stream.empty,
        }),
        Effect.provide(
          Layer.mergeAll(DesktopIpc.layerTest(ipcMain), DesktopManagedPolicy.layerTest(policy)),
        ),
      );
      const beforeDiscovery = ask();
      // The login shell's values land in the process env after startup has installed handlers.
      Object.assign(env, loginShellEnv);
      discoveryFinished = true;
      return { beforeDiscovery, afterDiscovery: ask() };
    }).pipe(Effect.scoped);

  it.effect("reads the desktop host opt-out before returning the renderer policy", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* relayTelemetryEnabled({ T3CODE_TELEMETRY_ENABLED: "false" }), {
        beforeDiscovery: false,
        afterDiscovery: false,
      });
      // Undecided until the login shell is read, so the renderer asks again instead of opting out.
      assert.deepEqual(yield* relayTelemetryEnabled({}), {
        beforeDiscovery: null,
        afterDiscovery: true,
      });
      assert.deepEqual(
        yield* relayTelemetryEnabled({}, undefined, { T3CODE_TELEMETRY_ENABLED: "false" }),
        { beforeDiscovery: null, afterDiscovery: false },
      );
    }),
  );

  it.effect("turns relay tracing off when the managed policy turns telemetry off", () =>
    Effect.gen(function* () {
      const policy = (limits: ManagedPolicyLimits) => ({
        schemaVersion: 1 as const,
        organization: "Example Corp",
        limits,
      });
      const after = function* (...args: Parameters<typeof relayTelemetryEnabled>) {
        return (yield* relayTelemetryEnabled(...args)).afterDiscovery;
      };
      assert.isFalse(yield* after({}, policy({ telemetry: false })));
      assert.isTrue(yield* after({}, policy({ webhookTasks: false })));
      // A policy that cannot be read fails closed.
      assert.isFalse(
        yield* after({}, new ManagedPolicyFileError({ path: "/test", reason: "bad JSON" })),
      );
    }),
  );
});

describe("readMedia", () => {
  it.effect("reads http(s) media only for the main window", () =>
    Effect.gen(function* () {
      const mib = new Uint8Array(1024 * 1024);
      const fetch = vi.fn(async (url: string) => {
        if (url.endsWith("/missing.png")) return new Response("Not Found", { status: 404 });
        if (url.endsWith("/small.png")) return new Response(new Uint8Array([1, 2]));
        let sent = 0;
        // 257 MiB from one reused chunk: over the cap without allocating it.
        const huge = new ReadableStream<Uint8Array>({
          pull: (controller) => (sent++ < 257 ? controller.enqueue(mib) : controller.close()),
        });
        return new Response(huge);
      });
      const main = {
        webContents: { id: 1, session: { fetch } },
      } as unknown as Electron.BrowserWindow;
      const read = (url: string, senderId: number) =>
        readMedia
          .handler(url, { sender: { id: senderId } })
          .pipe(
            Effect.provide(
              Layer.mock(ElectronWindow.ElectronWindow)({ main: Effect.succeedSome(main) }),
            ),
          );

      assert.strictEqual(yield* read("https://example.com/a.png", 2), null);
      assert.strictEqual(yield* read("file:///etc/passwd", 1), null);
      assert.strictEqual(fetch.mock.calls.length, 0);
      assert.deepEqual(yield* read("https://example.com/small.png", 1), {
        status: 200,
        mimeType: "",
        data: Buffer.from([1, 2]),
      });
      assert.deepEqual(yield* read("https://example.com/missing.png", 1), {
        status: 404,
        mimeType: "text/plain;charset=UTF-8",
        data: new Uint8Array(),
      });
      assert.deepEqual(yield* read("https://example.com/huge.mp4", 1), {
        status: 413,
        mimeType: "",
        data: new Uint8Array(),
      });
    }),
  );
  it.effect("rejects a declared oversized Content-Length without reading the body", () =>
    Effect.gen(function* () {
      let pulls = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          pulls++;
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
        cancel: () => {
          cancelled = true;
        },
      });
      const fetch = vi.fn(
        async () =>
          new Response(body, { headers: { "content-length": String(1024 * 1024 * 1024) } }),
      );
      const main = {
        webContents: { id: 1, session: { fetch } },
      } as unknown as Electron.BrowserWindow;

      const result = yield* readMedia
        .handler("https://example.com/huge.mp4", { sender: { id: 1 } })
        .pipe(
          Effect.provide(
            Layer.mock(ElectronWindow.ElectronWindow)({ main: Effect.succeedSome(main) }),
          ),
        );

      assert.deepEqual(result, { status: 413, mimeType: "", data: new Uint8Array() });
      assert.isTrue(cancelled);
      // The stream pulls once to fill its queue before anyone reads.
      assert.isAtMost(pulls, 1);
    }),
  );
});

describe("showContextMenu", () => {
  it.effect("places thread assignment after editing roles in the native Writing Tools menu", () =>
    Effect.gen(function* () {
      const frame = {} as Electron.WebFrameMain;
      const window = {
        id: 1,
        webContents: { id: 2, mainFrame: frame, getZoomFactor: () => 1 },
      } as Electron.BrowserWindow;
      const popup = vi.fn((options: Electron.PopupOptions) => options.callback?.());
      buildFromTemplate.mockReturnValueOnce({ popup });

      yield* showContextMenu
        .handler(
          {
            items: [{ id: "assign-thread", label: "Assign thread" }],
            position: { x: 10, y: 20 },
            source: "mouse",
            textSelection: true,
          },
          { sender: window.webContents, senderFrame: frame },
        )
        .pipe(
          Effect.provide(
            Layer.merge(
              Layer.mock(ElectronWindow.ElectronWindow)({
                focusedMainOrFirst: Effect.succeedSome(window),
              }),
              ElectronMenu.layer.pipe(Layer.provide(Layer.succeed(HostProcess.Platform, "darwin"))),
            ),
          ),
        );

      const template = buildFromTemplate.mock.lastCall?.[0] ?? [];
      assert.deepEqual(
        template.map((item) => item.role ?? item.label ?? item.type),
        ["cut", "copy", "paste", "selectAll", "separator", "Assign thread"],
      );
      assert.strictEqual(template[1]?.enabled, true);
      assert.strictEqual(popup.mock.lastCall?.[0].frame, frame);
    }),
  );

  it.effect("uses native accelerators for context menu shortcuts", () =>
    Effect.gen(function* () {
      const window = {
        id: 1,
        webContents: { id: 2, getZoomFactor: () => 1 },
      } as Electron.BrowserWindow;
      const popup = vi.fn((options: Electron.PopupOptions) => options.callback?.());
      buildFromTemplate.mockReturnValueOnce({ popup });

      yield* showContextMenu
        .handler({
          items: [
            {
              id: "pin",
              label: "Pin thread",
              detail: "⇧⌘P",
              accelerator: "Shift+Command+P",
            },
            {
              id: "snooze",
              label: "Snooze",
              accelerator: "Shift+Command+Z",
              children: [{ id: "snooze:hour", label: "In 1 hour", detail: "3:00 PM" }],
            },
          ],
          position: { x: 10, y: 20 },
          source: "mouse",
        })
        .pipe(
          Effect.provide(
            Layer.merge(
              Layer.mock(ElectronWindow.ElectronWindow)({
                focusedMainOrFirst: Effect.succeedSome(window),
              }),
              ElectronMenu.layer.pipe(Layer.provide(Layer.succeed(HostProcess.Platform, "darwin"))),
            ),
          ),
        );

      const template = buildFromTemplate.mock.lastCall?.[0] ?? [];
      assert.strictEqual(template[0]?.label, "Pin thread");
      assert.strictEqual(template[0]?.accelerator, "Shift+Command+P");
      assert.strictEqual(template[0]?.registerAccelerator, false);
      assert.strictEqual(template[1]?.label, "Snooze");
      assert.strictEqual(template[1]?.accelerator, undefined);
      const snoozeSubmenu = template[1]?.submenu as
        | Electron.MenuItemConstructorOptions[]
        | undefined;
      assert.strictEqual(snoozeSubmenu?.[0]?.label, "In 1 hour (3:00 PM)");
      assert.strictEqual(snoozeSubmenu?.[0]?.accelerator, undefined);
    }),
  );
});

describe("syncHtmlFullscreen", () => {
  const fullscreenWindow = (fullscreen: boolean, { animatedExit = false } = {}) => {
    let current = fullscreen;
    let exiting = false;
    const queued: boolean[] = [];
    const leaveListeners: Array<() => void> = [];
    const leave = () => {
      current = false;
      for (const listener of leaveListeners) listener();
    };
    // Like macOS, an animated exit keeps reporting fullscreen and queues requests until it ends.
    const setFullScreen = vi.fn((next: boolean) => {
      if (exiting) queued.push(next);
      else if (next) current = true;
      else if (!current) return;
      else if (animatedExit) exiting = true;
      else leave();
    });
    const finishExit = () => {
      exiting = false;
      leave();
      for (const next of queued.splice(0)) setFullScreen(next);
    };
    const window = {
      webContents: { id: 1 },
      isDestroyed: () => false,
      isFullScreen: () => current,
      setFullScreen,
      on: (event: string, listener: () => void) => {
        if (event === "leave-full-screen") leaveListeners.push(listener);
      },
    } as unknown as Electron.BrowserWindow;
    const layer = Layer.mock(ElectronWindow.ElectronWindow)({ main: Effect.succeedSome(window) });
    return { window, setFullScreen, finishExit, layer };
  };
  const fromMainRenderer = { sender: { id: 1 } };

  it.effect("takes the screen for the app's own fullscreen element and gives it back", () => {
    const { window, layer } = fullscreenWindow(false);
    return Effect.gen(function* () {
      yield* syncHtmlFullscreen.handler(true, fromMainRenderer);
      assert.isTrue(window.isFullScreen());

      yield* syncHtmlFullscreen.handler(false, fromMainRenderer);
      assert.isFalse(window.isFullScreen());
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps a window the user had already made fullscreen", () => {
    const { window, setFullScreen, layer } = fullscreenWindow(true);
    return Effect.gen(function* () {
      yield* syncHtmlFullscreen.handler(true, fromMainRenderer);
      yield* syncHtmlFullscreen.handler(false, fromMainRenderer);

      assert.isTrue(window.isFullScreen());
      assert.strictEqual(setFullScreen.mock.calls.length, 0);
    }).pipe(Effect.provide(layer));
  });
});

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "finds remote editors installed without PATH launchers",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-editors-" });
      for (const app of ["Cursor", "Visual Studio Code", "WebStorm"]) {
        const executable = path.join(
          home,
          "Applications",
          `${app}.app`,
          app === "WebStorm" ? "Contents/MacOS/webstorm" : "Contents/Resources/app/bin/code",
        );
        yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
        yield* fs.writeFileString(executable, "#!/bin/sh\n");
        yield* fs.chmod(executable, 0o755);
      }
      const editors = yield* probeRemoteEditors.handler(undefined).pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: home,
          PATH: path.join(home, "empty"),
        }),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      assert.include(editors, "cursor");
      assert.include(editors, "vscode");
      assert.include(editors, "webstorm");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

describe("getPreviewAutomationRuntimeIdentity", () => {
  const descriptor = {
    schemaVersion: 1,
    runtimeKind: "electron",
    runtimeInstanceId: "synthetic-runtime",
    appVersion: "1.2.3",
    buildCommit: "a".repeat(40),
  } as const;

  it.effect("returns the service descriptor through the registered async IPC method", () =>
    Effect.gen(function* () {
      let listener: DesktopIpc.DesktopIpcHandleListener | undefined;
      const ipc = DesktopIpc.make(
        {
          removeHandler: vi.fn(),
          removeAllListeners: vi.fn(),
          on: vi.fn(),
          handle: (channel, registered) => {
            assert.equal(channel, IpcChannels.GET_PREVIEW_AUTOMATION_RUNTIME_IDENTITY_CHANNEL);
            listener = registered;
          },
        },
        // The fixture invokes the listener as this trusted renderer.
        (event) => Effect.succeed(event.sender.id === 1),
      );
      yield* ipc.handle(getPreviewAutomationRuntimeIdentity);
      assert.deepEqual(
        yield* Effect.promise(async () => listener!({ sender: { id: 1 } }, undefined)),
        descriptor,
      );
      const invalidPayload = yield* Effect.exit(
        getPreviewAutomationRuntimeIdentity.handler("unexpected"),
      );
      assert.equal(invalidPayload._tag, "Failure");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mock(DesktopAppIdentity.DesktopAppIdentity)({
          previewAutomationRuntimeIdentity: Effect.succeed(descriptor),
        }),
      ),
    ),
  );

  it.effect("rejects a descriptor that violates the IPC result schema", () =>
    getPreviewAutomationRuntimeIdentity.handler(undefined).pipe(
      Effect.provide(
        Layer.mock(DesktopAppIdentity.DesktopAppIdentity)({
          previewAutomationRuntimeIdentity: Effect.succeed({
            ...descriptor,
            schemaVersion: 2,
          } as unknown as typeof descriptor),
        }),
      ),
      Effect.exit,
      Effect.tap((exit) => Effect.sync(() => assert.equal(exit._tag, "Failure"))),
    ),
  );

  it("exposes an async preload getter using the identity channel", async () => {
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    vi.stubGlobal("document", Object.assign(new EventTarget(), { fullscreenElement: null }));
    // The build injects the connect config; a test run has no build.
    vi.stubGlobal("__T3CODE_BUILD_CONNECT_CONFIG__", null);
    try {
      await import("../../preload.ts");
      const bridge = exposeInMainWorld.mock.calls.find(
        ([name]) => name === "desktopBridge",
      )?.[1] as DesktopBridge;
      assert.equal(bridge.installPlan, undefined);
      invoke.mockResolvedValueOnce(descriptor);
      assert.deepEqual(await bridge.getPreviewAutomationRuntimeIdentity!(), descriptor);
      assert.deepEqual(invoke.mock.calls.at(-1), [
        IpcChannels.GET_PREVIEW_AUTOMATION_RUNTIME_IDENTITY_CHANNEL,
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
