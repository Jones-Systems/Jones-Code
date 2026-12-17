import { localVitestWorkers } from "../../scripts/jones/ci/local-vitest-workers.ts";
import { guardLaptopTests } from "../../scripts/jones/laptop-test-guard.ts";
import { typecheckTask } from "../../scripts/jones/tsrs/task-cache.ts";
import "vite-plus/test/config";
import * as NodeOS from "node:os";

// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vite resolves the fixed custody artifact synchronously outside an Effect runtime.
import * as NodePath from "node:path";
import type { DesktopBridge } from "@t3tools/contracts";
import { defaultInclude, defineConfig } from "vite-plus";
import { Rolldown } from "vite-plus/pack";

import { isDesktopRuntimeExternalDependency } from "../../scripts/lib/desktop-external-packages.ts";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";

guardLaptopTests("vite");
// Share V8 bytecode across test forks.
if (process.env.VITEST === "true") {
  process.env.NODE_COMPILE_CACHE ??= `${import.meta.dirname}/node_modules/.cache/node-compile-cache`;
}
const repoEnv = loadRepoEnv();
const domTests = ["src/preview/PickPreload.test.ts"];
const retentionTests = ["src/jones/updates/installRetention.test.ts"];
const unitSetupFiles = [
  "../../packages/shared/src/testing/longTempDir.ts",
  "../../packages/shared/src/testing/providerEnv.ts",
  "../../packages/shared/src/testing/gitEnv.ts",
];

// Opt in only suites with self-contained fixtures. New tests get fresh forks by
// default so module mocks, process globals and timers cannot leak across files.
const sharedForkTests = [
  "src/app/DesktopAppActivationBroker.test.ts",
  "src/app/DesktopAppIdentity.test.ts",
  "src/app/DesktopCliCommand.test.ts",
  "src/app/DesktopClockFormat.test.ts",
  "src/app/DesktopConnectionCatalogStore.test.ts",
  "src/app/DesktopCustomFrontend.test.ts",
  "src/app/DesktopEarlyElectronStartup.test.ts",
  "src/app/DesktopEnvironment.test.ts",
  "src/app/DesktopPrimaryPaste.test.ts",
  "src/app/DesktopStartupRecovery.test.ts",
  "src/app/DesktopUserData.test.ts",
  "src/app/DesktopUserDataOverride.test.ts",
  "src/app/DesktopWebLinks.test.ts",
  "src/app/stdioErrors.test.ts",
  "src/backend/DesktopBackendConfiguration.test.ts",
  "src/backend/DesktopLocalEnvironmentAuth.test.ts",
  "src/backend/DesktopServerExposure.test.ts",
  "src/backend/tailscaleEndpointProvider.test.ts",
  "src/electron/LinuxColorScheme.test.ts",
  "src/ipc/DesktopIpc.test.ts",
  "src/ipc/methods/localEnvironment.test.ts",
  "src/ipc/methods/snapShot.test.ts",
  "src/ipc/methods/sshEnvironment.test.ts",
  "src/ipc/methods/wsl.test.ts",
  "src/jones/attentionPanel/policy.test.ts",
  "src/jones/backendAppNap/backendAppNapGuard.test.ts",
  "src/jones/backendSupervision/backendPort.test.ts",
  "src/jones/backendSupervision/backendSupervision.test.ts",
  "src/jones/deviceMedia/DesktopDeviceMediaTunnel.test.ts",
  "src/jones/fleetUpdates/store.test.ts",
  "src/jones/installPlan/store.test.ts",
  "src/jones/jarvis/DesktopJarvisStatusService.test.ts",
  "src/jones/previewCompanion/CompanionCdpPolicy.test.ts",
  "src/jones/previewCompanion/CompanionConfig.test.ts",
  "src/jones/previewCompanion/CompanionProduct.test.ts",
  "src/jones/previewCompanion/CompanionProductUpdates.test.ts",
  "src/jones/previewCompanion/CompanionUplink.test.ts",
  "src/jones/previewCompanion/ipcMethods.test.ts",
  "src/jones/remedies.test.ts",
  "src/jones/sshRunner.test.ts",
  "src/jones/superwhisper/DesktopSuperwhisperService.test.ts",
  "src/jones/superwhisper/ipcMethods.test.ts",
  "src/jones/superwhisper/metaParser.test.ts",
  "src/jones/superwhisper/rootResolver.test.ts",
  "src/jones/threadMonitor/broker.test.ts",
  "src/jones/threadMonitor/policy.test.ts",
  "src/jones/threadMonitor/transport.test.ts",
  "src/jones/updates/backgroundPreparationPolicy.test.ts",
  "src/jones/updates/installRetentionGc.test.ts",
  "src/jones/updates/installStageTotality.test.ts",
  "src/jones/updates/jonesColdDarwinLayout.test.ts",
  "src/jones/updates/previewUpdateTarget.test.ts",
  "src/jones/updates/recoveryPreflight.test.ts",
  "src/jones/updates/stageSweep.test.ts",
  "src/jones/updates/stagingAdmission.test.ts",
  "src/jones/updates/updateChannels.test.ts",
  "src/legacyLocalStorageMerge.test.ts",
  "src/linuxSecretStorage.test.ts",
  "src/preview/AnnotationKeyboard.test.ts",
  "src/preview/AnnotationStroke.test.ts",
  "src/preview/BrowserImport/ChromiumCookies.test.ts",
  "src/preview/BrowserImport/CookieDatabase.test.ts",
  "src/preview/BrowserImport/FirefoxCookies.test.ts",
  "src/preview/BrowserImport/SafariCookies.test.ts",
  "src/preview/BrowserImport/SafariPermission.test.ts",
  "src/preview/BrowserImport/Sources.test.ts",
  "src/preview/PickTarget.test.ts",
  "src/preview/PickedElementPayload.test.ts",
  "src/preview/PreviewAssetUrl.test.ts",
  "src/preview/RecordingInput.test.ts",
  "src/preview/WebviewPreferences.test.ts",
  "src/preview/flattenOntoWhite.test.ts",
  "src/settings/DesktopAppSettings.test.ts",
  "src/settings/DesktopClientSettings.test.ts",
  "src/settings/DesktopSavedEnvironments.test.ts",
  "src/snapShot/captureConfigEdit.test.ts",
  "src/snapShot/snapShot.test.ts",
  "src/speech/AppleSpeech.test.ts",
  "src/ssh/DesktopSshPasswordPrompts.test.ts",
  "src/telemetry/DesktopTelemetryPublisher.test.ts",
  "src/updates/DesktopRemoteUpdates.test.ts",
  "src/updates/DesktopUpdates.test.ts",
  "src/updates/githubUpdateFeed.test.ts",
  "src/updates/releaseNotes.test.ts",
  "src/updates/remoteUpdateFlow.test.ts",
  "src/updates/updateMachine.test.ts",
  "src/window/AltMenuTap.test.ts",
  "src/window/RemoteRequestHeaders.test.ts",
  "src/window/SpellCheckerLanguages.test.ts",
  "src/wsl/DesktopWslBackend.test.ts",
  "src/wsl/DesktopWslServerTree.test.ts",
  "src/wsl/wslPathParsing.test.ts",
];

