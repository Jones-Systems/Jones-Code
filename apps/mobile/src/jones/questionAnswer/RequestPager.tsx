import { useGT } from "gt-react-native";
import { createContext, use, useMemo } from "react";
import { Platform, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { scheduleOnRN } from "react-native-worklets";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import type { InputRequestPager } from "./requestSelection";
import { protectBackSwipe, requestSwipeDirection } from "./requestSwipe";

const createPan = Gesture.Pan;
export const QueueThreadPanContext = createContext<ReturnType<typeof createPan> | null>(null);

export function RequestPager(props: InputRequestPager) {
  const gt = useGT();
  const queuePan = use(QueueThreadPanContext);
  const { selectNext, selectPrevious } = props;
  const gesture = useMemo(() => {
    const onSwipe = (x: number, y: number) => {
      const direction = requestSwipeDirection(x, y);
      if (direction === 1) selectNext?.();
      if (direction === -1) selectPrevious?.();
    };
    const pan = createPan()
      .activeOffsetX([-20, 20])
      .failOffsetY([-12, 12])
      .maxPointers(1)
      .onEnd(({ translationX, translationY }, success) => {
        "worklet";
        if (success) scheduleOnRN(onSwipe, translationX, translationY);
      });
    if (Platform.OS === "ios") pan.onTouchesDown(protectBackSwipe);
    if (queuePan) pan.blocksExternalGesture(queuePan);
    return pan;
  }, [queuePan, selectNext, selectPrevious]);

  return (
    <GestureDetector gesture={gesture}>
      <View className="shrink-0 flex-row items-center gap-2 self-end" collapsable={false}>
        <ControlPill
          accessibilityLabel={gt("Previous")}
          icon="chevron.left"
          disabled={!selectPrevious}
          onPress={selectPrevious}
        />
        <Text
          accessibilityLiveRegion="polite"
          className="font-t3-bold text-xs text-foreground-secondary"
        >
          {gt("{position} of {count}", { position: props.index + 1, count: props.count })}
        </Text>
        <ControlPill
          accessibilityLabel={gt("Next")}
          icon="chevron.right"
          disabled={!selectNext}
          onPress={selectNext}
        />
      </View>
    </GestureDetector>
  );
}
