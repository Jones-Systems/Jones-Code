import { createContext } from "react";

import type { LinkedThreadRouteParams } from "../../features/threads/linkedThreadRoute";
import type { OrchestratorThreadRef } from "./queues";

export const ORCHESTRATOR_DIRECT_THREAD_ROUTE = "OrchestratorDirectThread";

export type OrchestratorDirectThreadParams = OrchestratorThreadRef | LinkedThreadRouteParams;

export const OrchestratorThreadLinkContext = createContext<
  ((params: OrchestratorDirectThreadParams) => void) | null
>(null);
