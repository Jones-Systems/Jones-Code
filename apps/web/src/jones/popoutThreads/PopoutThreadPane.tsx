import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  AppWindowMacIcon,
  ArrowLeftRightIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  MessageSquareDashedIcon,
  MessageSquareOffIcon,
  UnplugIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import {
  useEffect,
  useId,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import ChatView from "../../components/ChatView";
import { BackgroundThreadContext } from "../../components/chat/backgroundThread";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { useOpenThreadFamily } from "../../components/ThreadRouteView";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { MiddleTruncate } from "../../components/ui/middle-truncate";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../../components/WorkspaceBreadcrumb";
import { ComposerHandleContext } from "../../composerHandleContext";
import { isElectron } from "../../env";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { environmentUnreachableAtom } from "../../state/presentation";
import { useProject, useQuietThreadShell, useThreadStatus } from "../../state/entities";
import { useEnvironmentShellStatus } from "../../state/shell";
import { useEnvironmentThread } from "../../state/threads";
import { PausedChecksContext, ThreadUpdatesHeldContext } from "../../state/threadUpdateHold";
import { textDirection } from "../../textDirection";
import {
  buildThreadRouteParams,
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../../threadRoutes";
import { closeThreadPopout, revealThreadPopout } from "../../threadPopoutStore";
import { useHeldPaneChecks } from "./heldPaneChecks";
import { usePopoutSlotStore } from "./popoutSlotStore";
import type { PopoutSlotName } from "./popoutSlots";
import { setPopoutThreadDetailsOpen, usePopoutThreadDetailsOpen } from "./popoutThreadDetails";
import {
  PopoutPaneDropContext,
  usePopoutPaneDrop,
  useThreadDropSurface,
  type PopoutPaneDrop,
} from "./useThreadPaneDrop";
import "./popoutPane.css";

/** Takes the thread to the main view, parking its pop-out. */
function useOpenThreadInMain(threadRef: ScopedThreadRef | null): () => void {
  const navigate = useNavigate();
  return () => {
    if (threadRef === null) return;
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };
}

/**
 * What identifies a pane's drop surfaces to the thread drop protocol: the environment of the thread
 * the pane shows (or the gutter's own scope when it shows none) and a key for the pane.
 */
export interface PopoutDropScope {
  readonly environmentId: EnvironmentId;
  readonly key: string;
}

/**
 * A drop on the pane's header or transcript swaps its thread, or opens a dragged Workstream or
 * profile in its place. The composer is not part of either, so a thread or a Workstream dropped on it is added to
 * the draft as everywhere else.
 */
function usePopoutSwapDrop<Element extends HTMLElement>(
  scope: PopoutDropScope,
  region: string,
  drop: PopoutPaneDrop,
) {
  const gt = useGT();
  return useThreadDropSurface<Element>({
    environmentId: scope.environmentId,
    targetKey: `${scope.key}:${region}`,
    enabled: true,
    kind: "swap",
    label: gt`Drop to swap thread`,
    onDrop: drop.dropThread,
    workstream: { label: gt`Drop to switch Workstream`, onDrop: drop.dropWorkstream },
    profile: { label: gt`Drop to switch profile`, onDrop: drop.dropProfile },
  });
}

/** The scope of a pane showing `threadRef`. */
export function threadDropScope(threadRef: ScopedThreadRef): PopoutDropScope {
  return { environmentId: threadRef.environmentId, key: scopedThreadKey(threadRef) };
}

/**
 * The thread's place in its project, laid out as the main chat's breadcrumb: the project's favicon
 * and name, when the thread's shell names one that is loaded, then the thread's title.
 */
function PopoutPaneBreadcrumb(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectId: ProjectId | null;
  readonly title: string;
}) {
  const gt = useGT();
  const project = useProject(
    props.projectId === null || props.threadRef === null
      ? null
      : scopeProjectRef(props.threadRef.environmentId, props.projectId),
  );
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
      <WorkspaceBreadcrumb
        ariaLabel={gt`Pop-out thread`}
        className="flex-initial overflow-clip [overflow-clip-margin:2px]"
      >
        {project ? (
          <>
            <WorkspaceBreadcrumbItem className="shrink">
              <span
                className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-muted-foreground"
                data-jones-popout-project=""
              >
                <ProjectFavicon project={project} className="size-3.5" />
                <MiddleTruncate
                  data-slot="workspace-breadcrumb-text"
                  value={project.title}
                  showTitle={false}
                  variant="cap-aligned"
                />
              </span>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator>
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
          </>
        ) : null}
        <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
          <SharedTooltipTrigger
            render={
              <h2
                aria-label={props.title}
                className="min-w-0 flex-1"
                dir={textDirection(props.title)}
              />
            }
            label={props.title}
          >
            <WorkspaceBreadcrumbText data-jones-popout-title="">
              {props.title}
            </WorkspaceBreadcrumbText>
          </SharedTooltipTrigger>
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
    </div>
  );
}

