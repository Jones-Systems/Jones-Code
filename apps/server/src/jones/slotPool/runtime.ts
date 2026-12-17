import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ProjectionStoreV2 from "../../orchestration-v2/ProjectionStore.ts";
import * as SlotPoolLivePorts from "./SlotPoolLivePorts.ts";
import * as SlotPoolReconciler from "./SlotPoolReconciler.ts";
import * as SlotPoolService from "./SlotPoolService.ts";
import * as SlotPoolStore from "./SlotPoolStore.ts";

/**
 * Shared memoized layer for the server-side slot pool service. Both MCP
 * handlers (`McpHttpServer`) and the background domain-event reconciler
 * (`server.ts`) provide this exact reference so they share one lock map and
 * admission retry scheduler.
 */
export const layerLive = SlotPoolService.layer.pipe(
  Layer.provide(SlotPoolStore.layer),
  Layer.provide(SlotPoolLivePorts.layerLauncher.pipe(Layer.provide(ProjectionStoreV2.layer))),
  Layer.provide(SlotPoolLivePorts.layerNotifier.pipe(Layer.provide(ProjectionStoreV2.layer))),
);

export const layerWorker = Layer.effectDiscard(
  SlotPoolReconciler.SlotPoolReconciler.pipe(Effect.flatMap((reconciler) => reconciler.start())),
).pipe(Layer.provide(SlotPoolReconciler.layer), Layer.provide(layerLive));
