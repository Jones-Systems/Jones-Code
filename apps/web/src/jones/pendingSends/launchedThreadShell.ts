import {
  deriveLatestThreadRun,
  deriveThreadStructureRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";

import { presentThreadShellFromProjection } from "../../components/ChatView.logic";

/** The shell of a thread whose first send was just accepted, before the shell index lists it. */
export function presentLaunchedThreadShell(
  environmentId: EnvironmentId,
  projection: OrchestrationV2ThreadProjection,
) {
  return presentThreadShellFromProjection(environmentId, projection.thread.id, projection, {
    updatedAt: projection.updatedAt,
    lastVisitedAt: projection.thread.lastVisitedAt,
    latestRun: deriveLatestThreadRun(projection),
    runtime: deriveThreadStructureRuntime(projection),
    itemCount: projection.turnItems.length,
    visibleItemCount: projection.visibleTurnItems.length,
  });
}