/**
 * The pane's top bar, built like the main chat's: the workspace top bar's height and padding, its
 * breadcrumb type and its theme (`data-chat-header`), with ghost controls sized like the panel
 * layout toggles. It drags the window in the desktop app, as the main header does, and it is a
 * drop target that swaps the pane's thread. Which slot it is shows in its accessible name only.
 */
export function PopoutPaneHeader({
  slot,
  threadRef,
  dropScope,
  projectId,
  title,
  mountHeader,
  leading,
  drop,
  onOpenInMain,
  onClose,
}: {
  readonly slot: PopoutSlotName;
  /** The thread the header names, or `null` for a pane that shows none, such as an empty Workstream. */
  readonly threadRef: ScopedThreadRef | null;
  readonly dropScope: PopoutDropScope;
  readonly projectId: ProjectId | null;
  readonly title: string;
  readonly mountHeader?: ((node: HTMLDivElement | null) => void) | undefined;
  /** Shown before the breadcrumb, such as the Workstream sidebar toggle. */
  readonly leading?: ReactNode;
  readonly drop: PopoutPaneDrop;
  readonly onOpenInMain?: (() => void) | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { attach, props: dropProps } = usePopoutSwapDrop<HTMLElement>(dropScope, "header", drop);
  return (
    <header
      ref={attach}
      {...dropProps}
      aria-label={slot === "left" ? gt`Left pop-out` : gt`Right pop-out`}
      className={cn(
        "relative flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 bg-background",
        isElectron && "drag-region",
      )}
      data-chat-header=""
      data-jones-popout-header=""
    >
      {leading}
      {mountHeader ? (
        <div ref={mountHeader} data-jones-popout-chat-header="" className="contents" />
      ) : (
        <PopoutPaneBreadcrumb threadRef={threadRef} projectId={projectId} title={title} />
      )}
      <div
        className="flex h-full shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
        data-panel-layout-controls=""
        data-jones-popout-header-controls=""
      >
        {onOpenInMain ? (
          <SharedTooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={gt`Open in main`}
                onClick={onOpenInMain}
              >
                <ExternalLinkIcon className="size-4" />
              </Button>
            }
            label={gt`Open in main`}
            side="bottom"
          />
        ) : null}
        <SharedTooltipTrigger
          render={
            <Button variant="ghost" size="icon-sm" aria-label={gt`Close pop-out`} onClick={onClose}>
              <XIcon className="size-4" />
            </Button>
          }
          label={gt`Close pop-out`}
          side="bottom"
        />
      </div>
    </header>
  );
}

/**
 * The pane around a pop-out's body. The `data-side-chat-pane` attribute is how the shortcut layer
 * knows a key belongs to this chat and not the main one, so the header sits inside it too.
 */
