import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Ref from "effect/Ref";
import { vi } from "vite-plus/test";

import * as DesktopState from "../../app/DesktopState.ts";
import * as Power from "../../electron/ElectronPowerMonitor.ts";
import * as Windows from "../../electron/ElectronWindow.ts";
import { forwardSystemResume } from "./forwardSystemResume.ts";
import { createSystemResumeSubscription, SYSTEM_RESUME_CHANNEL } from "./systemResume.ts";

it.effect(
  "delivers a payload-free wake only to the current live renderer and releases listeners",
  () =>
    Effect.gen(function* () {
      const state = yield* DesktopState.DesktopState;
      const power = new EventTarget();
      const on = vi.fn<Electron.IpcRenderer["on"]>();
      const removeListener = vi.fn<Electron.IpcRenderer["removeListener"]>();
      const subscribe = createSystemResumeSubscription({ on, removeListener });
      const first = vi.fn();
      const second = vi.fn();
      const stop = subscribe(first);
      const stopSecond = subscribe(second);
      expect(on).toHaveBeenCalledTimes(1);
      const [channel, notify] = on.mock.calls[0]!;
      expect(channel).toBe(SYSTEM_RESUME_CHANNEL);
      const send = vi.fn((name: string) => {
        if (name === channel) notify({} as Electron.IpcRendererEvent);
      });
      let loading = true;
      const windows = yield* Windows.make.pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      const wake = () => power.dispatchEvent(new Event("resume"));

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* forwardSystemResume.pipe(
            Effect.provideService(Windows.ElectronWindow, windows),
            Effect.provideService(Power.ElectronPowerMonitor, {
              ...Power.make,
              onSimpleEvent: (event, handler) =>
                Effect.acquireRelease(
                  Effect.sync(() => power.addEventListener(event, handler)),
                  () => Effect.sync(() => power.removeEventListener(event, handler)),
                ),
            }),
          );
          wake();
          yield* windows.setMain({
            isDestroyed: () => false,
            webContents: {
              send,
              isDestroyed: () => false,
              isLoadingMainFrame: () => loading,
            },
          } as unknown as Electron.BrowserWindow);
          wake();
          expect(send).not.toHaveBeenCalled();
          loading = false;
          wake();
          expect(first.mock.calls).toEqual([[]]);
          stop();
          wake();
          expect(first).toHaveBeenCalledTimes(1);
          expect(second.mock.calls).toEqual([[], []]);
          yield* Ref.set(state.quitting, true);
          wake();
          yield* Ref.set(state.quitting, false);
        }),
      );
      wake();
      expect(send).toHaveBeenCalledTimes(2);
      stopSecond();
      expect(removeListener).toHaveBeenCalledExactlyOnceWith(channel, notify);
    }).pipe(Effect.provide(DesktopState.layer)),
);
