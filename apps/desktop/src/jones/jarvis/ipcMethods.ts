import {
  DESKTOP_JARVIS_STATUS_CHANNELS as channels,
  JarvisControlRequestSchema,
  JarvisControlResultSchema,
  JarvisStatusSnapshotSchema,
} from "@t3tools/contracts/jones/jarvisStatus";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../../ipc/DesktopIpc.ts";
import { DesktopJarvisStatusService } from "./DesktopJarvisStatusService.ts";

export const methods = [
  DesktopIpc.makeIpcMethod({
    channel: channels.getStatus,
    payload: Schema.Void,
    result: JarvisStatusSnapshotSchema,
    handler: () => Effect.flatMap(DesktopJarvisStatusService, (service) => service.getStatus),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.control,
    payload: JarvisControlRequestSchema,
    result: JarvisControlResultSchema,
    handler: (request) =>
      Effect.flatMap(DesktopJarvisStatusService, (service) => service.control(request)),
  }),
] as const;