export function PopoutPaneFrame(props: {
  readonly slot: PopoutSlotName;
  readonly state: "live" | "parked";
  /** What the pane holds, for styles and tests that tell panes apart. */
  readonly kind?: "thread" | "workstream" | "profile";
  readonly children: ReactNode;
}) {
  return (
    <div
      data-side-chat-pane=""
      data-jones-popout-slot={props.slot}
      data-jones-popout-state={props.state}
      data-jones-popout-kind={props.kind ?? "thread"}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      {props.children}
    </div>
  );
}

type PopoutNoticeKind = "parked" | "windowed" | "loading" | "unreachable" | "missing" | "empty";

const NOTICE_ICONS: Record<PopoutNoticeKind, LucideIcon> = {
  parked: AppWindowMacIcon,
  windowed: AppWindowMacIcon,
  loading: LoaderCircleIcon,
  unreachable: UnplugIcon,
  missing: MessageSquareOffIcon,
  empty: MessageSquareDashedIcon,
};

/**
 * The pane's stand-in for a chat that is not mounted: a short statement centred in the pane, with
 * an icon for its state. The whole pane stays the drop target, so a thread dropped anywhere on it
 * swaps in, and the hint says so where there is no chat to work with.
 */
export function PopoutPaneNotice(props: {
  readonly kind: PopoutNoticeKind;
  readonly dropScope: PopoutDropScope;
  readonly drop: PopoutPaneDrop;
  readonly title: string;
  readonly description?: string | undefined;
  readonly actions?: ReactNode;
  /** The line under the description that names what a drop does; the default is for a thread. */
  readonly hint?: string | undefined;
}) {
  const gt = useGT();
  const { attach, props: dropProps } = usePopoutSwapDrop<HTMLDivElement>(
    props.dropScope,
    "notice",
    props.drop,
  );
  const Icon = NOTICE_ICONS[props.kind];
  return (
    <div
      ref={attach}
      {...dropProps}
      className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-10"
      data-jones-popout-notice={props.kind}
      role="status"
    >
      <div className="flex w-full max-w-72 flex-col items-center gap-4 text-center">
        <span
          aria-hidden
          className="flex size-11 items-center justify-center rounded-xl border border-border bg-muted/60 text-muted-foreground shadow-xs/5"
        >
          <Icon
            className={cn(
              "size-5",
              props.kind === "loading" && "animate-spin motion-reduce:animate-none",
            )}
          />
        </span>
        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-medium text-foreground text-balance">{props.title}</p>
          {props.description ? (
            <p className="text-xs/relaxed text-muted-foreground text-pretty">{props.description}</p>
          ) : null}
        </div>
        {props.actions ? (
          <div className="flex flex-wrap items-center justify-center gap-2">{props.actions}</div>
        ) : null}
        {props.kind === "loading" ? null : (
          <p className="inline-flex items-center gap-1.5 text-2xs text-muted-foreground/80">
            <ArrowLeftRightIcon aria-hidden className="size-3" />
            {props.hint ?? gt`Drag a thread here to swap it in`}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * What a pane needs to show one thread: whether it is ready, the title and project its header
 * names, and the embedded-chat host with the pane's own Thread Details dock. A `null` thread is
 * a pane that shows none, which is never live. The pane's header and its body both read this.
 */
export function usePopoutThreadController(slot: PopoutSlotName, threadRef: ScopedThreadRef | null) {
  const gt = useGT();
  const openInMain = useOpenThreadInMain(threadRef);
  const shell = useQuietThreadShell(threadRef);
  const environmentId = threadRef?.environmentId ?? null;
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(environmentId),
  );
  // The shell can leave an older settled thread out, so its own detail says whether it exists.
  const unlistedDetail = useEnvironmentThread(
    threadRef !== null && shell === null ? threadRef.environmentId : null,
    threadRef !== null && shell === null ? threadRef.threadId : null,
  );
  useOpenThreadFamily(threadRef, threadRef !== null && bootstrapComplete && shell === null);
  const environmentUnreachable = useAtomValue(environmentUnreachableAtom(environmentId));
  const renderState =
    threadRef === null
      ? null
      : resolveThreadRouteRenderState({
          bootstrapComplete,
          serverThreadExists: shell !== null,
          serverThreadDeleted: shell?.deletedAt != null,
          unlistedThreadDetail: unlistedDetail,
          draftThreadExists: false,
          environmentUnreachable,
        });
  const title = shell?.title ?? gt`Thread`;
  const [header, mountHeader] = useState<HTMLDivElement | null>(null);
  const [details, mountDetails] = useState<HTMLDivElement | null>(null);
  const detailsOpen = usePopoutThreadDetailsOpen(slot, threadRef);
  const setDetailsOpen = (open: boolean) => {
    if (threadRef !== null) setPopoutThreadDetailsOpen(slot, threadRef, open);
  };
  const panel: SideChatParentPanel | null =
    threadRef === null
      ? null
      : {
          hostRef: threadRef,
          openToolDiff: openInMain,
          runShellCommand: openInMain,
          popout: { header, details, open: detailsOpen, onOpenChange: setDetailsOpen },
        };
  return {
    shell,
    renderState,
    live: renderState === "ready",
    title,
    projectId: shell?.projectId ?? null,
    mountHeader,
    mountDetails,
    panel,
    openInMain,
  };
}

type PopoutThreadController = ReturnType<typeof usePopoutThreadController>;

/**
 * Whether the user is attending to a pane: the pointer is over it, focus is inside it, or a touch
 * landed in it more recently than anywhere else. Hovering is enough, so reading a pane shows it
 * live without a click.
 */
function usePaneAttention() {
  const paneId = useId();
  const [pointerInside, setPointerInside] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const [touchInside, setTouchInside] = useState(false);
  // A touch leaves the pane as soon as the finger lifts, so it counts until one lands elsewhere.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listen on the document for a pointerdown outside the pane while a touch keeps it live, and remove the listener when it clears.
  useEffect(() => {
    if (!touchInside) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      const inPane =
        event.target instanceof Element &&
        event.target.closest(`[data-jones-popout-attention="${CSS.escape(paneId)}"]`) !== null;
      if (!inPane) {
        setTouchInside(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [touchInside, paneId]);
  return {
    active: pointerInside || focusInside || touchInside,
    props: {
      "data-jones-popout-attention": paneId,
      onPointerEnter: (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerType !== "touch") setPointerInside(true);
      },
      onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerType === "touch") setTouchInside(true);
      },
      onPointerLeave: (event: PointerEvent<HTMLDivElement>) => {
        setPointerInside(false);
        // Some browsers send no blur when the focused element is removed, such as an answered
        // approval's button, so focus is checked again here rather than trusted.
        setFocusInside(event.currentTarget.contains(document.activeElement));
      },
      onFocus: () => setFocusInside(true),
      onBlur: (event: FocusEvent<HTMLDivElement>) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node) || !event.currentTarget.contains(next)) setFocusInside(false);
      },
    },
  };
}

