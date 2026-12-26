import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as WorktreePublishHttp from "./http.ts";
import * as WorktreePublishMcp from "./mcp.ts";
import * as WorktreePublish from "./WorktreePublishService.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";

export const routeLayer = WorktreePublishHttp.routeLayer.pipe(Layer.provide(WorktreePublish.layer));

export const reconcileLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* bootWorkerStarted("worktree-publish-reconcile");
    const service = yield* WorktreePublish.WorktreePublish;
    // A push can outlive the server that started it.
    yield* service.reconcileInterrupted().pipe(
      Effect.delay(WorktreePublish.RECOVERY_DELAY),
      Effect.catch((error) =>
        Effect.logWarning("WorktreePublish startup reconciliation skipped", {
          reason: error.reason,
        }),
      ),
      Effect.forkScoped,
    );
  }),
).pipe(Layer.provide(WorktreePublish.layer));

export const mcpToolkit = WorktreePublishMcp.toolkit;
export const mcpHandlersLayer = WorktreePublishMcp.handlersLayer;
export const mcpServicesLayer = WorktreePublishMcp.servicesLayer;
