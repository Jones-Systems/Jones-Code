import { expect, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";
import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts/ipc";
import type { JonesUpdateDownloadInput } from "@t3tools/contracts/jones/jonesUpdates";
import * as Effect from "effect/Effect";

import { showBootError } from "../../../../web/src/lib/bootError.ts";
import { createInitialDesktopUpdateState } from "../../updates/updateMachine.ts";
import { DesktopUpdates } from "../../updates/DesktopUpdatesService.ts";
import { make as makeDesktopIpc, type DesktopIpcHandleListener } from "../../ipc/DesktopIpc.ts";
import { downloadUpdate, getUpdateState } from "../../ipc/methods/updates.ts";

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function mountBootShell() {
  const bootShell = document.createElement("div");
  bootShell.id = "boot-shell";
  document.body.append(bootShell);
  return Object.assign(bootShell, { [Symbol.dispose]: () => bootShell.remove() });
}

it.effect.each(["Jones offer", "Jones retry", "legacy retry"] as const)(
  "starts a %s through the download IPC handler",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        using _consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        using bootShell = mountBootShell();
        const legacy = mode === "legacy retry";
        const retry = mode !== "Jones offer";
        const selection = { artifactId: 19, sourceSha: "a".repeat(40) };
        const offered: DesktopUpdateState = {
          ...createInitialDesktopUpdateState(
            "0.1.3",
            {
              hostArch: "arm64",
              appArch: "arm64",
              runningUnderArm64Translation: false,
            },
            "latest",
          ),
          enabled: true,
          status: "available",
          availableVersion: "0.1.4",
          canRetry: retry,
          errorContext: retry ? "download" : null,
          message: retry
            ? "Download failed (no data for 2 minutes). Try downloading the update again."
            : null,
          ...(legacy
            ? {}
            : {
                jones: {
                  source: "jones-actions" as const,
                  channel: "jones-main" as const,
                  phase: retry ? ("error" as const) : ("available" as const),
                  capability: { check: true, download: true, install: false },
                  provenance: {
                    ...selection,
                    repository: "Jones-Systems/Jones-Code",
                    sourceTree: "b".repeat(40),
                    workflow: ".github/workflows/artifact-desktop.yml",
                    runId: 1,
                    runAttempt: 1,
                    artifactDigest: "c".repeat(64),
                    platform: "darwin",
                    architecture: "arm64",
                    version: "0.1.4",
                  },
                },
              }),
        };
        const downloading: DesktopUpdateState = {
          ...offered,
          status: "downloading",
          errorContext: null,
          message: null,
          canRetry: false,
          downloadPercent: null,
          ...(offered.jones === undefined
            ? {}
            : { jones: { ...offered.jones, phase: "downloading" } }),
        };
        const begin = vi.fn(() => ({ accepted: true, completed: false, state: downloading }));
        const downloadSelected = vi.fn((_input: JonesUpdateDownloadInput) => Effect.sync(begin));
        const unused = Effect.die("Unexpected desktop updater call in recovery test");
        const updates = DesktopUpdates.of({
          getState: Effect.succeed(offered),
          isActionActive: unused,
          isInstallActive: unused,
          subscribe: unused,
          emitState: unused,
          disabledReason: unused,
          configure: unused,
          setChannel: () => unused,
          check: () => unused,
          download: Effect.sync(begin),
          install: unused,
          installPrepared: () => unused,
          ...(legacy ? {} : { downloadSelected }),
        });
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
          (message) => Effect.succeed(message.sender.id === event.sender.id),
        );
        const useUpdates = Effect.provideService(DesktopUpdates, updates);
        yield* ipc.handle(getUpdateState).pipe(useUpdates);
        yield* ipc.handle(downloadUpdate).pipe(useUpdates);
        const invoke = vi.fn((input?: JonesUpdateDownloadInput) =>
          Promise.resolve(handlers.get(downloadUpdate.channel)!(event, input)),
        );
        if (!legacy) {
          expect(yield* Effect.promise(() => invoke())).toMatchObject({
            accepted: false,
            completed: false,
          });
          expect(begin).not.toHaveBeenCalled();
          invoke.mockClear();
        }
        vi.stubGlobal("desktopBridge", {
          getClientPlatform: () => "darwin",
          cliCommand: { getState: () => Promise.resolve(null) },
          onUpdateState: () => () => undefined,
          getUpdateState: () =>
            Promise.resolve(handlers.get(getUpdateState.channel)!(event, undefined)),
          downloadUpdate: invoke,
        });
        showBootError(new Error("boom"));
        const button = bootShell.querySelector<HTMLButtonElement>("#boot-error-update")!;
        const note = bootShell.querySelector<HTMLParagraphElement>("#boot-error-update-note")!;
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            expect(button.textContent).toBe(retry ? "Retry download" : "Download update"),
          ),
        );
        if (retry) {
          expect(note.textContent).toContain(
            legacy ? "The update download failed." : "Download failed (no data for 2 minutes).",
          );
          expect(button.getAttribute("aria-describedby")).toBe(note.id);
        }
        button.focus();
        button.click();
        expect(invoke.mock.calls).toEqual(legacy ? [[]] : [[selection]]);
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(button.textContent).toBe("Downloading update")),
        );
        expect(begin).toHaveBeenCalledOnce();
        expect(downloadSelected.mock.calls).toEqual(legacy ? [] : [[selection]]);
        expect(document.activeElement).toBe(button);
        expect(note.hidden).toBe(true);
      }),
    ),
);
