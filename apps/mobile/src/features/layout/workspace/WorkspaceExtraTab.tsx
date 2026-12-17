import type { ReactNode } from "react";
import { type NavigationTab } from "./navigation-tab-order";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { UsageRouteScreen } from "../../usage/UsageRouteScreen";
import { WorkflowsScreen } from "../../workflows/WorkflowsScreen";
import { MobileOrchestratorScreen } from "../../../jones/mobileOrchestrator/MobileOrchestratorScreen";

export function WorkspaceExtraTab(props: {
  readonly tab: Extract<NavigationTab, "usage" | "workflows" | "orchestrator">;
  readonly headerTrailing?: ReactNode;
}) {
  return (
    <>
      <NativeStackScreenOptions options={{ headerSearchBarOptions: undefined }} />
      {props.tab === "orchestrator" ? (
        <MobileOrchestratorScreen />
      ) : props.tab === "workflows" ? (
        <WorkflowsScreen />
      ) : (
        <UsageRouteScreen workspace headerTrailing={props.headerTrailing} />
      )}
    </>
  );
}
