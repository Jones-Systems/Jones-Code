import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";

/**
 * The model options and view picker stay in place under the lifted composer. This opaque layer
 * follows the keyboard so their accent colors cannot show through its translucent material.
 */
export function OrchestratorKeyboardBackdrop() {
  const { height } = useReanimatedKeyboardAnimation();
  const style = useAnimatedStyle(() => ({ height: Math.max(0, -height.value) }));
  return (
    <Animated.View
      testID="orchestrator-keyboard-backdrop"
      className="absolute inset-x-0 bottom-0 bg-screen"
      style={style}
      pointerEvents="none"
      accessible={false}
    />
  );
}
