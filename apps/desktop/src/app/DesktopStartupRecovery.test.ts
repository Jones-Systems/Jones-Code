import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";

import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import { listen, resolveStartupRecoveryOffer } from "./DesktopStartupRecovery.ts";

const updateState = (patch: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  ...createInitialDesktopUpdateState(
    "0.1.3",
    { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
    "latest",
  ),
  enabled: true,
  ...patch,
});

const timedOutDownload = updateState({
  status: "available",
  availableVersion: "0.1.4",
  canRetry: true,
  errorContext: "download",
  jones: {
    source: "jones-actions",
    channel: "jones-main",
    phase: "error",
    capability: { check: true, download: true, install: false },
  },
  message: "Download failed (no data for 2 minutes). Try downloading the update again.",
});

it("does not offer a downgrade after a startup failure", () => {
  expect(
    resolveStartupRecoveryOffer(
      updateState({ status: "downloaded", downloadedVersion: "0.1.2" }),
      "generic",
    ),
  ).toEqual({ _tag: "Releases" });
});

it("includes the idle warning in the startup recovery download offer", () => {
  const state = updateState({
    status: "downloading",
    availableVersion: "0.1.4",
    downloadPercent: 53,
    jones: {
      source: "jones-actions",
      channel: "jones-main",
      phase: "downloading",
      capability: { check: true, download: true, install: false, downloadProgress: 1 },
      downloadProgress: {
        receivedBytes: 142 * 1024 ** 2,
        totalBytes: 269 * 1024 ** 2,
        bytesPerSecond: 0,
        stalled: true,
      },
    },
  });
  expect(resolveStartupRecoveryOffer(state, "generic")).toEqual({
    _tag: "Downloading",
    version: "0.1.4",
    percent: 53,
    transfer: "142 MB of 269 MB · No data for 30+ seconds",
  });
});

it.effect.each([false, true])("shows a refusal after a crash (started: %s)", (started) =>
  Effect.scoped(
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      const mainSeen = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const loaded = yield* Queue.unbounded<string>();
      const main = {
        isDestroyed: () => false,
        isVisible: () => true,
      } as unknown as Electron.BrowserWindow;
      const recovery = {
        isDestroyed: () => false,
        close: () => Deferred.doneUnsafe(closed, Effect.void),
        loadURL: (url: string) => {
          Queue.offerUnsafe(loaded, decodeURIComponent(url));
          return Promise.resolve();
        },
        once: () => {},
        webContents: { setWindowOpenHandler: () => {}, on: () => {} },
      } as unknown as Electron.BrowserWindow;
      const state = yield* DesktopState.DesktopState;
      if (started) yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              logDir: "/task/logs",
            } as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Deferred.succeed(mainSeen, undefined).pipe(Effect.as(Option.some(main))),
              create: () => Effect.succeed(recovery),
              reveal: () => Effect.void,
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({
                latest: updateState({ status: "up-to-date" }),
                changes: Stream.empty,
              }),
              check: () => Deferred.succeed(checked, undefined),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      if (started) yield* Deferred.await(mainSeen);
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server failed before readiness",
        kind: "generic",
        output: "Failure details",
      });
      yield* Deferred.await(checked);
      if (!started) expect(yield* Queue.take(loaded)).toContain("Failure details");
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server refused startup",
        kind: "incompatible-database",
        output: "Conflicting migration",
      });
      const html = yield* Queue.take(loaded);
      expect(html).toContain("Conflicting migration");
      expect(html).not.toContain("tries again");
      yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
      yield* Deferred.await(closed);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("installs the build the update action downloaded, not the one it offered", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const installed = yield* Deferred.make<string>();
      const shown = yield* Deferred.make<void>();
      let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
      const recovery = {
        isDestroyed: () => false,
        loadURL: () => Promise.resolve(),
        once: () => {},
        webContents: {
          setWindowOpenHandler: () => {},
          on: (_event: string, listener: typeof navigate) => {
            navigate = listener;
            Deferred.doneUnsafe(shown, Effect.void);
          },
        },
      } as unknown as Electron.BrowserWindow;
      const offered = updateState({ status: "available", availableVersion: "0.1.4" });
      const state = yield* DesktopState.DesktopState;
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              logDir: "/task/logs",
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Effect.succeedNone,
              create: () => Effect.succeed(recovery),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({ latest: offered, changes: Stream.empty }),
              check: () => Effect.void,
              getState: Effect.succeed(offered),
              // A release published since the offer: the download fetches it instead.
              download: Effect.succeed({
                accepted: true,
                completed: true,
                state: updateState({ status: "downloaded", downloadedVersion: "0.1.5" }),
              }),
              installPrepared: (version: string) => Deferred.succeed(installed, version),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server failed before readiness",
        kind: "incompatible-database",
        output: "Failure details",
      });
      yield* Deferred.await(shown);
      navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/update");
      expect(yield* Deferred.await(installed)).toBe("0.1.5");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

