import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "../../components/ui/button";
import { useSidebar } from "../../components/ui/sidebar";
import { useFocusModeLayout } from "../focusMode/FocusModeLayoutContext";
import { PopoutThreadPane } from "./PopoutThreadPane";
import { usePopoutSlotStore } from "./popoutSlotStore";
import {
  POPOUT_SLOT_NAMES,
  resolvePopoutSlotPresence,
  type PopoutSlotName,
  type PopoutSlot,
} from "./popoutSlots";
import { resolveWindowedDockWidth, setDockedMainOutletWidth } from "./windowedDockLayout";
import { useMainThreadRef } from "./useMainThreadRef";

function subscribeToViewportWidth(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function readViewportWidth(): number {
  return window.innerWidth;
}

/**
 * Pop-outs outside Focus Mode: one column docked beside the chat, for the slots whose threads the
 * main chat is not showing. It opens only when the window can hold it beside the sidebar and a
 * usable chat column; otherwise the slots wait in storage. With both slots live, a switcher picks
 * which one the column shows. Rendered inside the sidebar provider so it knows the sidebar's width.
 */
export function WindowedPopoutDock({ sidebarWidth }: { readonly sidebarWidth: number }) {
  const gt = useGT();
  const { isFocusModeActive } = useFocusModeLayout();
  const { isMobile, open } = useSidebar();
  const left = usePopoutSlotStore((state) => state.left);
  const right = usePopoutSlotStore((state) => state.right);
  const mainThreadRef = useMainThreadRef();
  const viewportWidth = useSyncExternalStore(subscribeToViewportWidth, readViewportWidth);
  const [chosen, setChosen] = useState<PopoutSlotName>("left");
  const dockRef = useRef<HTMLElement>(null);
  const closeSlot = usePopoutSlotStore((state) => state.closeSlot);

  const slots: Record<PopoutSlotName, PopoutSlot | null> = { left, right };
  const liveSlots = POPOUT_SLOT_NAMES.filter(
    (name) => resolvePopoutSlotPresence(slots[name], mainThreadRef) === "live",
  );
  const sidebarSpace = isMobile || !open ? 0 : sidebarWidth;
  const width =
    isFocusModeActive || liveSlots.length === 0
      ? 0
      : resolveWindowedDockWidth({
          viewportWidth,
          sidebarWidth: sidebarSpace,
        });
  const outletWidth = width > 0 ? viewportWidth - sidebarSpace - width : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the space left for chat before paint so the panel and dock change together
  useLayoutEffect(() => {
    setDockedMainOutletWidth(outletWidth);
    return () => setDockedMainOutletWidth(null);
  }, [outletWidth]);
  // The thread view's titlebar controls are fixed to the window's right edge; with the dock there
  // they move to the dock's left edge, as Focus Mode moves them to the workspace's.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the fixed titlebar controls off the dock for as long as it is open; the property is removed on cleanup
  useLayoutEffect(() => {
    const wrapper = dockRef.current?.closest<HTMLElement>('[data-slot="sidebar-wrapper"]');
    if (!wrapper) return;
    wrapper.style.setProperty(
      "--workspace-controls-right",
      `calc(${width}px + env(safe-area-inset-right, 0px) + 0.75rem)`,
    );
    return () => {
      wrapper.style.removeProperty("--workspace-controls-right");
    };
  }, [width]);

  if (width === 0) return null;
  const active = liveSlots.includes(chosen) ? chosen : liveSlots[0]!;
  const activeSlot = slots[active];
  if (activeSlot === null) return null;

  return (
    <aside
      ref={dockRef}
      aria-label={gt`Pop-out threads`}
      className="relative z-10 flex h-full min-h-0 shrink-0 flex-col border-l border-border bg-background"
      data-jones-popout-dock=""
      style={{ width }}
    >
      {liveSlots.length > 1 ? (
        <div
          role="group"
          aria-label={gt`Pop-out slots`}
          className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-1.5 wco:pr-(--workspace-native-controls-inset)"
          data-jones-popout-switcher=""
        >
          {liveSlots.map((name) => (
            <div key={name} className="flex items-center" data-jones-popout-switch={name}>
              <Button
                variant={name === active ? "secondary" : "ghost"}
                size="xs"
                aria-pressed={name === active}
                onClick={() => setChosen(name)}
              >
                {name === "left" ? gt`Left` : gt`Right`}
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={name === "left" ? gt`Close left pop-out` : gt`Close right pop-out`}
                onClick={() => closeSlot(name)}
              >
                <XIcon />
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      <PopoutThreadPane
        key={scopedThreadKey(activeSlot.ref)}
        slot={active}
        threadRef={activeSlot.ref}
        showClose={liveSlots.length === 1}
      />
    </aside>
  );
}
