import * as Effect from "effect/Effect";

import * as DesktopIpc from "../../ipc/DesktopIpc.ts";
import { methods } from "./ipcMethods.ts";

export const installJarvisStatusIpcHandlers = Effect.fn("desktop.ipc.installJarvisStatus")(
  function* () {
    const ipc = yield* DesktopIpc.DesktopIpc;
    for (const method of methods) yield* ipc.handle(method);
  },
);
