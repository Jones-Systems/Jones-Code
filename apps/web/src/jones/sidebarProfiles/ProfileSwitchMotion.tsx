import { useAtomValue } from "@effect/atom-react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useStableCallback } from "../../hooks/useStableCallback";
import { sidebarProfileSwitchAtom, stepSidebarProfile, type SwitchDirection } from "./state";
import { registerSidebarSwipe } from "./swipe";

const FOLLOW_PX = 20;
const SLIDE_PX = 32;
const SLIDE_MS = 240;
const LABEL_MS = 750;
const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";

const reducesMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Content comes from the side the owner is moving toward, as pages do. */
const side = (direction: SwitchDirection) => (direction === "forward" ? 1 : -1);

/**
 * Slides the thread list on a profile switch and briefly names the profile over it. It moves the
 * list's own scroll container, so rows do not render again while the fingers move.
 */
export function ProfileSwitchMotion({
  name,
  color,
  profileId,
  swipeEnabled,
}: {
  readonly name: string;
  readonly color: string | null;
  readonly profileId: string | null;
  readonly swipeEnabled: boolean;
}) {
  const markerRef = useRef<HTMLSpanElement>(null);
  const latest = useAtomValue(sidebarProfileSwitchAtom);
  const [shown, setShown] = useState(latest.sequence);
  const [sidebar, setSidebar] = useState<HTMLElement | null>(null);
  const step = useStableCallback((direction: SwitchDirection) =>
    stepSidebarProfile(direction, profileId),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- finds the sidebar this bar was mounted in and registers it for swipes
  useLayoutEffect(() => {
    const root = markerRef.current?.closest<HTMLElement>('[data-slot="sidebar"]') ?? null;
    setSidebar(root);
    if (!root || !swipeEnabled) return;
    return registerSidebarSwipe(root, {
      step,
      follow: (direction, progress) => {
        const list = listOf(root);
        if (!list) return;
        list.style.translate =
          progress === null || reducesMotion()
            ? ""
            : `${-side(direction) * progress * FOLLOW_PX}px`;
      },
    });
  }, [step, swipeEnabled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the slide once per switch, then retires the label
  useLayoutEffect(() => {
    if (latest.sequence === shown) return;
    if (sidebar && !reducesMotion())
      listOf(sidebar)?.animate(
        [
          { translate: `${side(latest.direction) * SLIDE_PX}px`, opacity: 0.2 },
          { translate: "0px", opacity: 1 },
        ],
        { duration: SLIDE_MS, easing: EASE_OUT },
      );
    const timer = setTimeout(() => setShown(latest.sequence), LABEL_MS);
    return () => clearTimeout(timer);
  }, [latest, shown, sidebar]);

  const container = sidebar?.querySelector<HTMLElement>('[data-slot="sidebar-container"]');
  return (
    <>
      <span ref={markerRef} hidden />
      {container
        ? createPortal(
            <div
              role="status"
              data-sidebar-profile-label
              className="pointer-events-none absolute inset-x-0 top-1/3 z-30 flex justify-center px-4"
            >
              {latest.sequence === shown ? null : (
                <span
                  key={latest.sequence}
                  className="flex max-w-full items-center gap-2 rounded-full border bg-popover px-3.5 py-1.5 text-sm font-medium text-popover-foreground shadow-lg transition-[opacity,scale] duration-150 starting:scale-95 starting:opacity-0 motion-reduce:transition-none"
                >
                  {color ? (
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: color }}
                    />
                  ) : null}
                  <span className="truncate">{name}</span>
                </span>
              )}
            </div>,
            container,
          )
        : null}
    </>
  );
}

const listOf = (sidebar: Element) =>
  sidebar.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
