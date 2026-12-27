import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { PanelRightCloseIcon, PanelRightOpenIcon } from "lucide-react";
import { useEffect, useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { RightPanelSheet } from "../../components/RightPanelSheet";
import { Button } from "../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { openPanelInPlace, useRightPanelStore } from "../../rightPanelStore";

interface PanelState {
  owner: string | null;
  host: ScopedThreadRef | null;
  outlet: HTMLDivElement | null;
}

const usePanel = create<PanelState>(() => ({ owner: null, host: null, outlet: null }));

function setOutlet(outlet: HTMLDivElement | null) {
  usePanel.setState({ outlet });
}

/** Mounted only for the visible tab. A hidden sheet or closing tab must release the card. */
export function AttentionSidePanel() {
  return (
    <div
      ref={setOutlet}
      data-slot="attention-side-panel"
      className="h-full min-h-0 overflow-y-auto p-2"
    />
  );
}

function closePanel(owner: string) {
  const panel = usePanel.getState();
  if (panel.owner !== owner) return;
  usePanel.setState({ owner: null, host: null });
  if (panel.host) useRightPanelStore.getState().closeSurface(panel.host, "attention");
}

/**
 * Move the existing form and its callbacks only while there is somewhere to render it.
 * The window-local owner expires with the originating card, request revision or route.
 * In particular, a draft broadcast by an older window never determines visibility.
 */
export function useAttentionPanel(key: string | null) {
  const id = useId();
  const host = useThreadRouteRef();
  const owner = JSON.stringify([id, key, host && scopedThreadKey(host)]);
  const ownsPanel = usePanel((state) => state.owner === owner);
  const outlet = usePanel((state) => (state.owner === owner ? state.outlet : null));
  const inPanel = ownsPanel && (!host || outlet !== null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remove a transient tab when its source is removed or navigates away
  useEffect(() => () => closePanel(owner), [owner]);

  const close = () => closePanel(owner);
  const toggle = () => {
    if (inPanel) return close();
    usePanel.setState({ owner, host });
    if (host) openPanelInPlace(() => useRightPanelStore.getState().open(host, "attention"));
  };
  const present = (card: ReactNode) => {
    if (!inPanel) return card;
    if (outlet) return createPortal(card, outlet);
    // Pages without a thread have no tab strip. Use the same sheet as narrow chat layouts.
    return (
      <RightPanelSheet open animationDurationMs={150} onClose={close}>
        <div data-slot="attention-side-panel" className="h-full min-h-0 overflow-y-auto p-2">
          {card}
        </div>
      </RightPanelSheet>
    );
  };
  return { inPanel, toggle, present };
}

export function AttentionPanelButton({
  inPanel,
  toggle,
}: Pick<ReturnType<typeof useAttentionPanel>, "inPanel" | "toggle">) {
  const gt = useGT();
  const label = inPanel ? gt`Close side panel` : gt`Open in side panel`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            data-slot="attention-panel-toggle"
            aria-label={label}
            onClick={toggle}
          />
        }
      >
        {inPanel ? <PanelRightCloseIcon /> : <PanelRightOpenIcon />}
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}
