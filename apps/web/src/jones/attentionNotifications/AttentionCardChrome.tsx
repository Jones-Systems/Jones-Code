import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  ExternalLinkIcon,
  FolderCodeIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import type { MouseEvent } from "react";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { Button } from "../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useClientSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { cn } from "../../lib/utils";
import { useProject, useThreadShell } from "../../state/entities";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { formatChatTimestampTooltip } from "../../timestampFormat";
import { requestWorkstreamSidebarFocus } from "../workstreams/workstreamSidebarFocus";
import { formatAskedAt } from "./askedAt";
import type { AttentionEntry } from "./attentionStack";

/** Who is asking: the thread's project, its Workstream and its linked pull request, if any. */
function useAttentionIdentity(entry: AttentionEntry) {
  const threadRef =
    entry.threadId === null ? null : scopeThreadRef(entry.environmentId, entry.threadId);
  const shell = useThreadShell(threadRef);
  const projectId = shell?.projectId ?? entry.projectId;
  const project = useProject(
    projectId === null ? null : scopeProjectRef(entry.environmentId, projectId),
  );
  const { state } = usePersonalWorkstreams();
  const workstreamId =
    entry.threadId === null
      ? undefined
      : state.assignmentsByThreadKey.get(
          personalThreadKey({ environmentId: entry.environmentId, id: entry.threadId }),
        )?.workstreamId;
  const workstream = state.workstreams.find((candidate) => candidate.id === workstreamId);
  const pullRequest =
    shell === null ? null : resolveThreadCurrentPullRequestLink(shell.pullRequests);
  return { threadRef, project, workstream, pullRequest, title: shell?.title ?? entry.title };
}

function ProjectIcon({
  project,
  className,
}: {
  project: ReturnType<typeof useProject>;
  className?: string;
}) {
  return (
    <span aria-hidden className={cn("inline-flex size-4 shrink-0", className)}>
      {project ? (
        <ProjectFavicon project={project} className="size-4 shrink-0" />
      ) : (
        <FolderCodeIcon className="size-4 shrink-0 text-muted-foreground" />
      )}
    </span>
  );
}

function WorkstreamButton({
  workstream,
  className,
}: {
  workstream: NonNullable<ReturnType<typeof useAttentionIdentity>["workstream"]>;
  className?: string;
}) {
  const gt = useGT();
  const label = gt`Focus workstream ${{ name: workstream.name }} in sidebar`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-slot="attention-workstream"
            aria-label={label}
            className={cn(
              "flex max-w-full min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
              className,
            )}
            onClick={(event) => {
              event.stopPropagation();
              requestWorkstreamSidebarFocus(workstream.id);
            }}
          />
        }
      >
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full bg-muted-foreground"
          style={workstream.color ? { backgroundColor: workstream.color } : undefined}
        />
        <span className="truncate">{workstream.name}</span>
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * The thread's title: a button that opens the thread when the request belongs to one, plain text
 * when it does not. Shared by the expanded header and the minimized bar.
 */
