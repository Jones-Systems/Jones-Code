import { Toast } from "@base-ui/react/toast";
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  settlementRemainingRows,
  type SettlementEntry,
} from "@t3tools/client-runtime/jones/settlement-notifications";
import {
  personalThreadKey,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { ChevronDownIcon, ChevronUpIcon, FolderCodeIcon, XIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useLayoutEffect, useState } from "react";

import ChatMarkdown from "../../components/ChatMarkdown";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProject, useThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentThreadShells, threadFamilies } from "../../state/threads";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { useThreadTitleDrag } from "../threadTitleDrag/threadTitleDrag";
import { requestWorkstreamSidebarFocus } from "../workstreams/workstreamSidebarFocus";

const interactiveSelector =
  'a, button, input, textarea, select, summary, label, [role="button"], [role="link"], [tabindex], [contenteditable], [data-slot="markdown-file-link"], [data-slot="context-chip"]';

/** Whether a row has an answer or remaining work to show or hide. */
export function hasSettlementDetails(entry: SettlementEntry | undefined): boolean {
  return entry?.answer !== undefined || Boolean(entry?.projectRemaining?.length);
}

const settlementProjectIdsAtom = Atom.family((key: string) => {
  const entries = JSON.parse(key) as [EnvironmentId, ThreadId][];
  return Atom.make((get) => {
    const missing = new Map<EnvironmentId, Set<ThreadId>>();
    for (const [environmentId, threadId] of entries) {
      if (get(environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId))))
        continue;
      const ids = missing.get(environmentId) ?? new Set<ThreadId>();
      ids.add(threadId);
      missing.set(environmentId, ids);
    }
    const projects = new Map<
      EnvironmentId,
      Readonly<Record<string, { projectId: ProjectId | null }>>
    >();
    for (const [environmentId, ids] of missing) {
      const result = get(
        orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [...ids].sort() },
        }),
      );
      if (AsyncResult.isSuccess(result)) projects.set(environmentId, result.value);
    }
    return projects;
  });
});

const ICON_WIDTH_PX = 16;
const ROW_GAP_PX = 6;
const INLINE_WORKSTREAM_GAP_PX = 10;
const WORKSTREAM_DOT_AND_GAP_PX = 12;
const CHEVRON_WIDTH_PX = 18;
const WORKSTREAM_MAX_WIDTH_DESKTOP_PX = 176;
const WORKSTREAM_MAX_WIDTH_MOBILE_PX = 112;

let cachedMeasureContext: CanvasRenderingContext2D | null | undefined;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (cachedMeasureContext !== undefined) return cachedMeasureContext;
  if (typeof document === "undefined") {
    cachedMeasureContext = null;
    return null;
  }
  cachedMeasureContext = document.createElement("canvas").getContext("2d");
  return cachedMeasureContext;
}

function measureTextWidthPx(text: string, font: string, fallbackCharWidthPx: number): number {
  const ctx = getMeasureContext();
  if (!ctx) return text.length * fallbackCharWidthPx;
  ctx.font = font;
  return ctx.measureText(text).width;
}

interface SingleRowMeasureMetrics {
  readonly width: number;
  readonly titleFont: string;
  readonly workstreamFont: string;
}

