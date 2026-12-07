import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { createContext, use, useRef } from "react";

import {
  threadContextDropTargetProps,
  useThreadContextDrop,
} from "../../components/chat/threadContextDrag";
import { useStableCallback } from "../../hooks/useStableCallback";
import { buildThreadRouteParams } from "../../threadRoutes";
import { usePopoutSlotStore } from "./popoutSlotStore";
import type { PopoutSlotName, PopoutSlots } from "./popoutSlots";
import { resolveThreadPaneDrop, type ThreadPaneDropTarget } from "./threadPaneDrop";
import { useMainThreadRef } from "./useMainThreadRef";
import "./threadPaneDrop.css";

/**
 * What a drop on a pop-out pane does, given by the pane to the chat it embeds. A chat inside it is
 * a swap target; any other embedded chat, such as a right-panel side chat or a workflow run, has no
 * such context and stays a non-target.
 */
export const PopoutPaneDropContext = createContext<((dropped: ScopedThreadRef) => void) | null>(
  null,
);

function readSlots(): PopoutSlots {
  const { left, right } = usePopoutSlotStore.getState();
  return { left, right };
}

function dropOnPane(
  target: ThreadPaneDropTarget,
  mainThreadRef: ScopedThreadRef | null,
  dropped: ScopedThreadRef,
  openInMain: (ref: ScopedThreadRef) => void,
) {
  const slots = readSlots();
  const result = resolveThreadPaneDrop({ slots, mainThreadRef, target, dropped });
  if (result.slots !== slots) {
    usePopoutSlotStore.setState({ left: result.slots.left, right: result.slots.right });
  }
  if (result.openInMain !== null) openInMain(result.openInMain);
}

/** A regular route navigation, so the browser's and the app's back undo it. */
function useOpenThreadInMain(): (ref: ScopedThreadRef) => void {
  const navigate = useNavigate();
  return (ref) =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
}

/**
 * The drop action for a pop-out slot: an empty gutter opens the thread and an occupied pane swaps
 * it in. The main chat's thread comes from the router at drop time, so a pane that never
 * re-renders for it still decides against the thread that is open now.
 */
export function usePopoutDropHandler(slot: PopoutSlotName): (dropped: ScopedThreadRef) => void {
  const openInMain = useOpenThreadInMain();
  const mainThreadRef = useMainThreadRef();
  return useStableCallback((dropped) =>
    dropOnPane({ kind: "slot", slot }, mainThreadRef, dropped, openInMain),
  );
}

export type ThreadDropSurfaceKind = "main" | "swap" | "gutter";

/**
 * Makes one element a place to drop a thread dragged from a sidebar, using the same protocol as
 * the composer: the element is marked, the drag highlights it with `data-thread-context-over`, and
 * the release is delivered to it. A composer nested inside is the nearer mark, so it keeps every
 * drop that lands on it. The first dragged thread is the one the pane acts on.
 */
export function useThreadDropSurface<Element extends HTMLElement>(input: {
  readonly environmentId: EnvironmentId;
  readonly targetKey: string;
  readonly enabled: boolean;
  readonly kind: ThreadDropSurfaceKind;
  readonly label: string;
  readonly onDrop: (dropped: ScopedThreadRef) => void;
}) {
  const targetRef = useRef<Element | null>(null);
  const attach = (element: Element | null) => {
    targetRef.current = element;
  };
  useThreadContextDrop(targetRef, input.environmentId, input.targetKey, (refs, isActive) => {
    const first = refs[0];
    if (!input.enabled || !isActive() || first === undefined) return;
    input.onDrop(scopeThreadRef(first.environmentId, first.threadId));
  });
  const props = input.enabled
    ? {
        ...threadContextDropTargetProps(),
        "data-jones-pane-drop": input.kind,
        "data-jones-drop-label": input.label,
      }
    : {};
  return { attach, props };
}

/**
 * The drop surface for a chat's transcript. The composer is outside it, in an overlay whose margins
 * take no drop, so a release beside the editor never moves the chat. The main chat opens the
 * dropped thread and a pop-out swaps it in; drafts and other embedded chats take none.
 */
export function useThreadPaneDrop(input: {
  readonly threadRef: ScopedThreadRef;
  readonly embedded: boolean;
  readonly background: boolean;
  readonly draft: boolean;
}) {
  const gt = useGT();
  const popoutDrop = use(PopoutPaneDropContext);
  const openInMain = useOpenThreadInMain();
  const role = input.embedded
    ? popoutDrop === null
      ? null
      : "popout"
    : input.background || input.draft
      ? null
      : "main";
  return useThreadDropSurface<HTMLDivElement>({
    environmentId: input.threadRef.environmentId,
    targetKey: scopedThreadKey(input.threadRef),
    enabled: role !== null,
    kind: role === "popout" ? "swap" : "main",
    label: role === "popout" ? gt`Drop to swap thread` : gt`Drop to open thread`,
    onDrop: (dropped) => {
      if (role === "popout") popoutDrop?.(dropped);
      else dropOnPane({ kind: "main" }, input.threadRef, dropped, openInMain);
    },
  });
}
