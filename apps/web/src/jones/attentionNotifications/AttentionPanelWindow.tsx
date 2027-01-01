import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ConfirmDialogHost } from "../../components/ConfirmDialogHost";
import { PortalContainerContext } from "../../components/ui/portal-container";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import {
  createPopoutContainer,
  preparePopoutDocument,
  stylesLoaded,
} from "../../threadPopoutStore";
import { trackTyping } from "../superwhisper/finishQuestionFill";
import { getAttentionPanelBridge } from "./attentionPanelBridge";
import { getAnswerDraftStore } from "./attentionStores";

interface Panel {
  view: Window;
  body: HTMLElement;
  popups: HTMLElement;
}

let nextPanel = 0;

/** Close notifications can race a replacement window. Only the current owner returns leases. */
function openAttentionPanel(show: (panel: Panel | null) => void) {
  const bridge = getAttentionPanelBridge();
  const desktop = window.desktopBridge;
  if (!bridge || !desktop) return;
  const name = `jones-attention:${++nextPanel}`;
  let stopped = false;
  let child: Window | null = null;
  let stopStyles: (() => void) | undefined;
  let stopTyping: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  const dispose = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    unsubscribe?.();
    stopStyles?.();
    stopTyping?.();
    child?.removeEventListener("pagehide", closed);
    if (child && !child.closed) child.close();
  };
  const closed = () => {
    if (stopped) return;
    dispose();
    show(null);
    const store = getAnswerDraftStore();
    for (const key of store.keys()) store.dockBack(key);
  };
  const failed = () => {
    if (stopped) return;
    dispose();
    show(null);
  };
  const timeout = window.setTimeout(failed, 5000);
  const open = async () => {
    unsubscribe = bridge.onClosed((id) => {
      if (id === name) closed();
    });
    await desktop.allowThreadPopout(name);
    if (stopped) return;
    child = window.open("about:blank", name, "popup");
    if (!child || child.closed) return failed();
    child.addEventListener("pagehide", closed);
    const doc = child.document;
    stopStyles = preparePopoutDocument(doc);
    await stylesLoaded(doc);
    if (stopped) return;
    if (
      child.closed ||
      doc !== child.document ||
      [...doc.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].some(
        (link) => !link.sheet,
      )
    )
      return failed();
    stopTyping = trackTyping(doc);
    const panel = {
      view: child,
      body: createPopoutContainer(doc),
      popups: createPopoutContainer(doc),
    };
    await desktop.revealThreadPopout(name);
    if (stopped) return;
    if (child.closed) return closed();
    clearTimeout(timeout);
    show(panel);
  };
  void open().catch(failed);
  return dispose;
}

/** Keep rendering in the page until the child is usable, including on older desktop shells. */
export function AttentionPanelWindow({
  active,
  children,
}: {
  active: boolean;
  children: (layout: "fill" | "floating-top") => ReactNode;
}) {
  const [panel, setPanel] = useState<Panel | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one native window for the lifetime of the popped-out stack
  useEffect(() => {
    if (!active) return;
    const dispose = openAttentionPanel(setPanel);
    return () => {
      dispose?.();
      setPanel(null);
    };
  }, [active]);

  if (!active || !panel) return children("floating-top");
  return createPortal(
    <OwnerWindowContext value={panel.view}>
      <PortalContainerContext value={panel.popups}>
        <ConfirmDialogHost />
        <SharedTooltipProvider>
          <main
            data-slot="attention-panel-window"
            className="flex h-dvh w-dvw min-h-0 flex-col overflow-y-auto bg-background text-foreground"
          >
            {children("fill")}
          </main>
        </SharedTooltipProvider>
      </PortalContainerContext>
    </OwnerWindowContext>,
    panel.body,
  );
}
