import { createContext, use, type ReactNode } from "react";
import { View, type ViewProps } from "react-native";
import {
  GestureDetector,
  GestureStateManager,
  useManualGesture,
  usePanGesture,
} from "react-native-gesture-handler";

import { orchestratorTabAfterSwipe, type OrchestratorTab } from "./orchestratorTabSwipe";

const TabPanTagContext = createContext<number | null>(null);
const HORIZONTAL_ACTIVATION = 20;
const OFF_AXIS_FAILURE = 12;
const BACK_SWIPE_INSET = 24;

export function OrchestratorTabSwipeSurface({
  children,
  enabled,
  tab,
  onSelect,
  className,
}: {
  readonly children: ReactNode;
  readonly enabled: boolean;
  readonly tab: OrchestratorTab;
  readonly onSelect: (tab: OrchestratorTab) => void;
  readonly className: string;
}) {
  const gesture = usePanGesture({
    enabled,
    runOnJS: true,
    maxPointers: 1,
    hitSlop: { left: -BACK_SWIPE_INSET, right: -BACK_SWIPE_INSET },
    activeOffsetX:
      tab === "done"
        ? -HORIZONTAL_ACTIVATION
        : tab === "input"
          ? HORIZONTAL_ACTIVATION
          : [-HORIZONTAL_ACTIVATION, HORIZONTAL_ACTIVATION],
    failOffsetX:
      tab === "done" ? OFF_AXIS_FAILURE : tab === "input" ? -OFF_AXIS_FAILURE : undefined,
    failOffsetY: [-OFF_AXIS_FAILURE, OFF_AXIS_FAILURE],
    onDeactivate: (event) => {
      const next = orchestratorTabAfterSwipe(tab, event);
      if (next !== undefined) onSelect(next);
    },
  });

  return (
    <TabPanTagContext value={enabled ? gesture.handlerTag : null}>
      <GestureDetector gesture={gesture}>
        <View className={className} collapsable={false}>
          {children}
        </View>
      </GestureDetector>
    </TabPanTagContext>
  );
}

export function OrchestratorTabSwipeExclusion(props: ViewProps) {
  const tabPanTag = use(TabPanTagContext);
  const guard = useManualGesture({
    enabled: tabPanTag !== null,
    cancelsTouchesInView: false,
    onTouchesDown: ({ handlerTag }) => {
      "worklet";
      // Fail at touch-down, even on a card without a swipe recognizer. The guard
      // never activates, so taps, native editor gestures and child pans still compete normally.
      if (tabPanTag !== null) GestureStateManager.fail(tabPanTag);
      GestureStateManager.fail(handlerTag);
    },
  });

  return (
    <GestureDetector gesture={guard}>
      <View {...props} collapsable={false} />
    </GestureDetector>
  );
}