// Install only bundle externals; the server bundle already carries its dependency tree.
const isMainProcessExternal = (id: string) =>
  id === "electron" || id.startsWith("electron/") || isDesktopRuntimeExternalDependency(id);
// Both independently bundled entry points must use Node's one module cache entry.
const coldCustodyExternal = {
  name: "jones-cold-custody-single-instance",
  resolveId(id: string, importer?: string) {
    if (!importer || !id.startsWith(".")) return null;
    const normalizedImporter = importer.replaceAll("\\", "/");
    const offset = normalizedImporter.lastIndexOf("/src/");
    if (offset < 0) return null;
    const canonical = NodePath.posix.join(
      normalizedImporter.slice(0, offset),
      "src/jones/updates/jonesColdBackendCustody.ts",
    );
    return NodePath.posix.join(
      NodePath.posix.dirname(normalizedImporter),
      id.replaceAll("\\", "/"),
    ) === canonical
      ? { id: "./jones-cold-backend-custody.cjs", external: true }
      : null;
  },
};
const shouldLaunchElectronAfterPack = process.env.T3CODE_DESKTOP_DEV === "1";
// tsdown runs onSuccess through a shell. dash forks instead of exec'ing the last command, which
// would leave an `sh` between `vp pack` and the supervisor and hide `vp pack` dying from it.
const devElectronCommand =
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Build config has no Effect runtime.
  NodeOS.platform() === "win32"
    ? "node scripts/dev-electron.mjs"
    : "exec node scripts/dev-electron.mjs";
const clerkPublishableKey = repoEnv.T3CODE_CLERK_PUBLISHABLE_KEY?.trim();
const clerkJwtTemplate = repoEnv.T3CODE_CLERK_JWT_TEMPLATE?.trim();
const relayUrl = repoEnv.T3CODE_RELAY_URL?.trim();
const connectConfig: DesktopBridge["connectConfig"] =
  clerkPublishableKey && clerkJwtTemplate && relayUrl
    ? { clerkPublishableKey, clerkJwtTemplate, relayUrl }
    : null;
const publicConfigDefine = {
  __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: JSON.stringify(clerkPublishableKey ?? ""),
  __T3CODE_BUILD_CONNECT_CONFIG__: JSON.stringify(connectConfig),
};

