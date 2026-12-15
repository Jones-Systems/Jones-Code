import { useNavigation, type StaticScreenProps } from "@react-navigation/native";

import { pageRoute } from "../../features/layout/route-options";
import { LinkedThreadSheet } from "../../features/threads/LinkedThreadSheet";
import { ThreadRouteScreen } from "../../features/threads/ThreadRouteScreen";
import { InspectorContentScope } from "../../features/threads/thread-inspector-preview";
import type { OrchestratorDirectThreadParams } from "./directThreadNavigation";

export const orchestratorDirectThreadOptions = {
  ...pageRoute({ duoMinimize: "onScrollUp" }),
  presentation: "card",
  gestureEnabled: true,
} as const;

export function OrchestratorDirectThreadScreen({
  route,
}: StaticScreenProps<OrchestratorDirectThreadParams>) {
  const navigation = useNavigation();
  return "viaEnvironmentId" in route.params ? (
    <LinkedThreadSheet route={{ params: route.params }} />
  ) : (
    <InspectorContentScope>
      <ThreadRouteScreen
        route={route}
        inspectorPresentation={{ onClose: () => navigation.goBack() }}
      />
    </InspectorContentScope>
  );
}