function ThreadTitle({
  entry,
  title,
  onOpenThread,
}: {
  entry: AttentionEntry;
  title: string;
  onOpenThread: () => void;
}) {
  const gt = useGT();
  if (entry.threadId === null) {
    return <span className="min-w-0 truncate text-sm font-medium">{title}</span>;
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-slot="attention-thread-title"
            className="min-w-0 truncate text-start text-sm font-medium outline-none hover:underline focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={onOpenThread}
          />
        }
      >
        {title}
      </TooltipTrigger>
      <TooltipPopup>{gt`Open ${{ title }}`}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * The linked pull request. Attention cards often belong to a background thread, and the pull
 * request opens in that thread's right panel, so a click that opens it there also opens the thread;
 * otherwise the panel would change out of sight. An external, modified or middle click leaves the
 * current thread alone.
 */
function PullRequestBadge({
  pullRequest,
  threadRef,
  onOpenThread,
}: {
  pullRequest: NonNullable<ReturnType<typeof useAttentionIdentity>["pullRequest"]>;
  threadRef: ReturnType<typeof useAttentionIdentity>["threadRef"];
  onOpenThread: () => void;
}) {
  const gt = useGT();
  const openPullRequest = useOpenPrLink(threadRef ?? undefined);
  const label = gt`Open pull request #${{ number: pullRequest.number }}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-slot="attention-pr-badge"
            aria-label={label}
            className="flex shrink-0 items-center gap-1 rounded-full border border-border/70 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={(event: MouseEvent<HTMLButtonElement>) => {
              const openedInRightPanel = openPullRequest(
                event,
                pullRequest.url,
                threadRef ?? undefined,
              );
              if (openedInRightPanel && threadRef !== null) onOpenThread();
            }}
          />
        }
      >
        <PullRequestGlyph.pullRequest aria-hidden className="size-3" />#{pullRequest.number}
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

function HeaderIconButton({
  label,
  onClick,
  children,
  pressed,
  slot,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  pressed?: boolean;
  slot: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            data-slot={slot}
            aria-label={label}
            {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

/** When the request was asked, with the full date in its tooltip. Its own component, so the clock re-renders only this. */
function AskedAt({ entry }: { entry: AttentionEntry }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const { waitingSince } = entry;
  if (waitingSince === null) return null;
  const label = formatAskedAt(waitingSince, timestampFormat, nowMs);
  if (label === "") return null;
  const time = formatChatTimestampTooltip(waitingSince, timestampFormat, m);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <time
            data-slot="attention-asked-at"
            dateTime={waitingSince}
            className="ms-auto shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums"
          />
        }
      >
        {label}
      </TooltipTrigger>
      <TooltipPopup>
        {entry.kind === "start_failure"
          ? gt`Failed to start at ${{ time }}`
          : gt`Asked at ${{ time }}`}
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * The card's header, in two rows. First who is asking (project icon and thread title), then the
 * pull request, a divider, and icon-only pop-out, hide and minimize controls with minimize
 * farthest right. Below, the Workstream, the `Context` pill and, under the controls, when it was
 * asked; whichever is missing leaves no gap.
 */
export function AttentionRequestHeader({
  entry,
  poppedOut,
  tone = "neutral",
  onTogglePopout,
  onHide,
  onMinimize,
  onOpenThread,
  contextToggle,
}: {
  entry: AttentionEntry;
  poppedOut: boolean;
  tone?: "neutral" | "destructive";
  onTogglePopout: (() => void) | undefined;
  onHide: () => void;
  onMinimize: () => void;
  onOpenThread: () => void;
  contextToggle?: React.ReactNode;
}) {
  const gt = useGT();
  const { threadRef, project, workstream, pullRequest, title } = useAttentionIdentity(entry);
  return (
    <div
      data-slot="attention-header"
      data-tone={tone}
      className={cn(
        "flex min-w-0 flex-col gap-0.5 rounded-t-2xl px-3 pt-2 pb-1.5",
        tone === "destructive" && "bg-error/6",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <ProjectIcon project={project} />
        <div className="flex min-w-0 flex-1">
          <ThreadTitle entry={entry} title={title} onOpenThread={onOpenThread} />
        </div>
        {pullRequest ? (
          <PullRequestBadge
            pullRequest={pullRequest}
            threadRef={threadRef}
            onOpenThread={onOpenThread}
          />
        ) : null}
        <span aria-hidden className="h-4 w-px shrink-0 bg-border/70" />
        <div className="flex shrink-0 items-center gap-0.5">
          {onTogglePopout ? (
            <HeaderIconButton
              slot="attention-popout"
              label={poppedOut ? gt`Dock back` : gt`Pop out`}
              pressed={poppedOut}
              onClick={onTogglePopout}
            >
              <ExternalLinkIcon />
            </HeaderIconButton>
          ) : null}
          <HeaderIconButton
            slot="attention-hide"
            label={
              poppedOut && onTogglePopout
                ? gt`Close pop-out`
                : entry.kind === "start_failure"
                  ? gt`Dismiss`
                  : gt`Hide from notifications (stays pending in thread)`
            }
            onClick={poppedOut && onTogglePopout ? onTogglePopout : onHide}
          >
            <XIcon />
          </HeaderIconButton>
          <HeaderIconButton slot="attention-minimize" label={gt`Minimize`} onClick={onMinimize}>
            <ChevronDownIcon />
          </HeaderIconButton>
        </div>
      </div>
      <div
        data-slot="attention-header-details"
        className="flex min-w-0 items-center gap-2 ps-6 empty:hidden"
      >
        {workstream ? <WorkstreamButton workstream={workstream} /> : null}
        {contextToggle}
        <AskedAt entry={entry} />
      </div>
    </div>
  );
}

/**
 * The collapsed card: one row with the active request's identity (thread title, Workstream and
 * pull request, all clickable), how many more wait, and expand on the right. The count leaves out
 * the request shown here and is absent when nothing else waits.
 */
export function AttentionMinimizedBar({
  entry,
  additionalWaitingCount,
  hasDestructive,
  onExpand,
  onOpenThread,
}: {
  entry: AttentionEntry;
  additionalWaitingCount: number;
  hasDestructive: boolean;
  onExpand: () => void;
  onOpenThread: () => void;
}) {
  const gt = useGT();
  const { threadRef, project, workstream, pullRequest, title } = useAttentionIdentity(entry);
  return (
    <div
      data-slot="attention-minimized"
      className="flex min-w-0 items-center gap-2 rounded-2xl border border-border/70 bg-card px-3 py-1.5 shadow-lg/10"
    >
      {hasDestructive ? (
        <TriangleAlertIcon
          role="img"
          aria-label={gt`Destructive approval pending`}
          data-slot="attention-minimized-warning"
          className="size-4 shrink-0 text-error-foreground"
        />
      ) : null}
      <ProjectIcon project={project} />
      <ThreadTitle entry={entry} title={title} onOpenThread={onOpenThread} />
      {workstream ? <WorkstreamButton workstream={workstream} className="shrink" /> : null}
      <span className="ms-auto flex shrink-0 items-center gap-2">
        {pullRequest ? (
          <PullRequestBadge
            pullRequest={pullRequest}
            threadRef={threadRef}
            onOpenThread={onOpenThread}
          />
        ) : null}
        {additionalWaitingCount > 0 ? (
          <span
            data-slot="attention-waiting-count"
            className="rounded-full bg-secondary px-2 py-0.5 text-2xs font-medium text-secondary-foreground tabular-nums"
          >
            <T>
              <Var>{additionalWaitingCount}</Var> waiting
            </T>
          </span>
        ) : null}
        <HeaderIconButton slot="attention-expand" label={gt`Expand`} onClick={onExpand}>
          <ChevronUpIcon />
        </HeaderIconButton>
      </span>
    </div>
  );
}

function PillProjectIcon({ entry }: { entry: AttentionEntry }) {
  const shell = useThreadShell(
    entry.threadId === null ? null : scopeThreadRef(entry.environmentId, entry.threadId),
  );
  const projectId = shell?.projectId ?? entry.projectId;
  const project = useProject(
    projectId === null ? null : scopeProjectRef(entry.environmentId, projectId),
  );
  return <ProjectIcon project={project} className="size-3.5 [&>*]:size-3.5" />;
}

/**
 * Every waiting request as a pill, with an `N/M` counter. Destructive holds are pinned first and
 * drawn on a quiet rose surface with a warning triangle, so they read as different at a glance.
 */
export function AttentionQueueBar({
  entries,
  selectedKey,
  onSelect,
  onHide,
  inline = false,
}: {
  entries: ReadonlyArray<AttentionEntry>;
  selectedKey: string;
  onSelect: (key: string) => void;
  onHide?: (entry: AttentionEntry) => void;
  inline?: boolean;
}) {
  const gt = useGT();
  const index = Math.max(
    0,
    entries.findIndex((entry) => entry.key === selectedKey),
  );
  return (
    <nav
      data-slot="attention-queue"
      aria-label={gt`Waiting requests`}
      className={cn(
        "flex min-w-0 items-center gap-1.5 px-2 py-1",
        inline ? "flex-1" : "rounded-xl border border-border/70 bg-card/95 shadow-lg/10",
      )}
    >
      <span
        data-slot="attention-queue-counter"
        className="shrink-0 text-2xs font-medium text-muted-foreground tabular-nums"
      >
        {inline
          ? gt`${{ current: index + 1 }} of ${{ total: entries.length }}`
          : `${index + 1}/${entries.length}`}
      </span>
      <ul
        className={cn(
          "flex min-w-0 flex-1 items-center gap-1",
          inline
            ? "max-h-14 flex-wrap overflow-y-auto"
            : "overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        )}
      >
        {entries.map((entry) => {
          const destructive = entry.kind === "destructive";
          const dismissible = entry.kind === "start_failure";
          const selected = entry.key === selectedKey;
          return (
            <li key={entry.key} className="group/pill relative flex shrink-0">
              <button
                type="button"
                data-slot="attention-pill"
                data-kind={entry.kind}
                aria-current={selected ? "true" : undefined}
                className={cn(
                  "flex max-w-40 items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                  destructive
                    ? "border-error/32 bg-error-surface text-foreground"
                    : "border-border/70 bg-transparent text-muted-foreground hover:text-foreground",
                  selected && !destructive && "bg-secondary text-foreground",
                  selected && destructive && "bg-error/12",
                )}
                onClick={() => onSelect(entry.key)}
              >
                {destructive ? (
                  <TriangleAlertIcon
                    aria-hidden
                    data-slot="attention-pill-warning"
                    className="size-3 shrink-0 text-error-foreground"
                  />
                ) : (
                  <PillProjectIcon entry={entry} />
                )}
                <span className="truncate">
                  {destructive ? entry.batch.shortTitle : entry.title}
                </span>
              </button>
              {destructive || !onHide ? null : (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-slot="attention-pill-hide"
                        aria-label={
                          dismissible
                            ? gt`Dismiss ${{ title: entry.title }}`
                            : gt`Hide ${{ title: entry.title }} from notifications`
                        }
                        className="absolute -end-1 -top-1 hidden size-3.5 items-center justify-center rounded-full border border-border bg-popover text-muted-foreground outline-none group-focus-within/pill:flex group-hover/pill:flex hover:text-foreground"
                        onClick={() => onHide(entry)}
                      />
                    }
                  >
                    <XIcon aria-hidden className="size-2.5" />
                  </TooltipTrigger>
                  <TooltipPopup>
                    {dismissible
                      ? gt`Dismiss`
                      : gt`Hide from notifications (stays pending in thread)`}
                  </TooltipPopup>
                </Tooltip>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
