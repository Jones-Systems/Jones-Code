import { createContext } from "react";

export const OrchestratorDraftSwitchContext = createContext<((action: () => void) => void) | null>(
  null,
);
