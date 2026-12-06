import * as Effect from "effect/Effect";

import * as DesktopIpc from "../../ipc/DesktopIpc.ts";
import { methods } from "./ipcMethods.ts";

export const installSuperwhisperIpcHandlers = Effect.fn("desktop.ipc.installSuperwhisper")(
  function* () {
    const ipc = yield* DesktopIpc.DesktopIpc;
    for (const method of methods) yield* ipc.handle(method);
  },
);
