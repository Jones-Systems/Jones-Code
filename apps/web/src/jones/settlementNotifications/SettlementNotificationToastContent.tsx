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
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { ChevronDownIcon, ChevronUpIcon, FolderCodeIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useState } from "react";

import ChatMarkdown from "../../components/ChatMarkdown";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { cn } from "../../lib/utils";
import { useProject, useThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentThreadShells } from "../../state/threads";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { requestWorkstreamSidebarFocus } from "../workstreams/workstreamSidebarFocus";

const interactiveSelector =
  'a, button, input, textarea, select, summary, label, [role="button"], [role="link"], [tabindex], [contenteditable], [data-slot="markdown-file-link"], [data-slot="context-chip"]';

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

export function SettlementNotificationToastContent({
  entries,
  onOpen,
  collapsedIds,
  onCollapsedChange,
}: {
  entries: readonly SettlementEntry[];
  collapsedIds: ReadonlySet<string>;
  onCollapsedChange: (ids: Set<string>) => void;
  onOpen: (entry: SettlementEntry) => void;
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
  const singleWithNotes = entries.length === 1 && Boolean(entries[0]?.projectRemaining?.length);

  return (
    <ul
      data-slot={singleWithNotes ? "toast-expandable-panel" : undefined}
      className={cn(
        "flex min-w-0 flex-col gap-2",
        singleWithNotes &&
          "max-h-[min(30rem,calc(100dvh-var(--toast-header-offset)-10rem))] overflow-y-auto overscroll-contain",
      )}
    >
      {entries.map((entry) => {
        const id = state.assignmentsByThreadKey.get(
          personalThreadKey({ environmentId: entry.environmentId, id: entry.threadId }),
        )?.workstreamId;
        return (
          <SettlementRow
            key={entry.id}
            entry={entry}
            fallbackProjectId={projectIds.get(entry.environmentId)?.[entry.threadId]?.projectId}
            workstream={state.workstreams.find((workstream) => workstream.id === id)}
            collapsed={collapsed.has(entry.id)}
            onToggle={() => toggle(entry.id)}
            onOpen={() => onOpen(entry)}
            onOpenFilePanel={
              activeThread?.environmentId === entry.environmentId &&
              activeThread.threadId === entry.threadId
                ? undefined
                : () => onOpen(entry)
            }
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
}: {
  entry: SettlementEntry;
  fallbackProjectId: ProjectId | null | undefined;
  workstream: PersonalWorkstreamView | undefined;
  collapsed: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onOpenFilePanel: (() => void) | undefined;
}) {
  const gt = useGT();
  const threadRef = scopeThreadRef(entry.environmentId, entry.threadId);
  const shell = useThreadShell(threadRef);
  const projectId = shell?.projectId ?? fallbackProjectId;
  const project = useProject(projectId ? scopeProjectRef(entry.environmentId, projectId) : null);
  const title = entry.title || "Untitled thread";
  const hasNotes = Boolean(entry.projectRemaining?.length);

  return (
    <li
      data-slot="settlement-row"
      className={cn("min-w-0 shrink-0", hasNotes && "cursor-pointer rounded-sm hover:bg-muted/40")}
      onClick={
        hasNotes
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
      <div className="flex min-w-0 items-start gap-1.5">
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
          className="min-w-0 text-left wrap-anywhere underline underline-offset-2 hover:text-foreground"
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
        >
          {title}
        </button>
        {workstream ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="ml-auto flex max-w-44 shrink-0 items-center gap-1.5 pt-0.5 text-xs font-medium text-muted-foreground hover:text-foreground max-sm:max-w-28"
                  aria-label={gt("Focus workstream {name} in sidebar", { name: workstream.name })}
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
            <TooltipPopup>
              {gt("Focus workstream {name} in sidebar", { name: workstream.name })}
            </TooltipPopup>
          </Tooltip>
        ) : null}
        {hasNotes ? (
          <button
            type="button"
            className={cn(
              "shrink-0 rounded-sm p-0.5 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              !workstream && "ml-auto",
            )}
            aria-expanded={!collapsed}
            aria-label={
              collapsed
                ? gt("Show remaining work for {title}", { title })
                : gt("Hide remaining work for {title}", { title })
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
      </div>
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
                cwd={shell?.worktreePath ?? project?.workspaceRoot ?? undefined}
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
