import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { PanelLeftIcon, PanelRightIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Toggle } from "../../components/ui/toggle";
import { useSidebar } from "../../components/ui/sidebar";
import { useFocusModeLayout } from "../focusMode/FocusModeLayoutContext";
import { useMainWorkspaceInsets } from "../focusMode/mainWorkspaceInsets";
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
 * Pop-outs outside Focus Mode: one column beside the chat, opened only when the window fits it
 * beside the sidebar and a usable chat column. A switcher in the top bar picks between two live
 * slots. Only threads dock; a Workstream slot waits in storage until Focus Mode shows it.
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

  const slots: Record<PopoutSlotName, PopoutSlot | null> = { left, right };
  const liveSlots = POPOUT_SLOT_NAMES.filter(
    (name) =>
      slots[name]?.kind === "thread" &&
      resolvePopoutSlotPresence(slots[name], mainThreadRef) === "live",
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

  // Toasts and input requests stay over the chat, clear of the dock.
  useMainWorkspaceInsets("windowed-popout-dock", width > 0 ? { left: 0, right: width } : null);

  if (width === 0) return null;
  const active = liveSlots.includes(chosen) ? chosen : liveSlots[0]!;
  const activeSlot = slots[active];
  if (activeSlot?.kind !== "thread") return null;

  return (
    <aside
      ref={dockRef}
      aria-label={gt`Pop-out threads`}
      className="relative z-10 flex h-full min-h-0 shrink-0 flex-col border-l border-border bg-background"
      data-jones-popout-dock=""
      style={{ width }}
    >
      <PopoutThreadPane
        key={scopedThreadKey(activeSlot.ref)}
        slot={active}
        threadRef={activeSlot.ref}
        headerLeading={
          liveSlots.length > 1 ? (
            <div
              role="group"
              aria-label={gt`Pop-out slots`}
              className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
              data-jones-popout-switcher=""
            >
              {liveSlots.map((name) => {
                const label = name === "left" ? gt`Left pop-out` : gt`Right pop-out`;
                const Icon = name === "left" ? PanelLeftIcon : PanelRightIcon;
                return (
                  <SharedTooltipTrigger
                    key={name}
                    render={
                      <Toggle
                        pressed={name === active}
                        onPressedChange={(pressed) => {
                          if (pressed) setChosen(name);
                        }}
                        aria-label={label}
                        variant="ghost"
                        size="sm"
                        data-jones-popout-switch={name}
                      >
                        <Icon className="size-4" />
                      </Toggle>
                    }
                    label={label}
                    side="bottom"
                  />
                );
              })}
            </div>
          ) : undefined
        }
      />
    </aside>
  );
}
