import { useEffect } from "react";

/** Base UI's default `Toast.Provider` limit, applied here to the toasts the surface renders. */
export const RENDERED_TOAST_LIMIT = 3;

interface StackedToast {
  readonly id: string;
  readonly limited?: boolean | undefined;
  readonly transitionStatus?: "starting" | "ending" | undefined;
}

let limitedRenderedToastIds: ReadonlySet<string> = new Set();

/**
 * Base UI's limit counts every stored toast, including ones scoped to threads not on screen, which
 * can stay stored until their thread is shown and would hide older notices behind toasts nobody
 * sees. Recompute the flag over the rendered toasts, newest first, keeping unchanged objects.
 */
export function limitRenderedToasts<T extends StackedToast>(
  toasts: readonly T[],
  limit: number = RENDERED_TOAST_LIMIT,
): T[] {
  let activeIndex = 0;
  return toasts.map((toast) => {
    if (toast.transitionStatus === "ending") return toast;
    const limited = activeIndex >= limit;
    activeIndex += 1;
    return (toast.limited ?? false) === limited ? toast : { ...toast, limited };
  });
}

/** Limits the rendered toasts and records which of them the committed stack hides. */
export function useRenderedToastLimit<T extends StackedToast>(
  toasts: readonly T[],
  limit: number = RENDERED_TOAST_LIMIT,
): T[] {
  const rendered = limitRenderedToasts(toasts, limit);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish the committed stack so a notice updated in place can tell that the limit hides it.
  useEffect(() => {
    limitedRenderedToastIds = new Set(
      rendered.flatMap((toast) =>
        toast.limited === true && toast.transitionStatus !== "ending" ? [toast.id] : [],
      ),
    );
    return () => {
      limitedRenderedToastIds = new Set();
    };
  }, [rendered]);
  return rendered;
}

/**
 * Whether the last committed toast stack hides this toast behind the limit. An update keeps a
 * toast at its original stack position, so a hidden notice stays hidden until it is added again.
 */
export function isRenderedToastLimited(toastId: string): boolean {
  return limitedRenderedToastIds.has(toastId);
}
