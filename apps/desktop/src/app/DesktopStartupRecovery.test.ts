import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { vi } from "vite-plus/test";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";

import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import { listen, resolveStartupRecoveryOffer } from "./DesktopStartupRecovery.ts";

type DownloadSelection = Parameters<
  NonNullable<DesktopUpdates.DesktopUpdates["Service"]["downloadSelected"]>
>[0];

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
    provenance: {
      artifactId: 13,
      sourceSha: "b".repeat(40),
      repository: "Jones-Systems/Jones-Code",
      sourceTree: "c".repeat(40),
      workflow: ".github/workflows/artifact-desktop-mac.yml",
      runId: 11,
      runAttempt: 1,
      artifactDigest: "d".repeat(64),
      platform: "darwin",
      architecture: "arm64",
      version: "0.1.4",
    },
  },
  message: "Download failed (no data for 2 minutes). Try downloading the update again.",
});

function updateLink(html: string): string {
  const link = html.match(/href="(https:\/\/startup-recovery\.invalid\/update[^"]*)"/)?.[1];
  if (link === undefined) throw new Error(`No update link in:\n${html}`);
  return link;
}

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
      const shown = yield* Deferred.make<string>();
      let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
      const recovery = {
        isDestroyed: () => false,
        loadURL: async (url: string) => {
          await Promise.resolve();
          Deferred.doneUnsafe(shown, Effect.succeed(decodeURIComponent(url)));
        },
        once: () => {},
        webContents: {
          setWindowOpenHandler: () => {},
          on: (_event: string, listener: typeof navigate) => {
            navigate = listener;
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
              installPrepared: (version: string) =>
                Deferred.succeed(installed, version).pipe(
                  Effect.as({
                    accepted: true,
                    completed: false,
                    failed: false,
                    state: updateState({ status: "downloaded", downloadedVersion: version }),
                  }),
                ),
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
      const html = yield* Deferred.await(shown);
      navigate!({ preventDefault: () => {} }, updateLink(html));
      expect(yield* Deferred.await(installed)).toBe("0.1.5");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("binds native recovery Retry and Restart to what the window showed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const initial = timedOutDownload;
      const jones = initial.jones!;
      const next = {
        ...initial,
        jones: { ...jones, provenance: { ...jones.provenance!, artifactId: 99 } },
      };
      const downloading = updateState({
        status: "downloading",
        availableVersion: next.availableVersion,
        jones: { ...next.jones, phase: "downloading" },
      });
      const staged = updateState({
        status: "downloaded",
        availableVersion: next.availableVersion,
        downloadedVersion: next.availableVersion,
        jones: {
          ...next.jones,
          phase: "staged",
          stagedHandle: "first-stage",
          capability: { ...next.jones.capability, install: true },
        },
      });
      const replacement = {
        ...staged,
        jones: { ...staged.jones!, stagedHandle: "replacement-stage" },
      };
      const events = yield* Queue.unbounded<
        | { kind: "document"; html: string }
        | { kind: "download"; selection: DownloadSelection | undefined }
        | { kind: "restart"; version: string; handle: string | undefined }
      >();
      const live = yield* Ref.make(initial);
      const changes = yield* Queue.unbounded<DesktopUpdateState>();
      const finishDownload = yield* Deferred.make<void>();
      const finishRestart = yield* Deferred.make<void>();
      const restartAccepted = yield* Deferred.make<boolean>();
      const publish = (state: DesktopUpdateState) =>
        Ref.set(live, state).pipe(Effect.andThen(Queue.offer(changes, state)));
      let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
      const click = (url: string) => navigate!({ preventDefault: () => {} }, url);
      const read = Effect.gen(function* () {
        const event = yield* Queue.take(events);
        expect(event.kind, JSON.stringify(event)).toBe("document");
        return event.kind === "document" ? event.html : "";
      });
      const recovery = {
        isDestroyed: () => false,
        loadURL: (url: string) => {
          Queue.offerUnsafe(events, { kind: "document", html: decodeURIComponent(url) });
          return Promise.resolve();
        },
        once: () => {},
        webContents: {
          setWindowOpenHandler: () => {},
          on: (_event: string, listener: typeof navigate) => {
            navigate = listener;
          },
        },
      } as unknown as Electron.BrowserWindow;
      const state = yield* DesktopState.DesktopState;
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
              main: Effect.succeedNone,
              create: () => Effect.succeed(recovery),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({ latest: initial, changes: Stream.fromQueue(changes) }),
              check: () => Effect.void,
              getState: Ref.get(live),
              download: Effect.gen(function* () {
                yield* Queue.offer(events, { kind: "download", selection: undefined });
                return { accepted: false, completed: false, state: yield* Ref.get(live) };
              }),
              downloadSelected: (selection: DownloadSelection) =>
                Effect.gen(function* () {
                  yield* Queue.offer(events, { kind: "download", selection });
                  yield* publish(downloading);
                  yield* Deferred.await(finishDownload);
                  yield* publish(staged);
                  return { accepted: true, completed: true, state: staged };
                }),
              installPrepared: (version: string, handle?: string) =>
                Effect.gen(function* () {
                  yield* Queue.offer(events, { kind: "restart", version, handle });
                  yield* Deferred.await(finishRestart);
                  const accepted = handle === (yield* Ref.get(live)).jones?.stagedHandle;
                  const installing = updateState({
                    ...replacement,
                    jones: { ...replacement.jones, phase: "installing" },
                  });
                  if (accepted) yield* publish(installing);
                  yield* Deferred.succeed(restartAccepted, accepted);
                  return { accepted, completed: false, failed: false, state: yield* Ref.get(live) };
                }),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        kind: "generic",
        reason: "The server failed before readiness",
        output: "Synthetic startup failure",
      });

      const firstOffer = updateLink(yield* read);
      yield* Ref.set(live, next); // Authority changed before its notification reached the window.
      click(firstOffer);
      const latestOffer = yield* read;
      expect(latestOffer).toContain("The update changed. Review the current build and try again.");
      const retry = updateLink(latestOffer);
      expect(retry).not.toBe(firstOffer);
      click(retry);
      click(retry);
      expect(yield* Queue.take(events)).toEqual({
        kind: "download",
        selection: { artifactId: 99, sourceSha: next.jones.provenance.sourceSha },
      });
      expect(yield* read).toContain("Downloading 0.1.4.");
      yield* Deferred.succeed(finishDownload, undefined);
      const firstStage = yield* read;
      expect(firstStage).toContain("Restart to update");

      yield* Ref.set(live, replacement);
      click(updateLink(firstStage));
      const latestStage = yield* read;
      expect(latestStage).toContain("The update changed. Review the current build and try again.");
      const restart = updateLink(latestStage);
      expect(restart).not.toBe(updateLink(firstStage));
      click(restart);
      click(restart);
      expect(yield* Queue.take(events)).toEqual({
        kind: "restart",
        version: "0.1.4",
        handle: "replacement-stage",
      });
      yield* Deferred.succeed(finishRestart, undefined);
      expect(yield* Deferred.await(restartAccepted)).toBe(true);
      expect(yield* read).toContain("Restarting to update");
      expect(yield* Queue.size(events)).toBe(0);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

const pressStage = updateState({
  status: "downloaded",
  downloadedVersion: "0.1.4",
  jones: {
    ...timedOutDownload.jones!,
    phase: "staged",
    stagedHandle: "first-stage",
    capability: { check: true, download: true, install: true },
  },
});
const replacementStage = updateState({
  ...pressStage,
  downloadedVersion: "0.1.5",
  jones: { ...pressStage.jones!, stagedHandle: "replacement-stage" },
});
const missingStage = updateState({
  ...pressStage,
  message: "The staged app is missing.",
  jones: {
    ...pressStage.jones!,
    phase: "blocked",
    capability: { check: true, download: true, install: false },
  },
});

it.effect.each(
  (
    [
      { change: "build", initial: pressStage, next: replacementStage, keyboard: false },
      { change: "action", initial: timedOutDownload, next: pressStage, keyboard: true },
      { change: "stage availability", initial: pressStage, next: missingStage, keyboard: false },
    ] as const
  ).flatMap((change) =>
    (["before", "during", "after"] as const).map((when) => ({ ...change, when })),
  ),
)("uses the displayed update when $change changes $when a native press", (test) =>
  Effect.scoped(
    Effect.gen(function* () {
      const documents = yield* Queue.unbounded<string>();
      const changes = yield* Queue.unbounded<DesktopUpdateState>();
      const live = yield* Ref.make(test.initial);
      const request = vi.fn((..._args: unknown[]) =>
        Effect.succeed({ accepted: true, completed: false, failed: false }),
      );
      const copyText = vi.fn(() => Effect.void);
      type Listener = (event: { preventDefault(): void }, data: unknown) => void;
      const handlers = new Map<string, Listener>();
      let lastHtml = "";
      const send = (event: string, data: unknown) =>
        handlers.get(event)?.({ preventDefault() {} }, data);
      const recovery = {
        isDestroyed: () => false,
        loadURL: async (url: string) => {
          lastHtml = decodeURIComponent(url);
          Queue.offerUnsafe(documents, lastHtml);
        },
        once: () => {},
        webContents: {
          setWindowOpenHandler: () => {},
          on: (event: string, listener: Listener) => handlers.set(event, listener),
        },
      } as unknown as Electron.BrowserWindow;
      const app = yield* DesktopState.DesktopState;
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
            Layer.succeed(ElectronShell.ElectronShell, {
              copyText,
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
                latest: test.initial,
                changes: Stream.fromQueue(changes),
              }),
              check: () => Effect.void,
              getState: Ref.get(live),
              downloadSelected: (selection: DownloadSelection) => request("download", selection),
              installPrepared: (version: string, handle?: string) =>
                request("install", version, handle),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      yield* SubscriptionRef.set(app.primaryBackendStartup, {
        _tag: "Failing",
        kind: "generic",
        reason: "The server failed before readiness",
        output: "Synthetic startup failure",
      });
      const read = Queue.take(documents).pipe(
        Effect.tap(() => Effect.promise(() => Promise.resolve())),
      );
      const push = Effect.gen(function* () {
        const previous = lastHtml;
        yield* Ref.set(live, test.next);
        yield* Queue.offer(changes, test.next);
        yield* Effect.promise(() => vi.waitFor(() => expect(lastHtml).not.toBe(previous)));
        return lastHtml;
      });
      let html = yield* read;
      if (test.when === "before") html = yield* push;
      if (!(test.when === "before" && test.next === missingStage)) {
        const firstLink = updateLink(html);
        const press = (down: boolean) =>
          test.keyboard
            ? send("before-input-event", { type: down ? "keyDown" : "keyUp", key: "Enter" })
            : send("before-mouse-event", { type: down ? "mouseDown" : "mouseUp", button: "left" });
        press(true);
        if (test.when === "during") html = yield* push;
        press(false);
        send("will-navigate", test.next === missingStage ? firstLink : updateLink(html));
      }

      const shown = test.when === "before" ? test.next : test.initial;
      if (test.when === "during" || shown === missingStage) {
        yield* Effect.yieldNow;
        expect(request).not.toHaveBeenCalled();
      } else {
        yield* Effect.promise(() => vi.waitFor(() => expect(request).toHaveBeenCalledOnce()));
        expect(request.mock.calls).toEqual(
          shown === timedOutDownload
            ? [["download", { artifactId: 13, sourceSha: "b".repeat(40) }]]
            : [["install", shown.downloadedVersion, shown.jones!.stagedHandle]],
        );
      }
      if (test.when === "after") html = yield* push;
      expect(html).toContain("Version " + test.next.downloadedVersion);
      if (test.next === missingStage) {
        expect(html).toContain("The staged app is missing.");
        expect(html).not.toContain("Restart to update");
        expect(html).toContain("Copy install help");
        send("will-navigate", "https://startup-recovery.invalid/releases");
        yield* Effect.promise(() => vi.waitFor(() => expect(copyText).toHaveBeenCalledOnce()));
      }
      const changed = "The update changed. Review the current build and try again.";
      if (test.when === "during") expect(html).toContain(changed);
      else expect(html).not.toContain(changed);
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
      let patchFailure: "rejected" | "missing" | undefined;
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
            if (patchFailure !== undefined) {
              const failure = patchFailure;
              patchFailure = undefined;
              return failure === "rejected"
                ? Promise.reject(new Error("Synthetic isolated-world failure"))
                : Promise.resolve(false);
            }
            return Promise.resolve(true);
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
              downloadSelected: () =>
                Queue.offer(updates, downloading).pipe(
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
      const { jones: _jones, ...legacy } = downloading;
      for (const [failure, downloadPercent, text] of [
        ["rejected", null, "Downloading 0.1.4."],
        ["missing", 32, "Downloading 0.1.4 (30%)."],
      ] as const) {
        patchFailure = failure;
        yield* Queue.offer(updates, { ...legacy, downloadPercent });
        expect(yield* Queue.take(rendered)).toEqual({
          kind: "text",
          content: expect.stringContaining(text),
        });
        expect(yield* Queue.take(rendered)).toEqual({
          kind: "document",
          content: expect.stringContaining(text),
        });
      }
      yield* Queue.offer(updates, timedOutDownload);
      const retry = yield* Queue.take(rendered);
      expect(retry.kind).toBe("document");
      expect(retry.content).toContain("Download failed (no data for 2 minutes).");
      expect(retry.content).toContain("Retry download of 0.1.4");
      navigate!({ preventDefault: () => {} }, updateLink(retry.content));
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
