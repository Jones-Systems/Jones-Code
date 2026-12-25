import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type RefObject,
} from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  refreshPinnedRows,
  type ReviewState,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { retainedReviewControllerFor, useReviewController } from "./reviewRuntime";

const noSubscription = () => () => {};
const noSnapshot = () => null;
export function useOptionalReviewState(receiver: EnvironmentId) {
  const controller = useReviewController(receiver);
  const state = useSyncExternalStore<ReviewState | null>(
    controller?.subscribe ?? noSubscription,
    controller?.getSnapshot ?? noSnapshot,
  );
  return { controller, state };
}

export function useReview(receiver: EnvironmentId) {
  // Toasts can still render during their close transition after a protocol downgrade.
  const controller = retainedReviewControllerFor(receiver);
  if (!controller) throw new Error("Review client is not installed");
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Mount the selected owner controller read alongside its useSyncExternalStore subscription; all rendered snapshots remain controller-owned.
  useEffect(() => {
    void controller.load();
  }, [controller]);
  return { ...state, controller };
}

/** Calls `expire` once `ms` has passed. Null stops the clock; a later value starts it afresh. */
export function useExpiry(ms: number | null, expire: () => void) {
  const onExpire = useEffectEvent(() => expire());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own one browser timer per mounted notice and clear it when the notice is paused or unmounted.
  useEffect(() => {
    if (ms === null) return;
    const timer = setTimeout(() => onExpire(), ms);
    return () => clearTimeout(timer);
  }, [ms]);
}

/**
 * Keeps a decided row at least as tall as it last was while undecided, so the rows below never move
 * up under the pointer. The height is measured because wrapping depends on width, font and wording.
 */
export function useDecidedRowHeight(rowRef: RefObject<HTMLElement | null>, decided: boolean) {
  const undecidedHeight = useRef("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measure the undecided row and hold that height before the decided layout paints.
  useLayoutEffect(() => {
    const element = rowRef.current;
    if (!element) return;
    if (decided) {
      element.style.minHeight = undecidedHeight.current;
      return;
    }
    element.style.minHeight = "";
    const measure = () => {
      undecidedHeight.current = getComputedStyle(element).height;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [rowRef, decided]);
}

export function useFrozenRows<T>(
  rows: readonly T[],
  key: (item: T) => string,
  options?: { readonly refresh?: boolean },
) {
  const [pointer, setPointer] = useState(false);
  const [focus, setFocus] = useState(false);
  const [pinned, setPinned] = useState<readonly T[]>([]);
  const frozen = pointer || focus;
  // Opt-in live refresh keeps membership and order pinned while updating still-live rows; callers
  // that pin structural positions (like grouped lists) keep exact pinned snapshots by default.
  const shown = frozen ? (options?.refresh ? refreshPinnedRows(pinned, rows, key) : pinned) : rows;
  return {
    rows: shown,
    frozen,
    isGone: (row: T) => !rows.some((current) => key(current) === key(row)),
    // Pin whatever is live once the last pinned row goes, so a waiting request is not hidden.
    evict: (itemKey: string) =>
      setPinned((current) => {
        const others = (items: readonly T[]) => items.filter((item) => key(item) !== itemKey);
        const left = others(current);
        return left.length > 0 ? left : others(rows);
      }),
    handlers: {
      onPointerEnter: () => {
        if (!frozen) setPinned(rows);
        setPointer(true);
      },
      onPointerLeave: () => setPointer(false),
      onFocusCapture: () => {
        if (!frozen) setPinned(rows);
        setFocus(true);
      },
      onBlurCapture: (event: FocusEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false);
      },
    },
  };
}