function readRowMeasureMetrics(rowElement: HTMLElement): SingleRowMeasureMetrics {
  const titleElement =
    rowElement.querySelector<HTMLElement>('[data-slot="settlement-title"]') ?? rowElement;
  const style = window.getComputedStyle(titleElement);
  const titleFont =
    style.font && style.font.length > 0
      ? style.font
      : `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const workstreamFont = `500 12px ${style.fontFamily || "sans-serif"}`;
  return {
    width: rowElement.clientWidth,
    titleFont,
    workstreamFont,
  };
}

function doesWorkstreamFitInline({
  metrics,
  title,
  workstreamName,
  hasNotes,
}: {
  metrics: SingleRowMeasureMetrics | null;
  title: string;
  workstreamName: string;
  hasNotes: boolean;
}): boolean {
  if (!metrics || metrics.width <= 0) return true;
  const titleWidth = measureTextWidthPx(title, metrics.titleFont, 7.5);
  const maxWorkstreamPx = window.matchMedia("(max-width: 639.98px)").matches
    ? WORKSTREAM_MAX_WIDTH_MOBILE_PX
    : WORKSTREAM_MAX_WIDTH_DESKTOP_PX;
  const workstreamWidth = Math.min(
    maxWorkstreamPx,
    WORKSTREAM_DOT_AND_GAP_PX + measureTextWidthPx(workstreamName, metrics.workstreamFont, 6.5),
  );
  const requiredWidth =
    ICON_WIDTH_PX +
    ROW_GAP_PX +
    titleWidth +
    INLINE_WORKSTREAM_GAP_PX +
    workstreamWidth +
    (hasNotes ? ROW_GAP_PX + CHEVRON_WIDTH_PX : 0);
  return requiredWidth <= metrics.width;
}

function WorkstreamFocusButton({
  workstream,
  className,
  slot,
}: {
  workstream: PersonalWorkstreamView;
  className?: string;
  slot?: string;
}) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-slot={slot}
            className={cn(
              "flex max-w-44 shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground max-sm:max-w-28",
              className,
            )}
            aria-label={gt`Focus workstream ${{ name: workstream.name }} in sidebar`}
            onClick={(event) => {
              event.stopPropagation();
              requestWorkstreamSidebarFocus(workstream.id);
            }}
          />
        }
      >
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-muted-foreground"
          style={workstream.color ? { backgroundColor: workstream.color } : undefined}
        />
        <span className="truncate">{workstream.name}</span>
      </TooltipTrigger>
      <TooltipPopup>{gt`Focus workstream ${{ name: workstream.name }} in sidebar`}</TooltipPopup>
    </Tooltip>
  );
}

export function SingleSettlementToastBody({
  entry,
  onOpen,
  collapsedIds,
  onCollapsedChange,
}: {
  entry: SettlementEntry;
  collapsedIds: ReadonlySet<string>;
  onCollapsedChange: (ids: Set<string>) => void;
  onOpen: (entry: SettlementEntry) => void;
}) {
  const { state } = usePersonalWorkstreams();
  const workstreamId = state.assignmentsByThreadKey.get(
    personalThreadKey({ environmentId: entry.environmentId, id: entry.threadId }),
  )?.workstreamId;
  const workstream = state.workstreams.find((item) => item.id === workstreamId);
  const title = entry.title || "Untitled thread";
  const hasNotes = hasSettlementDetails(entry);
  const [rowElement, setRowElement] = useState<HTMLDivElement | null>(null);
  const [rowMetrics, setRowMetrics] = useState<SingleRowMeasureMetrics | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observe rendered toast row width via observeResize so workstream placement reacts before paint.
  useLayoutEffect(() => {
    if (!rowElement) return;
    return observeResize(rowElement, () => {
      const next = readRowMeasureMetrics(rowElement);
      setRowMetrics((current) =>
        current &&
        current.width === next.width &&
        current.titleFont === next.titleFont &&
        current.workstreamFont === next.workstreamFont
          ? current
          : next,
      );
    });
  }, [rowElement]);

  const promoteWorkstream =
    workstream !== undefined &&
    !doesWorkstreamFitInline({
      metrics: rowMetrics,
      title,
      workstreamName: workstream.name,
      hasNotes,
    });

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex min-w-0 items-center gap-2 pr-6">
        <Toast.Title
          className="min-w-0 shrink-0 wrap-break-word font-medium"
          data-slot="toast-title"
        />
        {promoteWorkstream && workstream ? (
          <WorkstreamFocusButton
            workstream={workstream}
            className="ml-auto"
            slot="settlement-header-workstream"
          />
        ) : null}
      </div>
      <Toast.Description
        render={<div />}
        className="min-w-0 select-text wrap-break-word text-muted-foreground"
        data-slot="toast-description"
      >
        <SettlementNotificationToastContent
          entries={[entry]}
          collapsedIds={collapsedIds}
          onCollapsedChange={onCollapsedChange}
          onOpen={onOpen}
          hideInlineWorkstream={promoteWorkstream}
          singleRowRef={setRowElement}
        />
      </Toast.Description>
    </div>
  );
}

export function SettlementNotificationToastContent({
  entries,
  onOpen,
  collapsedIds,
  onCollapsedChange,
  onDismiss,
  hideInlineWorkstream = false,
  singleRowRef,
}: {
  entries: readonly SettlementEntry[];
  collapsedIds: ReadonlySet<string>;
  onCollapsedChange: (ids: Set<string>) => void;
  onOpen: (entry: SettlementEntry) => void;
  /** Acknowledges one entry; rows show a hover close button only when provided. */
  onDismiss?: ((entry: SettlementEntry) => void) | undefined;
  hideInlineWorkstream?: boolean;
  singleRowRef?: (node: HTMLDivElement | null) => void;
}) {
  const [collapsed, setCollapsed] = useState(() => new Set(collapsedIds));
  const projectIds = useAtomValue(
    settlementProjectIdsAtom(
      JSON.stringify(entries.map(({ environmentId, threadId }) => [environmentId, threadId])),
    ),
  );
  const { state } = usePersonalWorkstreams();
  const activeThread = useThreadRouteRef();
  const toggle = (id: string) => {
    const next = new Set(collapsedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onCollapsedChange(next);
    setCollapsed(next);
  };
  const singleWithNotes = entries.length === 1 && hasSettlementDetails(entries[0]);

  return (
    <ul
      data-slot={singleWithNotes ? "toast-expandable-panel" : undefined}
      className={cn(
        "flex min-w-0 flex-col gap-2",
        singleWithNotes &&
          "max-h-[min(30rem,calc(100dvh-var(--toast-header-offset)-10rem))] overflow-y-auto overscroll-contain",
      )}
    >
      {entries.map((entry, index) => {
        const id = state.assignmentsByThreadKey.get(
          personalThreadKey({ environmentId: entry.environmentId, id: entry.threadId }),
        )?.workstreamId;
        const workstream = state.workstreams.find((item) => item.id === id);
        return (
          <SettlementRow
            key={entry.id}
            entry={entry}
            fallbackProjectId={projectIds.get(entry.environmentId)?.[entry.threadId]?.projectId}
            workstream={hideInlineWorkstream ? undefined : workstream}
            collapsed={collapsed.has(entry.id)}
            onToggle={() => toggle(entry.id)}
            onOpen={() => onOpen(entry)}
            onOpenFilePanel={
              activeThread?.environmentId === entry.environmentId &&
              activeThread.threadId === entry.threadId
                ? undefined
                : () => onOpen(entry)
            }
            onDismiss={onDismiss ? () => onDismiss(entry) : undefined}
            rowRef={index === 0 ? singleRowRef : undefined}
          />
        );
      })}
    </ul>
  );
}

function SettlementRow({
  entry,
  fallbackProjectId,
  workstream,
  collapsed,
  onToggle,
  onOpen,
  onOpenFilePanel,
  onDismiss,
  rowRef,
}: {
  entry: SettlementEntry;
  fallbackProjectId: ProjectId | null | undefined;
  workstream: PersonalWorkstreamView | undefined;
  collapsed: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onOpenFilePanel: (() => void) | undefined;
  onDismiss: (() => void) | undefined;
  rowRef?: ((node: HTMLDivElement | null) => void) | undefined;
}) {
  const gt = useGT();
  const threadRef = scopeThreadRef(entry.environmentId, entry.threadId);
  const shell = useThreadShell(threadRef);
  const projectId = shell?.projectId ?? fallbackProjectId;
  const project = useProject(projectId ? scopeProjectRef(entry.environmentId, projectId) : null);
  const title = entry.title || "Untitled thread";
  // Threads settled long ago are not loaded, and every drop reads the thread's row.
  const startDrag = useThreadTitleDrag(threadRef, title, () =>
    threadFamilies.mount(appAtomRegistry, entry.environmentId, entry.threadId),
  );
  const hasNotes = Boolean(entry.projectRemaining?.length);
  const hasDetails = hasSettlementDetails(entry);
  const cwd = shell?.worktreePath ?? project?.workspaceRoot ?? undefined;

  return (
    <li
      data-slot="settlement-row"
      className={cn(
        "group/settlement-row min-w-0 shrink-0",
        (hasDetails || onDismiss) && "rounded-sm hover:bg-muted/40",
        hasDetails && "cursor-pointer",
      )}
      onClick={
        hasDetails
          ? (event) => {
              if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target))
                return;
              const interactive = event.target.closest(interactiveSelector);
              if (
                (interactive &&
                  interactive !== event.currentTarget &&
                  event.currentTarget.contains(interactive)) ||
                window.getSelection()?.toString()
              )
                return;
              onToggle();
            }
          : undefined
      }
    >
      <div ref={rowRef} className="flex min-w-0 items-start gap-1.5">
        <span
          aria-hidden="true"
          className="mt-0.5 inline-flex size-4 shrink-0"
          data-slot="settlement-project-icon"
        >
          {project ? (
            <ProjectFavicon project={project} className="size-4 shrink-0" />
          ) : (
            <FolderCodeIcon className="size-4 shrink-0 text-muted-foreground" />
          )}
        </span>
        <button
          type="button"
          data-slot="settlement-title"
          className="min-w-0 text-left wrap-anywhere underline underline-offset-2 hover:text-foreground"
          onPointerDown={entry.threadGone ? undefined : startDrag}
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
        >
          {title}
        </button>
        {workstream ? (
          <WorkstreamFocusButton
            workstream={workstream}
            className="ml-auto pt-0.5"
            slot="settlement-row-workstream"
          />
        ) : null}
        {hasDetails ? (
          <button
            type="button"
            className={cn(
              "shrink-0 rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              !workstream && "ml-auto",
            )}
            aria-expanded={!collapsed}
            aria-label={
              entry.answer !== undefined
                ? collapsed
                  ? gt`Show answer from ${{ title }}`
                  : gt`Hide answer from ${{ title }}`
                : collapsed
                  ? gt`Show remaining work for ${{ title }}`
                  : gt`Hide remaining work for ${{ title }}`
            }
            onClick={(event) => {
              event.stopPropagation();
              onToggle();
            }}
          >
            {collapsed ? (
              <ChevronDownIcon aria-hidden className="size-3.5" />
            ) : (
              <ChevronUpIcon aria-hidden className="size-3.5" />
            )}
          </button>
        ) : null}
        {onDismiss ? (
          <button
            type="button"
            data-slot="settlement-row-dismiss"
            className={cn(
              "shrink-0 rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              entry.answer === undefined &&
                "opacity-0 focus-visible:opacity-100 group-hover/settlement-row:opacity-100 pointer-coarse:opacity-100",
              !workstream && !hasDetails && "ml-auto",
            )}
            aria-label={
              entry.answer !== undefined
                ? gt`Dismiss answer from ${{ title }}`
                : gt`Clear ${{ title }} from settled threads`
            }
            onClick={(event) => {
              event.stopPropagation();
              onDismiss();
            }}
          >
            <XIcon aria-hidden className="size-3.5" />
          </button>
        ) : null}
      </div>
      {entry.answer !== undefined && !collapsed ? (
        <div data-slot="settlement-answer" className="mt-1 min-w-0">
          <ChatMarkdown
            text={entry.answer}
            parseRawHtml={false}
            cwd={cwd}
            threadRef={threadRef}
            onOpenFilePanel={onOpenFilePanel}
            className="text-sm leading-relaxed text-foreground"
          />
        </div>
      ) : null}
      {hasNotes && !collapsed ? (
        <ul
          data-slot="settlement-remaining"
          className="mt-0.5 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground"
        >
          {settlementRemainingRows(entry.projectRemaining).map((item) => (
            <li key={item.key} data-slot="settlement-remaining-item" className="min-w-0">
              <ChatMarkdown
                text={item.label}
                parseRawHtml={false}
                cwd={cwd}
                threadRef={threadRef}
                onOpenFilePanel={onOpenFilePanel}
                className="text-xs leading-relaxed text-muted-foreground [&_p]:my-0.5"
              />
            </li>
          ))}
        </ul>
      ) : null}
      {entry.threadGone ? (
        <span className="ml-2 text-xs text-muted-foreground">Thread unavailable</span>
      ) : null}
    </li>
  );
}
