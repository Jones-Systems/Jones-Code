import { useCallback, useLayoutEffect } from "react";
import { Platform } from "react-native";
import { type SharedValue, useSharedValue } from "react-native-reanimated";

import { shouldCommitLeadingSwipe } from "./release";

// Reserve the leading edge for iOS navigation before the native row pan activates.
const IOS_BACK_EDGE = { left: -24 } as const;

export function useLeadingUnreadGesture(
  enabled: boolean,
  threadKey: string,
  resetKey: string | undefined,
  rowWidth: SharedValue<number>,
) {
  const binding = enabled ? JSON.stringify([threadKey, resetKey]) : null;
  const activeBinding = useSharedValue<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the native pan's activation when its recycled row is unbound
  useLayoutEffect(() => {
    if (binding !== null) return () => activeBinding.set(null);
  }, [activeBinding, binding]);

  const activate = useCallback(() => {
    "worklet";
    activeBinding.set(binding);
  }, [activeBinding, binding]);
  const shouldCommit = useCallback(
    (
      canceled: boolean,
      translation: number,
      event: { translationX: number; translationY: number },
    ) => {
      "worklet";
      const matches = activeBinding.value === binding;
      activeBinding.set(null);
      return (
        binding !== null &&
        matches &&
        translation > 0 &&
        shouldCommitLeadingSwipe(canceled, event.translationX, event.translationY, rowWidth.value)
      );
    },
    [activeBinding, binding, rowWidth],
  );
  return {
    activate: enabled ? activate : undefined,
    hitSlop: enabled && Platform.OS === "ios" ? IOS_BACK_EDGE : undefined,
    shouldCommit,
  };
}
