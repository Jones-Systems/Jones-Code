import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArrowUpRightIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";

import ChatView from "../../components/ChatView";
import { BackgroundThreadContext } from "../../components/chat/backgroundThread";
import { useOpenThreadFamily } from "../../components/ThreadRouteView";
import { Button } from "../../components/ui/button";
import { ComposerHandleContext } from "../../composerHandleContext";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { environmentUnreachableAtom } from "../../state/presentation";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentShellStatus } from "../../state/shell";
import { useEnvironmentThread } from "../../state/threads";
import {
  buildThreadRouteParams,
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../../threadRoutes";
import { usePopoutSlotStore } from "./popoutSlotStore";
import type { PopoutSlotName } from "./popoutSlots";
import {
  PopoutPaneDropContext,
  usePopoutDropHandler,
  useThreadDropSurface,
} from "./useThreadPaneDrop";

/** Takes the thread to the main view, which is where its panels, terminal and checkout are. */
function useOpenThreadInMain(threadRef: ScopedThreadRef): () => void {
  const navigate = useNavigate();
  return () =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
}

/**
 * A drop on the pane's header or transcript swaps its thread. The composer is not part of either,
 * so a thread dropped on it is added to the draft as everywhere else.
 */
function usePopoutSwapDrop<Element extends HTMLElement>(
  threadRef: ScopedThreadRef,
  region: string,
  onDropThread: (dropped: ScopedThreadRef) => void,
) {
  const gt = useGT();
  return useThreadDropSurface<Element>({
    environmentId: threadRef.environmentId,
    targetKey: `${scopedThreadKey(threadRef)}:${region}`,
    enabled: true,
    kind: "swap",
    label: gt`Drop to swap thread`,
    onDrop: onDropThread,
  });
}

function PopoutPaneHeader(props: {
  readonly slot: PopoutSlotName;
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly onDropThread: (dropped: ScopedThreadRef) => void;
  readonly onOpenInMain?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { attach, props: dropProps } = usePopoutSwapDrop<HTMLElement>(
    props.threadRef,
    "header",
    props.onDropThread,
  );
  return (
    <header
      ref={attach}
      {...dropProps}
      className="flex h-9 shrink-0 items-center gap-1 border-b border-border pr-1 pl-3 transition-colors group-focus-within/popout:bg-muted/50 wco:pr-(--workspace-native-controls-inset)"
      data-jones-popout-header=""
    >
      <span className="shrink-0 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
        {props.slot === "left" ? gt`Left` : gt`Right`}
      </span>
      <h2 className="min-w-0 flex-1 truncate text-xs font-medium">{props.title}</h2>
      {props.onOpenInMain ? (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={gt`Open in main`}
          onClick={props.onOpenInMain}
        >
          <ArrowUpRightIcon />
        </Button>
      ) : null}
      {props.onClose ? (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={gt`Close pop-out`}
          onClick={props.onClose}
        >
          <XIcon />
        </Button>
      ) : null}
    </header>
  );
}

/**
 * The pane around a pop-out's body. The `data-side-chat-pane` attribute is how the shortcut layer
 * knows a key belongs to this chat and not the main one, so the header sits inside it too.
 */
function PopoutPaneFrame(props: {
  readonly slot: PopoutSlotName;
  readonly state: "live" | "parked";
  readonly children: ReactNode;
}) {
  return (
    <div
      data-side-chat-pane=""
      data-jones-popout-slot={props.slot}
      data-jones-popout-state={props.state}
      className="group/popout flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      {props.children}
    </div>
  );
}

/** The pane's stand-in for a chat that is not mounted, which fills the pane so it takes a drop. */
function PopoutPaneNotice(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onDropThread: (dropped: ScopedThreadRef) => void;
  readonly children: ReactNode;
}) {
  const { attach, props: dropProps } = usePopoutSwapDrop<HTMLParagraphElement>(
    props.threadRef,
    "notice",
    props.onDropThread,
  );
  return (
    <p
      ref={attach}
      {...dropProps}
      className="min-h-0 flex-1 p-3 text-xs text-muted-foreground"
      role="status"
    >
      {props.children}
    </p>
  );
}

/**
 * A thread beside the main chat, with its own transcript and composer. It embeds the same chat the
 * workflow run feed does, and like it never becomes a host for the main thread's right panel:
 * the thread may belong to another project or machine, so its diff and shell requests lead to the
 * main view, where that thread's own checkout is, instead of acting here.
 */
export function PopoutThreadPane(props: {
  readonly slot: PopoutSlotName;
  readonly threadRef: ScopedThreadRef;
  /** False where the host already offers a way to close, such as the dock's tabs. */
  readonly showClose?: boolean;
}) {
  const { slot, threadRef, showClose = true } = props;
  const gt = useGT();
  const openInMain = useOpenThreadInMain(threadRef);
  const onDropThread = usePopoutDropHandler(slot);
  const closeSlot = usePopoutSlotStore((state) => state.closeSlot);
  const shell = useQuietThreadShell(threadRef);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(threadRef.environmentId),
  );
  // The shell can leave an older settled thread out, so its own detail says whether it exists.
  const unlistedDetail = useEnvironmentThread(
    shell === null ? threadRef.environmentId : null,
    shell === null ? threadRef.threadId : null,
  );
  useOpenThreadFamily(threadRef, bootstrapComplete && shell === null);
  const environmentUnreachable = useAtomValue(environmentUnreachableAtom(threadRef.environmentId));
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: shell !== null,
    serverThreadDeleted: shell?.deletedAt != null,
    unlistedThreadDetail: unlistedDetail,
    draftThreadExists: false,
    environmentUnreachable,
  });
  const title = shell?.title ?? gt`Thread`;
  const panel: SideChatParentPanel = {
    // Its own thread, never the main one: there is no panel here to host, so nothing is registered.
    hostRef: threadRef,
    openToolDiff: openInMain,
    runShellCommand: openInMain,
  };

  return (
    <PopoutPaneFrame slot={slot} state="live">
      <PopoutPaneHeader
        slot={slot}
        threadRef={threadRef}
        title={title}
        onDropThread={onDropThread}
        onOpenInMain={renderState === "ready" ? openInMain : undefined}
        onClose={showClose ? () => closeSlot(slot) : undefined}
      />
      {renderState === "ready" ? (
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <PopoutPaneDropContext value={onDropThread}>
              <ChatView
                environmentId={threadRef.environmentId}
                threadId={threadRef.threadId}
                routeKind="server"
                embedded={panel}
              />
            </PopoutPaneDropContext>
          </ComposerHandleContext>
        </BackgroundThreadContext>
      ) : (
        <PopoutPaneNotice threadRef={threadRef} onDropThread={onDropThread}>
          {renderState === "loading"
            ? gt`Loading the thread…`
            : renderState === "unreachable"
              ? gt`This thread's machine is not connected right now.`
              : gt`This thread is no longer there.`}
        </PopoutPaneNotice>
      )}
    </PopoutPaneFrame>
  );
}

/**
 * A slot whose thread is the main chat's. The slot keeps the thread but mounts no chat, so the
 * thread has one composer, one draft and one read watermark; it comes back when the main chat
 * moves to another thread.
 */
export function PopoutParkedPane(props: {
  readonly slot: PopoutSlotName;
  readonly threadRef: ScopedThreadRef;
  readonly showClose?: boolean;
}) {
  const { slot, threadRef, showClose = true } = props;
  const gt = useGT();
  const onDropThread = usePopoutDropHandler(slot);
  const closeSlot = usePopoutSlotStore((state) => state.closeSlot);
  const shell = useQuietThreadShell(threadRef);
  return (
    <PopoutPaneFrame slot={slot} state="parked">
      <PopoutPaneHeader
        slot={slot}
        threadRef={threadRef}
        title={shell?.title ?? gt`Thread`}
        onDropThread={onDropThread}
        onClose={showClose ? () => closeSlot(slot) : undefined}
      />
      <PopoutPaneNotice threadRef={threadRef} onDropThread={onDropThread}>
        {gt`This thread is open in the main view. It returns here when you open another thread.`}
      </PopoutPaneNotice>
    </PopoutPaneFrame>
  );
}
