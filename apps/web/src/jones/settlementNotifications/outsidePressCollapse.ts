import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

const TOAST_SELECTOR = '[data-slot="toast-viewport"] > *';
const EMBEDDED_PAGE_SELECTOR = "iframe, webview";
// Drawn by hosts elsewhere in the app, so React does not relate them to the toast that opened them.
const TOOLTIP_SELECTOR = '[data-slot="tooltip-popup"]';
const CONTEXT_MENU_SELECTOR = "[data-context-menu]";

/**
 * While a toast's expanded panel is open and `enabled`, a primary press outside that toast calls
 * `setOpen(false)`. Spread the result on the panel. The press itself is only observed, and the
 * panel closes once it is over, so the toasts stacked behind do not move away under the pointer.
 */
export function useOutsidePressCollapse(enabled: boolean, setOpen: (open: false) => void) {
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const insidePress = useRef<Event | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observes presses in the window showing the open panel, which React events outside the toast cannot reach.
  useEffect(() => {
    const toast = panel?.closest(TOAST_SELECTOR);
    const view = panel?.ownerDocument.defaultView;
    if (!enabled || !toast || !view) return;
    const doc = view.document;
    let active = true;
    let press: PointerEvent | null = null;
    // The press that opened a context menu decides whose menu it is.
    let previousWasInside = true;

    // Timers run after the browser has finished delivering the press and its click.
    const afterEvent = (run: () => void) => {
      window.setTimeout(() => {
        if (active) run();
      });
    };
    // Reads the path now, because a click can remove the pressed element.
    const isInside = (event: PointerEvent) => {
      const { target } = event;
      if (event.composedPath().includes(toast)) return true;
      if (target === null || !("closest" in target)) return false;
      const element = target as Element;
      if (element.closest(TOOLTIP_SELECTOR)) return true;
      return element.closest(CONTEXT_MENU_SELECTOR) !== null && previousWasInside;
    };
    const onPointerDown = (event: PointerEvent) => {
      const inside = isInside(event);
      previousWasInside = inside;
      press = !inside && event.isPrimary && event.button === 0 ? event : null;
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (press === null || event.pointerId !== press.pointerId) return;
      // React has seen the press by now, and reports one in a popup portaled out of the panel.
      const inside = insidePress.current === press;
      press = null;
      previousWasInside = inside;
      if (!inside) afterEvent(() => setOpen(false));
    };
    // An embedded page keeps its own presses; this window only loses focus to its element.
    // Switching to another app also blurs the window, but leaves the focused element alone.
    const onBlur = () =>
      afterEvent(() => {
        const focused = doc.activeElement;
        if (focused?.matches(EMBEDDED_PAGE_SELECTOR) && !toast.contains(focused)) setOpen(false);
      });

    view.addEventListener("pointerdown", onPointerDown, true);
    view.addEventListener("pointerup", onPointerEnd, true);
    view.addEventListener("pointercancel", onPointerEnd, true);
    view.addEventListener("blur", onBlur);
    return () => {
      active = false;
      view.removeEventListener("pointerdown", onPointerDown, true);
      view.removeEventListener("pointerup", onPointerEnd, true);
      view.removeEventListener("pointercancel", onPointerEnd, true);
      view.removeEventListener("blur", onBlur);
    };
  }, [enabled, panel, setOpen]);

  return {
    ref: setPanel,
    // React bubbles events from popups portaled out of the panel through it.
    onPointerDownCapture: (event: ReactPointerEvent) => {
      insidePress.current = event.nativeEvent;
    },
  };
}