/**
 * The live chat of a pop-out thread, or the notice that stands in for it while the thread loads, is
 * unreachable or is gone. Every notice stays a drop target for the pane.
 */
export function PopoutThreadBody(props: {
  readonly slot: PopoutSlotName;
  readonly threadRef: ScopedThreadRef;
  readonly controller: PopoutThreadController;
  readonly drop: PopoutPaneDrop;
  /** What a drop on a notice invites, where the default for a thread is not right. */
  readonly noticeHint?: string | undefined;
}) {
  const { threadRef, controller, drop, noticeHint } = props;
  const { live, panel, mountDetails, renderState, shell } = controller;
  const gt = useGT();
  const dropScope = threadDropScope(threadRef);
  const attention = usePaneAttention();
  const detailStatus = useThreadStatus(threadRef);
  // An unattended pane holds its transcript while a turn runs and catches up in one update. It
  // holds only a loaded, live detail, and only while a run is active and asks nothing of the user:
  // a finished turn that waits on background work, an approval, a question or a subagent request
  // all show live.
  const turnRunning =
    shell !== null &&
    !shell.hasPendingApprovals &&
    !shell.hasPendingUserInput &&
    shell.pendingSubagentRequest == null &&
    (shell.remoteWorking === true || threadRuntimeIsActive(shell.runtime));
  const held = !attention.active && detailStatus === "live" && turnRunning;
  const heldThreadKey = held ? scopedThreadKey(threadRef) : null;
  const pausedChecks = useHeldPaneChecks(heldThreadKey);
  if (live && panel !== null) {
    return (
      <BackgroundThreadContext value>
        <ComposerHandleContext value={null}>
          <PopoutPaneDropContext value={drop}>
            <div
              className="relative flex min-h-0 min-w-0 flex-1"
              data-jones-popout-body=""
              data-jones-popout-updates={held ? "held" : "live"}
              {...attention.props}
            >
              {held ? (
                <div
                  className="pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center"
                  data-jones-popout-held=""
                  role="status"
                >
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background/95 px-2.5 py-1 text-2xs text-muted-foreground shadow-xs/5">
                    <LoaderCircleIcon
                      aria-hidden
                      className="size-3 animate-spin motion-reduce:animate-none"
                    />
                    {gt`Working…`}
                  </span>
                </div>
              ) : null}
              <div data-jones-popout-layout="">
                <div className="flex min-h-0 min-w-0 flex-1" data-jones-popout-chat="">
                  <ThreadUpdatesHeldContext value={heldThreadKey}>
                    <PausedChecksContext value={pausedChecks}>
                      <ChatView
                        environmentId={threadRef.environmentId}
                        threadId={threadRef.threadId}
                        routeKind="server"
                        embedded={panel}
                      />
                    </PausedChecksContext>
                  </ThreadUpdatesHeldContext>
                </div>
                <div ref={mountDetails} data-jones-popout-details="" />
              </div>
            </div>
          </PopoutPaneDropContext>
        </ComposerHandleContext>
      </BackgroundThreadContext>
    );
  }
  if (renderState === "loading") {
    return (
      <PopoutPaneNotice
        kind="loading"
        dropScope={dropScope}
        drop={drop}
        hint={noticeHint}
        title={gt`Loading the thread…`}
      />
    );
  }
  if (renderState === "unreachable") {
    return (
      <PopoutPaneNotice
        kind="unreachable"
        dropScope={dropScope}
        drop={drop}
        hint={noticeHint}
        title={gt`Machine not connected`}
        description={gt`This thread's machine is not connected right now.`}
      />
    );
  }
  return (
    <PopoutPaneNotice
      kind="missing"
      dropScope={dropScope}
      drop={drop}
      hint={noticeHint}
      title={gt`Thread not found`}
      description={gt`This thread is no longer there.`}
    />
  );
}

