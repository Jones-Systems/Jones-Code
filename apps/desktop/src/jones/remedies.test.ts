import type { DesktopUpdateState } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopStartupRecovery from "../app/DesktopStartupRecovery.ts";
import * as DesktopState from "../app/DesktopState.ts";
import { homeOwnedMessage } from "../backend/DesktopHomeOwner.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import {
  homeOwnedRemedyMessage,
  startupRecoveryHelpDetails,
  startupRecoveryHelpSummary,
  WSL_HOME_OWNED_MESSAGE,
} from "./remedies.ts";

const UPSTREAM_COMMANDS = ["try `t3 update`", "`npx t3@latest` if", "`t3 service install`"];

const updateState = (patch: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  ...createInitialDesktopUpdateState(
    "0.1.3",
    { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
    "latest",
  ),
  enabled: true,
  ...patch,
});

describe("Jones startup recovery help", () => {
  it("never names upstream T3 Code releases or recommends its CLI", () => {
    for (const text of [
      startupRecoveryHelpSummary({}),
      startupRecoveryHelpSummary({ previousVersion: "0.1.2" }),
      startupRecoveryHelpDetails({ appVersion: "0.1.3", previousVersion: "0.1.2" }),
      WSL_HOME_OWNED_MESSAGE,
    ]) {
      assert.notInclude(text, "pingdotgg");
      assert.notInclude(text, "github.com");
      for (const command of UPSTREAM_COMMANDS) assert.notInclude(text, command);
    }
    const details = startupRecoveryHelpDetails({ appVersion: "0.1.3" });
    assert.include(details, "updating.md");
    assert.include(details, "t3 jones host status");
    assert.include(details, "Do not run `t3 update` or `npx t3@latest`");
    assert.notInclude(details, "t3 jones updates plan status");
    const reinstall = startupRecoveryHelpDetails({ appVersion: "0.1.3", previousVersion: "0.1.2" });
    assert.include(reinstall, "t3 jones updates plan status --json");
    assert.include(reinstall, '"If an update fails"');
  });
});

describe("Jones home-owner remedies", () => {
  it("replace the upstream remedies for an unknown owner and a background service", () => {
    const messages = [
      homeOwnedMessage(Option.none()),
      homeOwnedMessage(Option.some({ pid: 41, port: 3790, serviceManaged: true })),
      homeOwnedMessage(
        Option.some({ pid: 41, port: 3790, serviceManaged: true, serverVersion: "0.1.13" }),
      ),
    ];
    for (const message of messages) {
      for (const command of UPSTREAM_COMMANDS) assert.notInclude(message, command);
      assert.include(message, "t3 jones host status");
      assert.include(message, "Do not run `t3 update` or `npx t3@latest`");
    }
    // A `t3code.service` unit may be a Jones host adopted under the legacy name: check first.
    assert.include(messages[0]!, "a Jones host adopted under the legacy name");
    assert.include(messages[0]!, "First run `t3 jones host status --base-dir <T3 home>`");
    assert.include(messages[0]!, "Stop and disable only a confirmed upstream unit");
    assert.include(messages[1]!, "PID 41, port 3790)");
    assert.include(messages[2]!, "PID 41, port 3790, version 0.1.13)");
  });

  it("leaves a foreground or SSH-started server to the upstream wording", () => {
    assert.isUndefined(homeOwnedRemedyMessage({ pid: 41, port: 3790 }));
    assert.include(
      homeOwnedMessage(Option.some({ pid: 41, port: 3790 })),
      "Another T3 Code server (for example `t3 serve`",
    );
  });
});

describe("startup recovery window", () => {
  const run = (input: { readonly lastStarted: string | null }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const loaded: string[] = [];
        const copied: string[] = [];
        const opened: string[] = [];
        const shown = yield* Deferred.make<void>();
        let copySignal = Deferred.makeUnsafe<void>();
        let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
        const recovery = {
          isDestroyed: () => false,
          loadURL: (url: string) => {
            loaded.push(decodeURIComponent(url));
            Deferred.doneUnsafe(shown, Effect.void);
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
        yield* DesktopStartupRecovery.listen.pipe(
          Effect.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({
                readFileString: () =>
                  input.lastStarted === null
                    ? Effect.fail(new Error("missing") as never)
                    : Effect.succeed(input.lastStarted),
                writeFileString: () => Effect.void,
              }),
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
                openExternal: (url: string) => Effect.sync(() => void opened.push(url)),
                copyText: (text: string) =>
                  Effect.sync(() => {
                    copied.push(text);
                    Deferred.doneUnsafe(copySignal, Effect.void);
                  }),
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
                  latest: updateState({ status: "disabled" }),
                  changes: Stream.empty,
                }),
                check: () => Effect.void,
              } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
            ),
          ),
        );
        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "Server failed before readiness",
          managedPolicy: false,
          output: "Failure details",
        });
        yield* Deferred.await(shown);
        for (const action of ["reinstall", "releases"]) {
          copySignal = Deferred.makeUnsafe<void>();
          navigate!({ preventDefault: () => {} }, `https://startup-recovery.invalid/${action}`);
          // The action runs on a forked fiber and ends in a copy.
          yield* Deferred.await(copySignal);
        }
        return { html: loaded[0]!, copied, opened };
      }),
    ).pipe(Effect.provide(DesktopState.layer));

  it.live("offers Jones install help, not upstream releases, after a failed first launch", () =>
    Effect.gen(function* () {
      const { html, copied, opened } = yield* run({ lastStarted: null });
      assert.include(html, "Copy install help");
      assert.include(html, "Jones Code has no public download page.");
      assert.notInclude(html, "Open releases");
      assert.notInclude(html, "pingdotgg");
      assert.deepStrictEqual(opened, []);
      assert.lengthOf(copied, 2);
      for (const text of copied) {
        assert.include(text, "Jones Code 0.1.3 could not start.");
        assert.notInclude(text, "pingdotgg");
      }
    }),
  );

  it.live("does not offer a download of the last started version", () =>
    Effect.gen(function* () {
      const { html, copied, opened } = yield* run({ lastStarted: "0.1.2" });
      assert.notInclude(html, "Download 0.1.2");
      assert.notInclude(html, "pingdotgg");
      assert.include(html, "Version 0.1.2 started correctly on this computer");
      assert.deepStrictEqual(opened, []);
      assert.include(copied[0]!, "Version 0.1.2 started correctly on this computer before.");
    }),
  );
});
