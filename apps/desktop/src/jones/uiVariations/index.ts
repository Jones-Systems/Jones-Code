import { DESKTOP_UI_VARIATIONS_CHANNELS as channels } from "@t3tools/contracts/jones/uiVariations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../../ipc/DesktopIpc.ts";
import { DesktopUiVariationsService } from "./DesktopUiVariationsService.ts";
import { methods } from "./ipcMethods.ts";

export const installUiVariationsIpcHandlers = Effect.fn("desktop.ipc.installUiVariations")(
  function* () {
    const ipc = yield* DesktopIpc.DesktopIpc;
    const windows = yield* ElectronWindow.ElectronWindow;
    const variations = yield* DesktopUiVariationsService;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());

    for (const method of methods) {
      yield* ipc.handle<
        Effect.Error<ReturnType<(typeof methods)[number]["handler"]>>,
        Effect.Services<ReturnType<(typeof methods)[number]["handler"]>>
      >(method);
    }

    yield* variations.onChange(() => {
      runFork(
        windows.main.pipe(
          Effect.map((maybeWindow) => {
            if (Option.isSome(maybeWindow) && !maybeWindow.value.isDestroyed()) {
              maybeWindow.value.webContents.send(channels.changed);
            }
          }),
          Effect.ignore,
        ),
      );
    });
  },
);