const PAGE_WORLD_MODULE = /[\\/]src[\\/]preview[\\/]PageWorld\.ts$/;

/**
 * The preview preload passes `installPageWorld` to `contextBridge.executeInMainWorld`, which runs
 * the function's source text in the page. Inline the module's imports into the function body so
 * that text is complete on its own.
 */
const pageWorldFunction = (): Rolldown.Plugin => ({
  name: "t3code:preview-page-world",
  async load(id) {
    if (!PAGE_WORLD_MODULE.test(id)) return null;
    const bundle = await Rolldown.rolldown({ input: id, platform: "browser" });
    try {
      const { output } = await bundle.generate({ format: "iife", name: "pageWorld" });
      for (const file of await bundle.watchFiles) this.addWatchFile(file);
      return `export function installPageWorld(host) {\n${output[0].code}\nreturn pageWorld.installPageWorld(host);\n}\n`;
    } finally {
      await bundle.close();
    }
  },
});

export default defineConfig({
  run: {
    tasks: {
      build: {
        command:
          "node scripts/build-browser-secret.mjs && node scripts/build-apple-speech.mjs && node scripts/build-preview-annotation-css.mjs && vp pack",
        dependsOn: ["t3#build"],
        cache: false,
      },
      // CI bundle jobs skip the Linux browser secret helper; packaging stages one per arch.
      "build:bundle": {
        command: "node scripts/build-preview-annotation-css.mjs && vp pack",
        dependsOn: ["t3#build"],
        cache: false,
      },
      dev: {
        command:
          "node scripts/build-browser-secret.mjs && node scripts/build-apple-speech.mjs && node scripts/build-preview-annotation-css.mjs && cross-env T3CODE_DESKTOP_DEV=1 vp pack --watch",
        dependsOn: ["t3#build"],
        cache: false,
      },
      "dev:bundle": {
        command:
          "node scripts/build-browser-secret.mjs && node scripts/build-apple-speech.mjs && node scripts/build-preview-annotation-css.mjs && vp pack --watch",
        cache: false,
      },
      "dev:electron": {
        command: "node scripts/dev-electron.mjs",
        dependsOn: ["t3#build"],
        cache: false,
      },
      typecheck: typecheckTask("node ../../scripts/jones/tsrs/typecheck.ts --noEmit"),
    },
  },
  pack: [
    {
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      define: publicConfigDefine,
      // Main only uses a small set of schemas; avoid pulling unused client/RPC re-exports at boot.
      inputOptions: {
        treeshake: {
          moduleSideEffects: [
            { test: /[\\/]packages[\\/]contracts[\\/]src[\\/][^\\/]+\.ts$/, sideEffects: false },
            {
              test: /[\\/]packages[\\/]client-runtime[\\/]src[\\/][^\\/]+[\\/]index\.ts$/,
              sideEffects: false,
            },
          ],
        },
      },
      outputOptions: { codeSplitting: false },
      entry: ["src/main.ts"],
      plugins: [coldCustodyExternal],
      clean: true,
      deps: {
        alwaysBundle: (id) => !id.startsWith("node:") && !isMainProcessExternal(id),
        neverBundle: isMainProcessExternal,
        onlyBundle: false,
      },
      ...(shouldLaunchElectronAfterPack ? { onSuccess: devElectronCommand } : {}),
    },
    {
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      define: publicConfigDefine,
      entry: [
        "src/backend/DesktopBackendRecoveryWorker.ts",
        "src/electron/WindowsForegroundFocusWorker.ts",
        "src/snapShot/GlobalShiftShortcutWorker.ts",
        "src/snapShot/RegionSnapShotWorker.ts",
        "src/snapShot/SnapShotAccessibilityWorker.ts",
        "src/jones/updates/jonesStagingWorker.ts",
      ],
      clean: false,
      deps: {
        alwaysBundle: (id) => !id.startsWith("node:") && !isMainProcessExternal(id),
        neverBundle: isMainProcessExternal,
        onlyBundle: false,
      },
    },
    {
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      define: publicConfigDefine,
      entry: {
        "jones/updates/pickerVerificationMain": "src/jones/updates/pickerVerificationMain.ts",
      },
      clean: false,
      outputOptions: { codeSplitting: false },
      deps: {
        alwaysBundle: (id) => id !== "electron" && !id.startsWith("node:"),
        neverBundle: (id) => id === "electron" || id.startsWith("node:"),
        onlyBundle: false,
      },
    },
    {
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      define: publicConfigDefine,
      entry: {
        "jones/updates/pickerVerificationPreload": "src/jones/updates/pickerVerificationPreload.ts",
      },
      clean: false,
      outputOptions: { codeSplitting: false, banner: "(() => {", footer: "})();" },
      deps: {
        alwaysBundle: (id) => id !== "electron" && !id.startsWith("node:"),
        neverBundle: (id) => id === "electron" || id.startsWith("node:"),
        onlyBundle: false,
      },
    },
    {
      // boot and main require the same custody artifact; its private permits must never be duplicated.
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      entry: {
        boot: "src/boot.ts",
        compileCache: "src/compileCache.ts",
        serverCompileCache: "src/serverCompileCache.ts",
        "jones-cold-backend-custody": "src/jones/updates/jonesColdBackendCustody.ts",
      },
      plugins: [coldCustodyExternal],
      clean: false,
      deps: {
        alwaysBundle: (id) =>
          id === "@t3tools/shared/jones/previewCompanionProduct" ||
          id === "@t3tools/shared/jones/nativeWriterFence",
        neverBundle: (id) =>
          id === "ffi-rs" ||
          id.startsWith("@yuuang/ffi-rs-") ||
          id === "./main.cjs" ||
          id === "./compileCache.cjs" ||
          id === "./jones-cold-backend-custody.cjs",
      },
    },
    {
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      define: publicConfigDefine,
      entry: ["src/preload.ts"],
      // Electron's sandbox wrapper already binds setImmediate/clearImmediate.
      // Keep bundled Effect internals inside a separate lexical scope.
      outputOptions: { codeSplitting: false, banner: "(() => {", footer: "})();" },
      deps: {
        // Sandboxed Electron preloads cannot reliably resolve package imports
        // from inside the packaged ASAR. Bundle Clerk's preload bridge into the
        // preload artifact instead of leaving a runtime require() behind.
        alwaysBundle: (id) =>
          id === "@clerk/electron" ||
          id.startsWith("@clerk/electron/") ||
          id === "effect" ||
          id.startsWith("effect/") ||
          id.startsWith("@t3tools/contracts"),
      },
    },
    {
      // The isolated peer gets no Clerk or application bridge; keep its sandbox preload self-contained.
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      entry: { "jones/threadMonitor/preload": "src/jones/threadMonitor/preload.ts" },
      clean: false,
      outputOptions: { codeSplitting: false, banner: "(() => {", footer: "})();" },
      deps: {
        alwaysBundle: (id) => id !== "electron" && !id.startsWith("node:"),
        neverBundle: (id) => id === "electron" || id.startsWith("node:"),
      },
    },
    {
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      entry: ["src/preview-pick-preload.ts"],
      plugins: [pageWorldFunction()],
      deps: {
        alwaysBundle: (id) => id === "@t3tools/shared/keybindingMatching",
      },
    },
    {
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      entry: ["src/preview-pip-preload.ts"],
    },
    {
      // Sandboxed preloads must be self-contained, without shared runtime chunks.
      format: "cjs",
      outDir: "dist-electron",
      dts: false,
      sourcemap: true,
      outExtensions: () => ({ js: ".cjs" }),
      entry: ["src/mac-permission-preload.ts"],
    },
  ],
  test: {
    ...localVitestWorkers(),
    // The Windows lane runs workspace suites concurrently; filesystem-heavy
    // desktop integration tests can exceed Vitest's 5 second default there.
    testTimeout: 15_000,
    // `require("electron")` downloads a missing binary, so concurrent workers race to
    // extract it into the same dist/. Install it once before any worker starts.
    globalSetup: ["./scripts/ensure-electron-runtime.mjs"],
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          isolate: true,
          include: [...defaultInclude, "../../native/kde-snap-shot/src/*.test.ts"],
          exclude: [
            "**/node_modules/**",
            ...domTests,
            ...retentionTests,
            ...sharedForkTests,
            // node:test files with their own runners; Vitest would count them as empty passes.
            "scripts/ui-evidence/**/*.test.mjs",
            "scripts/jones-thread-monitor-mac-smoke.test.mjs",
          ],
          setupFiles: unitSetupFiles,
        },
      },
      {
        extends: true,
        test: {
          name: "unit-shared",
          include: sharedForkTests,
          pool: "forks",
          isolate: false,
          sequence: { groupOrder: 1 },
          setupFiles: unitSetupFiles,
        },
      },
      {
        extends: true,
        test: {
          name: "unit-retention",
          include: retentionTests,
          isolate: true,
          // Run its five concurrent subprocess groups alongside the lighter
          // shared suites. Competing with other subprocesses can cause timeouts.
          sequence: { groupOrder: 1 },
          setupFiles: unitSetupFiles,
        },
      },
      {
        extends: true,
        test: {
          name: "dom",
          include: domTests,
          // Guest preloads run in the page; these tests drive them against a DOM.
          environment: "jsdom",
          setupFiles: [
            "../../packages/shared/src/testing/providerEnv.ts",
            "../../packages/shared/src/testing/gitEnv.ts",
          ],
        },
      },
    ],
  },
});
