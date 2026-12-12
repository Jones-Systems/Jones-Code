import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import { DesktopState } from "../../app/DesktopState.ts";
import { ElectronPowerMonitor } from "../../electron/ElectronPowerMonitor.ts";
import { ElectronWindow } from "../../electron/ElectronWindow.ts";
import { SYSTEM_RESUME_CHANNEL } from "./systemResume.ts";

export const forwardSystemResume = Effect.gen(function* () {
  const power = yield* ElectronPowerMonitor;
  const windows = yield* ElectronWindow;
  const state = yield* DesktopState;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  yield* power.onSimpleEvent("resume", () => {
    if (Ref.getUnsafe(state.quitting)) return;
    // Resolve the current renderer each time. A new document will connect on startup.
    const main = runSync(windows.main);
    if (Option.isNone(main) || main.value.isDestroyed()) return;
    const contents = main.value.webContents;
    if (!contents.isDestroyed() && !contents.isLoadingMainFrame()) {
      contents.send(SYSTEM_RESUME_CHANNEL);
    }
  });
});
