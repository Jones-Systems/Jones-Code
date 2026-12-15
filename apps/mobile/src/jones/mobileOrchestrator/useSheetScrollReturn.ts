import { useRef, useState } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";

type ScrollOffset = NativeScrollEvent["contentOffset"];

/** The native modal remounts its scroll view when it returns from a pushed thread. */
export function useSheetScrollReturn() {
  const offset = useRef<ScrollOffset | undefined>(undefined);
  const [contentOffset, setContentOffset] = useState<ScrollOffset | undefined>(undefined);
  return {
    contentOffset,
    onScroll(event: NativeSyntheticEvent<NativeScrollEvent>) {
      offset.current = event.nativeEvent.contentOffset;
    },
    rememberOffset() {
      setContentOffset(offset.current);
    },
  };
}
