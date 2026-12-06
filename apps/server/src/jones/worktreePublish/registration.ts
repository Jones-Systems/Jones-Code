import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as WorktreePublishHttp from "./http.ts";
import * as WorktreePublishMcp from "./mcp.ts";
import * as WorktreePublish from "./WorktreePublishService.ts";

export const routeLayer = WorktreePublishHttp.routeLayer.pipe(Layer.provide(WorktreePublish.layer));

export const reconcileLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* WorktreePublish.WorktreePublish;
    yield* service.reconcileInterrupted().pipe(
      Effect.catch((error) =>
        Effect.logWarning("WorktreePublish startup reconciliation skipped", {
          reason: error.reason,
        }),
      ),
    );
  }),
).pipe(Layer.provide(WorktreePublish.layer));

export const mcpToolkit = WorktreePublishMcp.toolkit;
export const mcpHandlersLayer = WorktreePublishMcp.handlersLayer;
export const mcpServicesLayer = WorktreePublishMcp.servicesLayer;