/** Each slot owns its header, chat and details, even when another pane has keyboard focus. */
export function PopoutThreadPane(props: {
  readonly slot: PopoutSlotName;
  readonly threadRef: ScopedThreadRef;
}) {
  const { slot, threadRef } = props;
  const drop = usePopoutPaneDrop(slot);
  const closeSlot = usePopoutSlotStore((state) => state.closeSlot);
  const controller = usePopoutThreadController(slot, threadRef);
  const live = controller.live;

  return (
    <PopoutPaneFrame slot={slot} state="live">
      <PopoutPaneHeader
        slot={slot}
        threadRef={threadRef}
        dropScope={threadDropScope(threadRef)}
        projectId={controller.projectId}
        title={controller.title}
        mountHeader={live ? controller.mountHeader : undefined}
        drop={drop}
        onOpenInMain={live ? controller.openInMain : undefined}
        onClose={() => closeSlot(slot)}
      />
      <PopoutThreadBody slot={slot} threadRef={threadRef} controller={controller} drop={drop} />
    </PopoutPaneFrame>
  );
}

/**
 * The notice a thread shows in place of its chat while it is the main chat's: the chat is not
 * mounted, so the thread keeps one composer, one draft and one read watermark. It stays a drop
 * target for the pane.
 */
export function PopoutParkedNotice(props: {
  readonly threadRef: ScopedThreadRef;
  readonly drop: PopoutPaneDrop;
  readonly hint?: string | undefined;
  /** The other gutter shows the thread, not the main view. */
  readonly inOtherGutter?: boolean;
}) {
  const gt = useGT();
  return (
    <PopoutPaneNotice
      kind="parked"
      dropScope={threadDropScope(props.threadRef)}
      drop={props.drop}
      hint={props.hint}
      title={props.inOtherGutter ? gt`Showing in the other gutter` : gt`Showing in the main view`}
      description={
        props.inOtherGutter
          ? gt`This thread is open in the other gutter. Pick another thread to show it here.`
          : gt`This thread is open in the main view. It returns here when you open another thread.`
      }
    />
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
}) {
  const { slot, threadRef } = props;
  const gt = useGT();
  const drop = usePopoutPaneDrop(slot);
  const closeSlot = usePopoutSlotStore((state) => state.closeSlot);
  const shell = useQuietThreadShell(threadRef);
  return (
    <PopoutPaneFrame slot={slot} state="parked">
      <PopoutPaneHeader
        slot={slot}
        threadRef={threadRef}
        dropScope={threadDropScope(threadRef)}
        projectId={shell?.projectId ?? null}
        title={shell?.title ?? gt`Thread`}
        drop={drop}
        onClose={() => closeSlot(slot)}
      />
      <PopoutParkedNotice threadRef={threadRef} drop={drop} />
    </PopoutPaneFrame>
  );
}

