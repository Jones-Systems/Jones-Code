import { deriveProviderInstanceEntries } from "../../providerInstances";
import { RemoteSubagentRow, RemoteParentRow } from "../remoteAgentLineage/RemoteRows";
import { groupLineageRows } from "../remoteAgentLineage/model";
import { computeDescendantTreeStats } from "../remoteAgentLineage/subagentSummary";
import { useMachineLocation } from "../remoteAgentLineage/useMachineLocation";
import { useParentLink } from "../remoteAgentLineage/useParentLink";
import { type ChildAgent, ChildBrowsers } from "../previewHandoff/ChildBrowsers";
import { LinkedThreadsSection, LinkedContinuationFocusContext } from "./LinkedThreadsSection";
import { LinkedLineageGroups } from "./LinkedLineageGroups";
import { buildLinkedEntries, type LinkedEntry } from "./model";
import { LinkedThreadRow, LinkedEntryLabels, LinkedEntryActions } from "./LinkedThreadRow";
import { LinkedThreadsActions } from "./LinkedThreadsActions";
import { useLinkedThreads } from "./useLinkedThreads";
import { useAtomValue } from "@effect/atom-react";
import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { ThreadHoverCardPopup } from "../../components/ThreadHoverCard";

import { SectionHeaderStatus } from "../../components/ui/collapsible-section-header";
import { SubagentTooltipContent } from "../../components/chat/SubagentTooltipContent";
import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { sameEndpoint } from "@t3tools/client-runtime/jones/linked-threads";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { deriveProviderSubagentStatus } from "@t3tools/client-runtime/state/thread-execution";
import {
  deriveThreadRelationshipGraph,
  selectLatestSubagentsByChildThread,
  immediateThreadRelationships,
  isParentThreadRelationship,
  threadRelationshipRowStatus,
  orderWebThreadLineageRows,
  resolveMergeBackTargetThreadId,
  type ThreadRelationshipEdge,
  type ThreadRelationshipWalkRow,
} from "@t3tools/client-runtime/state/thread-relationships";
import {
  canDetachThreadProviderSession,
  resolveLatestMergeBackRun,
} from "@t3tools/client-runtime/state/thread-workflows";
import { NodeId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import * as DateTime from "effect/DateTime";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { textDirection } from "../../textDirection";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowRightIcon,
  BotIcon,
  ChevronDownIcon,
  CornerLeftUpIcon,
  GitForkIcon,
  LoaderCircleIcon,
  MessagesSquareIcon,
  PlusIcon,
  SquareIcon,
} from "lucide-react";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { useArchivedThreadSnapshots } from "../../components/../lib/archivedThreadsState";
import { buildThreadRouteParams } from "../../components/../threadRoutes";
import {
  useHiddenThreadKeys,
  useProjects,
  useQuietThreadProjection,
  useThreadRelationshipShells,
} from "../../components/../state/entities";
import {
  useEnvironment,
  useEnvironmentProvidersIgnoringCheckedAt,
} from "../../components/../state/environments";
import { threadEnvironment } from "../../components/../state/threads";
import { quietAllThreadShellsAtom } from "../attentionNotifications/useAttentionStack";
import { orchestrationEnvironment } from "../../components/../state/orchestration";
import { useAtomCommand } from "../../components/../state/use-atom-command";
import { useEnvironmentQuery } from "../../state/query";
import { AgentElapsed } from "../../components/chat/AgentElapsed";
import {
  ThreadRelationshipIcon,
  threadRelationshipStatusLabel,
} from "../../components/chat/ThreadRelationshipIcon";
import { ThreadLineageWorkflowRow } from "../../components/chat/ThreadLineageWorkflowRow";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread, resolveThreadOpenRoute } from "../../lib/sideChatPane";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { toastManager } from "../../components/ui/toast";
import { cn } from "~/lib/utils";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "../../components/chat/threadDetailsPanelStyles";

const THREAD_LINEAGE_INITIAL_COUNT = 6;
const THREAD_LINEAGE_PAGE_COUNT = 12;

function resolveThreadLineageWindow<Row>(
  rows: ReadonlyArray<Row>,
  visibleCount: number,
): { readonly visibleRows: ReadonlyArray<Row>; readonly hiddenCount: number } {
  const visibleRows = rows.slice(0, visibleCount);
  return { visibleRows, hiddenCount: rows.length - visibleRows.length };
}

