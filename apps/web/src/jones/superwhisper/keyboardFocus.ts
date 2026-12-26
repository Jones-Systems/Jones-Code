import { isElementOfAnyWindow } from "../../lib/ownerWindow";

const FOCUS_MOVING_KEYS = new Set([
  "Tab",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "End",
  "Home",
]);

const tracked = new WeakSet<Window>();
/** Focus the keyboard did not place, left while a menu, a dialog or another window has it. */
const leftByMouse = new WeakSet<Element>();
let byKeyboard = false;
let keyIsMoving = false;

/**
 * True once Tab or an arrow key itself moved focus to where it is. Focus the app moves on its own
 * keeps the answer it had, so a pick that opens the next question changes nothing. Any press of the
 * mouse, and focus coming back to something the mouse left, ends it.
 */
export function isFocusFromKeyboard(): boolean {
  return byKeyboard;
}

/** Watches one window for as long as it lives, so no focus change between two threads is missed. */
export function trackKeyboardFocus(view: Window): void {
  if (tracked.has(view)) return;
  tracked.add(view);
  const on = <K extends keyof WindowEventMap>(
    type: K,
    listener: (event: WindowEventMap[K]) => void,
  ) => view.addEventListener(type, listener, { capture: true });

  on("keydown", (event) => {
    keyIsMoving =
      FOCUS_MOVING_KEYS.has(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey;
    // The key moves focus before the browser runs another task. Later moves are the app's.
    if (keyIsMoving) view.setTimeout(() => (keyIsMoving = false));
  });
  on("pointerdown", () => {
    keyIsMoving = false;
    byKeyboard = false;
  });
  on("focusout", ({ target }) => {
    if (!isElementOfAnyWindow(target)) return;
    if (byKeyboard) leftByMouse.delete(target);
    else leftByMouse.add(target);
  });
  on("focusin", ({ target }) => {
    if (keyIsMoving) byKeyboard = true;
    else if (isElementOfAnyWindow(target) && leftByMouse.has(target)) byKeyboard = false;
  });
}
