import {
  DESKTOP_UI_VARIATIONS_CHANNELS as channels,
  UiVariationIdSchema,
  UiVariationsSnapshotSchema,
} from "@t3tools/contracts/jones/uiVariations";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../../ipc/DesktopIpc.ts";
import { DesktopUiVariationsService } from "./DesktopUiVariationsService.ts";

export const methods = [
  DesktopIpc.makeIpcMethod({
    channel: channels.list,
    payload: Schema.Void,
    result: UiVariationsSnapshotSchema,
    handler: () => Effect.flatMap(DesktopUiVariationsService, (service) => service.list),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.select,
    payload: Schema.NullOr(UiVariationIdSchema),
    result: Schema.Void,
    handler: (variationId) =>
      Effect.flatMap(DesktopUiVariationsService, (service) => service.select(variationId)),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.remove,
    payload: UiVariationIdSchema,
    result: Schema.Void,
    handler: (variationId) =>
      Effect.flatMap(DesktopUiVariationsService, (service) => service.remove(variationId)),
  }),
  DesktopIpc.makeIpcMethod({
    channel: channels.openFolder,
    payload: Schema.Void,
    result: Schema.Void,
    handler: () => Effect.flatMap(DesktopUiVariationsService, (service) => service.openFolder),
  }),
] as const;