function ThreadLineageRowList(props: {
  readonly hiddenCount: number;
  readonly onShowMore: () => void;
  readonly children: ReactNode;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const showMore = () => {
    props.onShowMore();
    // The Show more button unmounts after the last page.
    if (props.hiddenCount <= THREAD_LINEAGE_PAGE_COUNT) {
      listRef.current?.focus({ preventScroll: true });
    }
  };
  return (
    <>
      {/* ScrollArea's max-height viewport measures badly inside this scrolling panel. */}
      <ul
        ref={listRef}
        tabIndex={-1}
        aria-label="Related threads"
        className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 has-data-workflow-expanded:max-h-[min(28rem,55dvh)]"
      >
        {props.children}
      </ul>
      {props.hiddenCount > 0 ? (
        <button
          type="button"
          onClick={showMore}
          className={`flex h-8 w-full cursor-pointer items-center rounded-lg ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} text-sm font-medium text-muted-foreground/70 hover:bg-black/[0.055] hover:text-foreground/80 dark:hover:bg-white/[0.075]`}
        >
          <PlusIcon aria-hidden className="size-4 shrink-0" />
          Show {Math.min(props.hiddenCount, THREAD_LINEAGE_PAGE_COUNT)} more
        </button>
      ) : null}
    </>
  );
}

function ThreadLineageGroup(props: {
  readonly label: string | null;
  readonly id: string;
  readonly rows: ReadonlyArray<LinkedEntry>;
  readonly expanded: boolean;
  readonly children: (rows: ReadonlyArray<LinkedEntry>) => ReactNode;
}) {
  const [manuallyExpanded, setManuallyExpanded] = useState(props.expanded);
  const [manualFocusRequest, setManualFocusRequest] = useState(0);
  const focusRequest = useContext(LinkedContinuationFocusContext);
  const hasContinuation = props.rows.some((entry) =>
    entry.relations.some((relation) => relation.link.kind === "continuation"),
  );
  const expanded = manuallyExpanded || (hasContinuation && focusRequest > manualFocusRequest);
  const handledFocus = useRef(0);
  const element = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Focus the continuation control after its asynchronous lineage becomes available for the pending focus request.
  useEffect(() => {
    if (focusRequest <= handledFocus.current || !hasContinuation) return;
    handledFocus.current = focusRequest;
    element.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [focusRequest, hasContinuation]);
  const [visibleCount, setVisibleCount] = useState(THREAD_LINEAGE_INITIAL_COUNT);
  const { visibleRows, hiddenCount } = resolveThreadLineageWindow(props.rows, visibleCount);
  const failedCount = props.rows.filter((entry) =>
    entry.lineage.some(({ status }) => status === "failed" || status === "error"),
  ).length;
  const GroupIcon = props.id === "side-chats" ? MessagesSquareIcon : BotIcon;
  if (props.rows.length === 0) return null;
  return (
    <div ref={element} data-linked-group={props.id}>
      {props.label ? (
        <ThreadDetailsControl
          aria-expanded={expanded}
          onClick={() => {
            setManuallyExpanded(!expanded);
            setManualFocusRequest(focusRequest);
          }}
        >
          <GroupIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>{props.label}</span>
          <span aria-hidden className="min-w-2 flex-1" />
          {failedCount > 0 ? <SectionHeaderStatus>{failedCount} failed</SectionHeaderStatus> : null}
          {expanded ? null : (
            <span className="text-xs font-normal tabular-nums text-muted-foreground">
              {props.rows.length}
            </span>
          )}
          <ChevronDownIcon
            aria-hidden
            className={cn(
              THREAD_DETAILS_PANEL_CHEVRON_CLASS,
              "transition-transform",
              !expanded && "rotate-180 -rotate-90",
            )}
          />
        </ThreadDetailsControl>
      ) : null}
      {expanded ? (
        <ThreadLineageRowList
          hiddenCount={hiddenCount}
          onShowMore={() => setVisibleCount((count) => count + THREAD_LINEAGE_PAGE_COUNT)}
        >
          {props.children(visibleRows)}
        </ThreadLineageRowList>
      ) : null}
    </div>
  );
}

function relationshipLabel(edge: ThreadRelationshipEdge, currentThreadId: ThreadId) {
  if (edge.kind === "transfer") return "Context transfer";
  if (edge.kind === "subagent") {
    return edge.sourceThreadId === currentThreadId ? "Subagent" : "Parent agent";
  }
  return edge.sourceThreadId === currentThreadId ? "Fork" : "Parent thread";
}

function relationshipThreadTitle(input: {
  readonly title: string;
  readonly isSubagent: boolean;
}): string {
  if (!input.isSubagent) return input.title;
  return formatSubagentDisplayTitle(input.title);
}

function currentSubagent<Agent extends RuntimeSubagent>(
  agent: Agent | undefined,
  childThread: OrchestrationV2ThreadShell | null | undefined,
): Agent | undefined {
  if (!agent || !childThread || isOrchestrationV2WorkActive(agent.status)) return agent;
  const liveStatus =
    childThread.activityRunStatus ?? (childThread.status === "queued" ? "queued" : null);
  const newerRun =
    childThread.latestRunRequestedAt &&
    DateTime.toEpochMillis(childThread.latestRunRequestedAt) >
      Date.parse(agent.completedAt ?? agent.startedAt ?? agent.updatedAt);
  if (!liveStatus && !newerRun) return agent;
  const status = liveStatus ?? childThread.status;
  const startedAt = liveStatus ? childThread.activityRunStartedAt : childThread.latestRunStartedAt;
  const completedAt = liveStatus ? null : childThread.latestRunCompletedAt;
  return {
    ...agent,
    status:
      status === "preparing" || status === "starting" || status === "queued"
        ? "pending"
        : status === "rolled_back"
          ? "interrupted"
          : status,
    startedAt: startedAt ? DateTime.formatIso(startedAt) : null,
    completedAt: completedAt ? DateTime.formatIso(completedAt) : null,
    progress: null,
    result: null,
    error: null,
  };
}

export function JonesLinkedRelationshipsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly showSideChats: boolean;
}) {
  const gt = useGT();
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const projection = useQuietThreadProjection(ref)?.projection ?? null;
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const environment = useEnvironment(props.environmentId);
  const machine = useMachineLocation(props.environmentId);
  const relationshipShells = useThreadRelationshipShells(ref);
  const hiddenKeys = useHiddenThreadKeys();
  // Every shell, including tag-hidden ones, held quiet across streaming-only fields.
  const allThreadShells = useAtomValue(quietAllThreadShellsAtom);
  const allProjects = useProjects();
  const archived = useArchivedThreadSnapshots([props.environmentId]);
  const archivedShells = archived.snapshots.find(
    (entry) => entry.environmentId === props.environmentId,
  )?.snapshot.threads;
  const currentShell =
    relationshipShells.find((thread) => thread.id === props.threadId) ??
    archivedShells?.find((thread) => thread.id === props.threadId);
  const currentThread = projection?.thread ?? currentShell;
  const parentLink = useParentLink(props.environmentId, props.threadId, currentThread);
  const linked = useLinkedThreads(
    ref,
    currentShell?.activityRunStatus != null ||
      currentShell?.status === "running" ||
      currentShell?.status === "queued",
    currentShell?.latestRunRequestedAt ? DateTime.formatIso(currentShell.latestRunRequestedAt) : "",
  );
  const parentThreadId =
    currentThread?.forkedFrom?.type === "run"
      ? currentThread.forkedFrom.threadId
      : currentThread?.lineage.parentThreadId;
  const parentShell = parentThreadId
    ? (relationshipShells.find((thread) => thread.id === parentThreadId) ??
      archivedShells?.find((thread) => thread.id === parentThreadId))
    : undefined;
  const parentRef =
    parentShell && isProviderNativeSubagentThread(parentShell)
      ? scopeThreadRef(props.environmentId, parentShell.id)
      : null;
  const parentProjection = useQuietThreadProjection(parentRef)?.projection;
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const trigger = useSideThreadTrigger();
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack);
  const stopSession = useAtomCommand(threadEnvironment.stopSession);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const [busyAction, setBusyAction] = useState<"merge" | "detach" | null>(null);
  const mergeErrorToastId = useRef<string | null>(null);
  const detachErrorToastId = useRef<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  // Derive graphs after hooks to preserve their compiler cache.
  const providers = providersByEnvironment.get(props.environmentId);
  const projects = allProjects.filter((project) => project.environmentId === props.environmentId);
  const parentNativeStatus = parentProjection
    ? deriveProviderSubagentStatus(parentProjection)?.status
    : undefined;
  const projected = projection?.subagents ?? [];
  const runtimeSubagents = projectedSubagentsToRuntime(projected);
  const byId = new Map(runtimeSubagents.map((agent) => [agent.id, agent]));
  const localAgents = projected.filter((agent) => agent.remoteChild === undefined);
  const subagentsByThreadId = new Map(
    Array.from(selectLatestSubagentsByChildThread(localAgents), ([childThreadId, subagent]) => [
      childThreadId,
      {
        ...byId.get(subagent.id)!,
        id: subagent.id,
        threadId: subagent.threadId,
        runId: subagent.runId,
        nativeTaskRef: subagent.nativeTaskRef,
        nativeStatus: subagent.status,
        driver: subagent.driver,
        providerInstanceId: subagent.providerInstanceId,
        origin: subagent.origin,
        modelSelection: subagent.modelSelection,
      },
    ]),
  );
  const workflowGroupsById = new Map(
    deriveWorkflowGroups(runtimeSubagents).map((group) => [group.workflow.id, group]),
  );
  const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
    ...relationshipShells,
    ...(archivedShells ?? []),
  ];
  const graph = deriveThreadRelationshipGraph({
    threads: shells,
    projection:
      projection === null
        ? null
        : {
            ...projection,
            subagents: localAgents,
          },
  });
  const currentProject = projects.find((project) => project.id === currentThread?.projectId);
  const latestMergeBackRun = projection === null ? null : resolveLatestMergeBackRun(projection);
  const mergeTargetThreadId = resolveMergeBackTargetThreadId(projection);
  const relationshipRows = orderWebThreadLineageRows({
    graph,
    rows: immediateThreadRelationships(graph, props.threadId),
    currentThreadId: props.threadId,
    mergeTargetThreadId,
  }).map((row) => {
    const agent =
      row.edge.kind === "subagent" && !isParentThreadRelationship(row.edge, props.threadId)
        ? subagentsByThreadId.get(row.threadId)
        : undefined;
    const workflowGroup = agent === undefined ? undefined : workflowGroupsById.get(agent.id);
    return workflowGroup === undefined
      ? row
      : { ...row, edge: { ...row.edge, status: workflowGroup.workflow.status } };
  });
  const canMerge = mergeTargetThreadId !== null && latestMergeBackRun !== null;
  const unlistedThreadIds = relationshipRows
    .filter(
      ({ threadId, edge }) =>
        !relationshipShells.some((thread) => thread.id === threadId) &&
        (edge.kind !== "subagent" || !subagentsByThreadId.get(threadId)?.title),
    )
    .map(({ threadId }) => threadId);
  const threadTitles = useEnvironmentQuery(
    unlistedThreadIds.length === 0
      ? null
      : orchestrationEnvironment.threadTitles({
          environmentId: props.environmentId,
          input: { threadIds: unlistedThreadIds },
        }),
  );
  const resolvedThreadTitles = threadTitles.data ?? {};
  // Omitted and archived threads remain reachable; only a settled lookup proves one is gone.
  // Transfers can outlive their endpoints, so wait for the lookup before rendering a transfer-only row.
  const visibleRelationships = relationshipRows.filter(
    ({ threadId, edge }) =>
      edge.kind === "subagent" ||
      !unlistedThreadIds.includes(threadId) ||
      Object.hasOwn(resolvedThreadTitles, threadId) ||
      ((!threadTitles.isSuccess || threadTitles.isPending) &&
        (edge.kind !== "transfer" ||
          graph.nodes.get(threadId)?.missing !== true ||
          threadTitles.error !== null)),
  );
  const canDetach = projection ? canDetachThreadProviderSession(projection) : false;
  const isChildSideChat = ({ threadId, edge }: ThreadRelationshipWalkRow) =>
    !isParentThreadRelationship(edge, props.threadId) &&
    graph.nodes.get(threadId)?.thread?.lineage.sideChat === true;

  const sideChats = visibleRelationships.filter(isChildSideChat);
  const { related, active, previous, runningCount, pendingCount, unattachedCount } =
    groupLineageRows(
      visibleRelationships.filter((row) => !isChildSideChat(row)),
      projected,
      props.threadId,
    );
  const entries = buildLinkedEntries({
    subject: ref,
    related,
    active,
    previous,
    sideChats,
    relations: linked.relations,
    snapshots: linked.snapshots,
    ...(parentLink?.remote ? { remoteParent: parentLink.ref } : {}),
  }).filter(
    (entry) =>
      entry.group !== "sideChats" ||
      (props.showSideChats && !hiddenKeys.has(threadKey(entry.endpoint))),
  );
  // A thread with only side chats still needs the Disconnect action in the Linked heading.
  const canDetachWithSideChats = canDetach && sideChats.length > 0;
  if (
    entries.length === 0 &&
    runningCount === 0 &&
    pendingCount === 0 &&
    !parentLink?.remote &&
    !linked.visible &&
    !canDetachWithSideChats
  )
    return null;

  const navigateToThread = (threadRef: ScopedThreadRef) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
  const openThread = (threadId: ThreadId) => {
    const route = resolveThreadOpenRoute(
      scopeThreadRef(props.environmentId, threadId),
      graph.nodes.get(threadId)?.thread ?? null,
      view !== window,
    );
    if (route.threadId !== ref.threadId) navigateToThread(route);
  };
  const openChild = (threadId: ThreadId, intent: SideThreadOpenIntent) => {
    openSideThread({
      threadRef: scopeThreadRef(props.environmentId, threadId),
      panelRef: ref,
      intent,
      navigate: navigateToThread,
    });
  };

  const merge = async () => {
    if (!latestMergeBackRun || mergeTargetThreadId === null || busyAction !== null) return;
    if (mergeErrorToastId.current !== null) {
      toastManager.close(mergeErrorToastId.current);
      mergeErrorToastId.current = null;
    }
    setBusyAction("merge");
    const result = await mergeBack({
      environmentId: props.environmentId,
      input: {
        sourceThreadId: props.threadId,
        targetThreadId: mergeTargetThreadId,
        runId: latestMergeBackRun.id,
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      mergeErrorToastId.current = toastManager.add({
        type: "error",
        title: "Could not merge back",
      });
      return;
    }
    openThread(mergeTargetThreadId);
  };

  const detach = async () => {
    if (!canDetach || busyAction !== null) return;
    if (detachErrorToastId.current !== null) {
      toastManager.close(detachErrorToastId.current);
      detachErrorToastId.current = null;
    }
    setBusyAction("detach");
    const result = await stopSession({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      detachErrorToastId.current = toastManager.add({
        type: "error",
        title: "Could not disconnect agent session",
      });
    }
  };

  const stopSubagent = async (
    childThreadId: ThreadId,
    agent: Pick<OrchestrationV2Subagent, "id" | "threadId">,
  ) => {
    if (stoppingId !== null) return;
    setStoppingId(childThreadId);
    const result = await interruptTurn({
      environmentId: props.environmentId,
      input: { threadId: agent.threadId, subagentId: agent.id },
    });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: "Could not stop subagent" });
    }
  };

  const stopWorkflow = async (subagentId: string) => {
    if (stoppingId !== null) return;
    setStoppingId(subagentId);
    const result = await stopWorkflowCommand({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: NodeId.make(subagentId) },
    });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: "Could not stop workflow" });
    }
  };

  const parentTitle =
    mergeTargetThreadId === null
      ? null
      : (graph.nodes.get(mergeTargetThreadId)?.thread?.title ?? null);

  const directSubagentRoots: ScopedThreadRef[] = [];
  for (const row of visibleRelationships) {
    if (row.edge.kind === "subagent" && !isParentThreadRelationship(row.edge, props.threadId)) {
      directSubagentRoots.push(scopeThreadRef(props.environmentId, row.threadId));
    }
  }
  for (const agent of projected) {
    if (agent.remoteChild !== undefined) {
      directSubagentRoots.push(
        scopeThreadRef(agent.remoteChild.environmentId, agent.remoteChild.threadId),
      );
    } else if (agent.childThreadId !== null) {
      directSubagentRoots.push(scopeThreadRef(props.environmentId, agent.childThreadId));
    }
  }
  const childAgents = projected.flatMap((agent): ChildAgent[] => {
    const childRef =
      agent.remoteChild !== undefined
        ? scopeThreadRef(agent.remoteChild.environmentId, agent.remoteChild.threadId)
        : agent.childThreadId !== null
          ? scopeThreadRef(props.environmentId, agent.childThreadId)
          : null;
    if (childRef === null) return [];
    const title = graph.nodes.get(childRef.threadId)?.thread?.title ?? agent.title;
    return [{ ref: childRef, title: title ? formatSubagentDisplayTitle(title) : null }];
  });
  const descendantStats = computeDescendantTreeStats(directSubagentRoots, allThreadShells);
  const treeRunningCount = runningCount + descendantStats.nestedRunningCount;
  const totalSpawnedCount = entries.length + unattachedCount + descendantStats.nestedSpawnedCount;

  return (
    <LinkedThreadsSection
      key={scopedThreadKey(ref)}
      runningCount={runningCount}
      pendingCount={pendingCount}
      treeRunningCount={treeRunningCount}
      count={entries.length}
      totalSpawnedCount={totalSpawnedCount}
      incomplete={linked.incomplete}
      lead={<ChildBrowsers parentRef={ref} agents={childAgents.toReversed()} />}
      continued={entries.some((entry) =>
        entry.relations.some(
          ({ link }) => link.kind === "continuation" && sameEndpoint(link.from, ref),
        ),
      )}
      onExpand={linked.onExpand}
      actions={
        <LinkedThreadsActions
          key={scopedThreadKey(ref)}
          subject={ref}
          view={linked}
          title={currentThread?.title ?? props.threadId}
          environmentLabel={environment?.label ?? "unknown environment"}
          canDetach={canDetach}
          busy={busyAction !== null}
          onDetach={() => void detach()}
        />
      }
    >
      <LinkedLineageGroups
        entries={entries}
        renderGroup={(group) => (
          <ThreadLineageGroup key={`${scopedThreadKey(ref)}:${group.id}`} {...group}>
            {(visibleRows) =>
              visibleRows.flatMap((entry) => {
                if (entry.lineage.length === 0) {
                  if (entry.remoteParent && parentLink)
                    return (
                      <li key={entry.key}>
                        <div className="flex min-w-0 items-center">
                          <div className="min-w-0 flex-1">
                            <RemoteParentRow parent={parentLink} />
                          </div>
                          <LinkedEntryActions entry={entry} view={linked} />
                        </div>
                        <LinkedEntryLabels entry={entry} />
                      </li>
                    );
                  return <LinkedThreadRow key={entry.key} entry={entry} view={linked} />;
                }
                return entry.lineage.map((lineageRow) => {
                  if (lineageRow.kind === "remote") {
                    const agent = lineageRow.agent;
                    const remoteRow = (
                      <RemoteSubagentRow
                        key={`${scopedThreadKey(scopeThreadRef(agent.remoteChild.environmentId, agent.remoteChild.threadId))}:${agent.id}`}
                        agent={agent}
                        parentRef={ref}
                        // Its provider instance belongs to the environment it runs in.
                        provider={providersByEnvironment
                          .get(agent.remoteChild.environmentId)
                          ?.find((entry) => entry.instanceId === agent.providerInstanceId)}
                      />
                    );
                    return entry.relations.length === 0 ? (
                      remoteRow
                    ) : (
                      <li key={entry.key}>
                        <div className="flex min-w-0 items-center">
                          <ul className="m-0 min-w-0 flex-1 list-none p-0">{remoteRow}</ul>
                          <LinkedEntryActions entry={entry} view={linked} />
                        </div>
                        <LinkedEntryLabels entry={entry} />
                      </li>
                    );
                  }
                  const { threadId, edge } = lineageRow.row;
                  const node = graph.nodes.get(threadId);
                  const isSubagent = edge.kind === "subagent";
                  const isSideChat = entry.group === "sideChats";
                  const isMergeTarget = threadId === mergeTargetThreadId;
                  const isParent = isParentThreadRelationship(edge, props.threadId);
                  const rowStatus =
                    (isParent && threadId === parentRef?.threadId
                      ? (node?.thread?.activityRunStatus ?? parentNativeStatus)
                      : undefined) ?? threadRelationshipRowStatus(graph, { threadId, edge });
                  const RelationshipIcon = isParent
                    ? CornerLeftUpIcon
                    : isSideChat
                      ? MessagesSquareIcon
                      : isSubagent
                        ? BotIcon
                        : GitForkIcon;
                  const relationship = relationshipLabel(edge, props.threadId);
                  const projectedAgent =
                    isSubagent && !isParent ? subagentsByThreadId.get(threadId) : undefined;
                  const workflowGroup =
                    projectedAgent === undefined
                      ? undefined
                      : workflowGroupsById.get(projectedAgent.id);
                  const agent = workflowGroup
                    ? projectedAgent
                    : currentSubagent(projectedAgent, node?.thread);
                  const failed = rowStatus === "failed" || rowStatus === "error";
                  const canStop =
                    agent &&
                    (agent.origin === "app_owned" ||
                      (agent.origin === "provider_native" &&
                        agent.driver === "claudeAgent" &&
                        agent.runId != null &&
                        agent.nativeTaskRef?.strength === "strong" &&
                        agent.nativeTaskRef.nativeId !== null &&
                        ["pending", "running", "waiting"].includes(agent.nativeStatus))) &&
                    agent.startedAt &&
                    ["pending", "running", "waiting"].includes(agent.status);
                  const threadTitle = relationshipThreadTitle({
                    title:
                      workflowGroup?.workflow.workflowName ??
                      // Fresher than an archived snapshot's copy.
                      (Object.hasOwn(resolvedThreadTitles, threadId)
                        ? resolvedThreadTitles[threadId]
                        : undefined) ??
                      node?.thread?.title ??
                      agent?.title ??
                      threadId,
                    isSubagent,
                  });
                  const provider = providers?.find(
                    (entry) =>
                      entry.instanceId ===
                      (agent?.providerInstanceId ?? node?.thread?.providerInstanceId),
                  );
                  const providerDriver = agent?.driver ?? provider?.driver;
                  const canStopWorkflow =
                    canOperateWorkflow &&
                    workflowGroup?.workflow.status === "running" &&
                    agent?.origin === "provider_native" &&
                    providerDriver === "claudeAgent";
                  const trailingVisibilityClass = (workflowGroup ? canStopWorkflow : canStop)
                    ? "group-hover:opacity-0 group-focus-within:opacity-0 pointer-coarse:opacity-0 [@media(hover:none)]:opacity-0"
                    : "";
                  const project = projects.find(
                    (project) => project.id === node?.thread?.projectId,
                  );
                  const isChildAgent = isSubagent && !isParent;
                  const relationshipHint = isSideChat
                    ? gt`Open side chat`
                    : isChildAgent
                      ? "Open subagent"
                      : `Open ${relationship.toLowerCase()} in this chat`;
                  const openProps =
                    isSideChat || isChildAgent
                      ? trigger((intent) => openChild(threadId, intent))
                      : { onClick: () => openThread(threadId) };
                  const RelationshipPopup = agent ? ThreadHoverCardPopup : TooltipPopup;
                  const relationshipTooltip = agent ? (
                    <SubagentTooltipContent
                      title={threadTitle}
                      model={agent.model}
                      providerInstanceId={agent.providerInstanceId}
                      origin={agent.origin}
                      modelSelection={agent.modelSelection}
                      provider={provider}
                      providers={providers}
                      driver={providerDriver}
                      elapsed={<AgentElapsed environmentId={props.environmentId} agent={agent} />}
                      status={agent.status}
                      result={agent.result}
                      progress={agent.progress}
                      parentThread={currentThread ?? undefined}
                      childThread={node?.thread ?? undefined}
                      parentProject={currentProject}
                      childProject={project}
                    />
                  ) : (
                    <>
                      <span className="block font-medium" dir={textDirection(threadTitle)}>
                        {threadTitle}
                      </span>
                      <span className="block text-muted-foreground">{relationshipHint}</span>
                    </>
                  );
                  const relationshipContent = (
                    <>
                      <ThreadRelationshipIcon
                        driver={isSubagent && !isParent ? providerDriver : undefined}
                        provider={provider}
                        fallbackIcon={RelationshipIcon}
                        status={rowStatus}
                      />
                      <span className="min-w-0 flex-1">
                        <span
                          className="block truncate text-left text-sm font-medium leading-4 text-foreground/85"
                          dir={textDirection(threadTitle)}
                        >
                          {threadTitle}
                        </span>
                        {!isSideChat || entry.relations.length > 0 ? (
                          <LinkedEntryLabels entry={entry} />
                        ) : null}
                      </span>
                      {agent ? null : (
                        <ArrowRightIcon className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
                      )}
                      {agent && !workflowGroup ? (
                        <span
                          className={`shrink-0 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"} ${trailingVisibilityClass}`}
                        >
                          {machine ? `on ${machine.shortLabel} · ` : ""}
                          {threadRelationshipStatusLabel(rowStatus)}
                        </span>
                      ) : agent &&
                        !failed &&
                        (deriveSubagentElapsedMs(agent, 0) !== null || canStopWorkflow) ? (
                        <span
                          className={`shrink-0 text-2xs font-normal tabular-nums text-muted-foreground ${canStopWorkflow ? "min-w-6 text-end" : ""} ${trailingVisibilityClass}`}
                        >
                          <AgentElapsed environmentId={props.environmentId} agent={agent} compact />
                        </span>
                      ) : !isMergeTarget ? (
                        <span
                          className={
                            workflowGroup
                              ? "sr-only"
                              : `shrink-0 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"} ${trailingVisibilityClass}`
                          }
                        >
                          {threadRelationshipStatusLabel(rowStatus)}
                        </span>
                      ) : null}
                    </>
                  );
                  const relationshipLink = (
                    <Tooltip>
                      <TooltipTrigger
                        delay={200}
                        render={
                          <ThreadDetailsControl
                            size="sm"
                            variant="ghost"
                            part={workflowGroup ? "primary" : "row"}
                            {...openProps}
                          />
                        }
                      >
                        {relationshipContent}
                      </TooltipTrigger>
                      <RelationshipPopup side="left">{relationshipTooltip}</RelationshipPopup>
                    </Tooltip>
                  );
                  if (workflowGroup && agent) {
                    return (
                      <ThreadLineageWorkflowRow
                        key={threadId}
                        environmentId={props.environmentId}
                        group={workflowGroup}
                        providerInstanceId={agent.providerInstanceId}
                        provider={provider}
                        providers={providers}
                        providerEntries={deriveProviderInstanceEntries(providers ?? [])}
                        driver={providerDriver}
                        onOpenThread={(memberThreadId, intent) =>
                          openChild(memberThreadId as ThreadId, intent)
                        }
                        onStop={canStopWorkflow ? () => void stopWorkflow(agent.id) : undefined}
                        stopping={stoppingId === agent.id}
                        stopDisabled={stoppingId !== null}
                        header={
                          <div
                            data-has-continuation={
                              entry.relations.some(
                                (relation) => relation.link.kind === "continuation",
                              ) || undefined
                            }
                            className="flex min-w-0 items-center"
                          >
                            {relationshipLink}
                            <LinkedEntryActions entry={entry} view={linked} />
                          </div>
                        }
                      />
                    );
                  }
                  return (
                    <li
                      key={threadId}
                      data-has-continuation={
                        entry.relations.some((relation) => relation.link.kind === "continuation") ||
                        undefined
                      }
                      className="group relative flex h-8 items-center rounded-lg"
                    >
                      {isMergeTarget ? (
                        <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
                          <Tooltip>
                            <TooltipTrigger
                              delay={200}
                              render={
                                <ThreadDetailsControl
                                  size="sm"
                                  variant="ghost"
                                  part="primary"
                                  aria-label={`${threadTitle} ${threadRelationshipStatusLabel(rowStatus)}`}
                                  onClick={() => openThread(threadId)}
                                />
                              }
                            >
                              {relationshipContent}
                            </TooltipTrigger>
                            <RelationshipPopup side="left">{relationshipTooltip}</RelationshipPopup>
                          </Tooltip>
                          <span
                            aria-hidden="true"
                            className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS}
                          />
                          <Tooltip>
                            <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
                              <ThreadDetailsControl
                                size="sm"
                                variant="ghost"
                                part="secondary"
                                aria-label={
                                  parentTitle
                                    ? `Merge back to ${parentTitle}`
                                    : "Merge back to source conversation"
                                }
                                disabled={!canMerge || busyAction !== null}
                                onClick={() => void merge()}
                              >
                                {busyAction === "merge" ? (
                                  <LoaderCircleIcon className="size-3 animate-spin" />
                                ) : (
                                  <PullRequestGlyph.merged className="size-3" />
                                )}
                              </ThreadDetailsControl>
                            </TooltipTrigger>
                            <TooltipPopup side="left">
                              {latestMergeBackRun === null
                                ? "Complete a run in this fork before merging it back"
                                : parentTitle
                                  ? `Merge this conversation back into ${parentTitle}`
                                  : "Merge this conversation back into its source"}
                            </TooltipPopup>
                          </Tooltip>
                          <span className="shrink-0 border border-transparent ps-1 pe-2.5 text-2xs font-medium text-muted-foreground">
                            {threadRelationshipStatusLabel(rowStatus)}
                          </span>
                        </div>
                      ) : (
                        relationshipLink
                      )}
                      <LinkedEntryActions entry={entry} view={linked} />
                      {canStop && agent ? (
                        <div
                          className={`pointer-events-none absolute ${entry.relations.length > 0 ? "right-7" : "right-1"} top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100`}
                        >
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <ThreadDetailsControl
                                  size="icon-xs"
                                  variant="ghost"
                                  part="icon"
                                  tone="destructive"
                                  aria-label={`Stop subagent ${threadTitle}`}
                                  disabled={stoppingId !== null}
                                  onClick={() => void stopSubagent(threadId, agent)}
                                />
                              }
                            >
                              {stoppingId === threadId ? (
                                <LoaderCircleIcon aria-hidden className="size-3 animate-spin" />
                              ) : (
                                <SquareIcon aria-hidden className="size-3 fill-current" />
                              )}
                            </TooltipTrigger>
                            <TooltipPopup side="left">Stop subagent</TooltipPopup>
                          </Tooltip>
                        </div>
                      ) : null}
                    </li>
                  );
                });
              })
            }
          </ThreadLineageGroup>
        )}
      />
      <div className="space-y-1 px-2 pt-1 text-2xs text-muted-foreground" aria-live="polite">
        {linked.loading ? <p>Loading linked threads…</p> : null}
        {linked.truncated ? <p>Results are truncated; more links may exist.</p> : null}
        {linked.errors.map((id) => (
          <p key={id}>
            Could not read links from{" "}
            {linked.environments.find((env) => env.environmentId === id)?.label ?? id}; may hold
            more links.
          </p>
        ))}
        {linked.offline.map((env) => (
          <p key={env.environmentId}>{env.label} is offline and may hold more links.</p>
        ))}
      </div>
    </LinkedThreadsSection>
  );
}