// Jones backend supervision: a later report must replace the reason the window opened with.
it.effect("patches transfer text and copies changed startup failures", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const rendered = yield* Queue.unbounded<{ kind: "document" | "text"; content: string }>();
      const updates = yield* Queue.unbounded<DesktopUpdateState>();
      const copied = yield* Deferred.make<string>();
      let failNextPatch = false;
      let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
      const recovery = {
        isDestroyed: () => false,
        loadURL: (url: string) => {
          Queue.offerUnsafe(rendered, { kind: "document", content: decodeURIComponent(url) });
          return Promise.resolve();
        },
        once: () => {},
        webContents: {
          executeJavaScriptInIsolatedWorld: (_world: number, scripts: Electron.WebSource[]) => {
            Queue.offerUnsafe(rendered, { kind: "text", content: scripts[0]!.code });
            if (failNextPatch) {
              failNextPatch = false;
              return Promise.reject(new Error("Synthetic isolated-world failure"));
            }
            return Promise.resolve();
          },
          setWindowOpenHandler: () => {},
          on: (_event: string, listener: typeof navigate) => {
            navigate = listener;
          },
        },
      } as unknown as Electron.BrowserWindow;
      const downloading = updateState({
        status: "downloading",
        availableVersion: "0.1.4",
        downloadPercent: 31,
        jones: {
          source: "jones-actions",
          channel: "jones-main",
          phase: "downloading",
          capability: { check: true, download: true, install: false, downloadProgress: 1 },
          downloadProgress: {
            receivedBytes: 1024 ** 2,
            totalBytes: 5 * 1024 ** 2,
            bytesPerSecond: 1024 ** 2,
            stalled: false,
          },
        },
      });
      const state = yield* DesktopState.DesktopState;
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              platform: "darwin",
              processArch: "arm64",
              stateDir: "/task/state",
              logDir: "/task/logs",
              path: { join: (...parts: string[]) => parts.join("/") },
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(ElectronShell.ElectronShell, {
              copyText: (text: string) => Deferred.succeed(copied, text),
            } as unknown as ElectronShell.ElectronShell["Service"]),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Effect.succeedNone,
              create: () => Effect.succeed(recovery),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({
                latest: downloading,
                changes: Stream.fromQueue(updates),
              }),
              check: () => Effect.void,
              getState: Effect.succeed(timedOutDownload),
              download: Queue.offer(updates, downloading).pipe(
                Effect.as({
                  accepted: true,
                  completed: false,
                  state: downloading,
                }),
              ),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "The server started but did not become ready in time.",
        kind: "generic",
        output: "first run output",
      });
      const shown = yield* Queue.take(rendered);
      expect(shown).toEqual({
        kind: "document",
        content: expect.stringContaining("did not become ready in time"),
      });
      expect(shown.content).toContain("1.0 MB of 5.0 MB, 1.0 MB/s");
      const descriptionId = shown.content.match(/<p id="([^"]+)">Downloading 0\.1\.4/)?.[1];
      expect(descriptionId).toBeDefined();
      yield* Queue.offer(updates, {
        ...downloading,
        jones: {
          ...downloading.jones!,
          downloadProgress: {
            ...downloading.jones!.downloadProgress!,
            receivedBytes: 2 * 1024 ** 2,
            bytesPerSecond: 0,
            stalled: true,
          },
        },
      });
      const sample = yield* Queue.take(rendered);
      expect(sample).toEqual({
        kind: "text",
        content: expect.stringContaining("2.0 MB of 5.0 MB · No data for 30+ seconds"),
      });
      expect(sample.content).toContain(`document.getElementById("${descriptionId}")`);
      failNextPatch = true;
      const { jones: _jones, ...legacy } = downloading;
      yield* Queue.offer(updates, { ...legacy, downloadPercent: null });
      expect(yield* Queue.take(rendered)).toEqual({
        kind: "text",
        content: expect.stringContaining("Downloading 0.1.4."),
      });
      expect(yield* Queue.take(rendered)).toEqual({
        kind: "document",
        content: expect.stringContaining("Downloading 0.1.4."),
      });
      yield* Queue.offer(updates, timedOutDownload);
      const retry = yield* Queue.take(rendered);
      expect(retry.kind).toBe("document");
      expect(retry.content).toContain("Download failed (no data for 2 minutes).");
      expect(retry.content).toContain("Retry update to 0.1.4");
      navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/update");
      expect(yield* Queue.take(rendered)).toEqual({
        kind: "document",
        content: expect.stringContaining("1.0 MB of 5.0 MB, 1.0 MB/s"),
      });
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "The server did not become ready after 3 restarts.",
        kind: "generic",
        output: "latest run output",
      });
      const refreshed = (yield* Queue.take(rendered)).content;
      expect(refreshed).toContain("did not become ready after 3 restarts");
      expect(refreshed).toContain("latest run output");
      // A repeat of the same reason does not reload the window for its new output alone.
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "The server did not become ready after 3 restarts.",
        kind: "generic",
        output: "repeated run output",
      });
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "The server could not start (code=1).",
        kind: "generic",
        output: "newest run output",
      });
      expect((yield* Queue.take(rendered)).content).toContain("could not start (code=1)");
      navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/copy");
      const text = yield* Deferred.await(copied);
      expect(text).toContain("could not start (code=1)");
      expect(text).toContain("newest run output");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);
