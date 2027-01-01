import { useEffect, useState, type RefObject } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";

interface AnchorGeometry {
  readonly left: number;
  readonly viewportWidth: number;
  readonly rem: number;
}

export function useWorkstreamPickerAnchor(trigger: RefObject<HTMLElement | null>, open: boolean) {
  const [anchor, setAnchor] = useState<AnchorGeometry | null>(null);

  const measure = useStableCallback(() => {
    const element = trigger.current;
    const root = element?.ownerDocument.documentElement;
    const owner = element?.ownerDocument.defaultView;
    if (!element || !root || !owner) return;

    const left = element.getBoundingClientRect().left;
    const viewportWidth = root.clientWidth;
    const rem = Number.parseFloat(owner.getComputedStyle(root).fontSize);
    setAnchor((previous) =>
      previous?.left === left && previous.viewportWidth === viewportWidth && previous.rem === rem
        ? previous
        : { left, viewportWidth, rem },
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps the popup aligned to its trigger as the owner window or composer layout changes.
  useEffect(() => {
    const element = trigger.current;
    const owner = element?.ownerDocument.defaultView;
    if (!open || !element || !owner) return;

    const stop = observeResize(element, measure);
    owner.addEventListener("resize", measure);
    owner.addEventListener("scroll", measure, true);
    return () => {
      stop();
      owner.removeEventListener("resize", measure);
      owner.removeEventListener("scroll", measure, true);
    };
  }, [open, measure, trigger]);

  return { anchor, measure };
}

const popupBorder = 1;

export function workstreamPickerLayout(anchor: AnchorGeometry, hasProfiles: boolean) {
  const { left, rem, viewportWidth } = anchor;
  const gutter = rem / 2;
  const minWorkstreamWidth = Math.min(10 * rem, viewportWidth - gutter * 2 - popupBorder * 2);
  // Size from the Workstream edge, so adding profiles cannot push or flip the options sideways.
  const optionsLeft = Math.max(
    gutter + popupBorder,
    Math.min(left, viewportWidth - gutter - popupBorder - minWorkstreamWidth),
  );
  const roomOnLeft = optionsLeft - gutter - popupBorder;
  const columnWidth = 11 * rem;
  const railWidth = 2.5 * rem;
  const profileWidth = !hasProfiles
    ? 0
    : roomOnLeft >= columnWidth
      ? columnWidth
      : roomOnLeft >= railWidth
        ? railWidth
        : 0;
  const profileLayout =
    profileWidth === columnWidth ? "column" : profileWidth === railWidth ? "rail" : "strip";
  const optionsWidth = Math.min(18 * rem, viewportWidth - gutter - optionsLeft - popupBorder);

  return {
    profileLayout,
    profileWidth,
    popupWidth: profileWidth + optionsWidth + 2 * popupBorder,
    alignOffset: optionsLeft - left - profileWidth - popupBorder,
  } as const;
}
