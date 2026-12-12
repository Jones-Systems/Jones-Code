import type { LegacyGestureStateManager, GestureTouchEvent } from "react-native-gesture-handler";

const IOS_BACK_SWIPE_EDGE = 24;

export function protectBackSwipe(
  event: GestureTouchEvent,
  manager: LegacyGestureStateManager,
): void {
  "worklet";
  if (event.changedTouches.some((touch) => touch.absoluteX < IOS_BACK_SWIPE_EDGE)) manager.fail();
}

export function requestSwipeDirection(translationX: number, translationY: number): -1 | 1 | null {
  if (Math.abs(translationX) < 40 || Math.abs(translationX) < Math.abs(translationY) * 1.6) {
    return null;
  }
  return translationX > 0 ? 1 : -1;
}