/**
 * The notice a gutter shows while its thread is already open in a desktop pop-out window: no
 * second chat mounts, preventing duplicate editors and draft races, and the user can bring it
 * back into the gutter or raise the window.
 */
export function PopoutWindowedNotice(props: {
  readonly threadRef: ScopedThreadRef;
  readonly drop: PopoutPaneDrop;
  readonly hint?: string | undefined;
}) {
  const gt = useGT();
  return (
    <PopoutPaneNotice
      kind="windowed"
      dropScope={threadDropScope(props.threadRef)}
      drop={props.drop}
      hint={props.hint}
      title={gt`This thread is in its own window`}
      actions={
        <>
          <Button size="sm" onClick={() => closeThreadPopout(props.threadRef)}>
            {gt`Bring back here`}
          </Button>
          <Button size="sm" variant="outline" onClick={() => revealThreadPopout(props.threadRef)}>
            {gt`Show window`}
          </Button>
        </>
      }
    />
  );
}

/**
 * A gutter slot whose thread is open in an upstream desktop pop-out window. Keeps the slot and
 * header controls without mounting a second chat.
 */
export function PopoutWindowedPane(props: {
  readonly slot: PopoutSlotName;
  readonly threadRef: ScopedThreadRef;
}) {
  const { slot, threadRef } = props;
  const gt = useGT();
  const drop = usePopoutPaneDrop(slot);
  const closeSlot = usePopoutSlotStore((state) => state.closeSlot);
  const shell = useQuietThreadShell(threadRef);
  return (
    <PopoutPaneFrame slot={slot} state="parked">
      <PopoutPaneHeader
        slot={slot}
        threadRef={threadRef}
        dropScope={threadDropScope(threadRef)}
        projectId={shell?.projectId ?? null}
        title={shell?.title ?? gt`Thread`}
        drop={drop}
        onClose={() => closeSlot(slot)}
      />
      <PopoutWindowedNotice threadRef={threadRef} drop={drop} />
    </PopoutPaneFrame>
  );
}
