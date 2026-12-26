import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { layerNoTaskFolders } from "../orchestration/ProviderTurnStart.testkit.ts";

/**
 * TaskFolders for projects the fixture's own store does not hold. Launches now plan task
 * folders first, and the real plan fails when it cannot find the project.
 */
export const layerNoTaskFolderPlans = Layer.effect(
  TaskFolders.TaskFolders,
  Effect.map(TaskFolders.TaskFolders, (real) =>
    TaskFolders.TaskFolders.of({ ...real, plan: () => Effect.succeed(null) }),
  ),
).pipe(Layer.provide(layerNoTaskFolders));
