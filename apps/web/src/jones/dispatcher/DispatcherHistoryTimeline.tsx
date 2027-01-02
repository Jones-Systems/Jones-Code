import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadActivityLabel } from "@t3tools/client-runtime/jones/thread-activity-label";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import { INITIAL_RUN_FOLDS, toggleRunFold } from "@t3tools/client-runtime/work-log/run-folds";
import type { RunAttemptId, RunId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { T, useMessages } from "gt-react";
import { memo, use, useEffect, useRef, useState } from "react";

import { TimelineRowContent } from "../../components/chat/MessagesTimeline";
import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRowActivityState,
  type TimelineRowSharedState,
  type WorkGroupViewState,
} from "../../components/chat/timelineRowContext";
import {
  useIncrementalTimelineRows,
  useStableHandoffRuns,
  useStableRows,
} from "../../components/chat/useTimelineRows";
import { Skeleton } from "../../components/ui/skeleton";
import { useIncrementalTimelineEntries } from "../../hooks/useIncrementalTimelineEntries";
import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import type { PendingApproval } from "../../session-logic";
import {
  useQuietThreadShell,
  useThreadError,
  useThreadProjection,
  useThreadStatus,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import type { ChatMessage, TurnDiffSummary } from "../../types";
import {
  DispatcherContextResetDivider,
  DispatcherLoadEarlierSessionButton,
  DispatcherSessionBoundaryDivider,
} from "./DispatcherHistoryDivider";
import type { DispatcherHistorySession } from "./model";
import type { DispatcherHistoryTimelineState } from "./useDispatcherHistoryTimeline";

const EMPTY_OPTIMISTIC_MESSAGES: ReadonlyArray<ChatMessage> = [];
const EMPTY_ATTEMPTS: ReadonlyArray<OrchestrationV2RunAttempt> = [];
const EMPTY_NODES: ReadonlyArray<OrchestrationV2ExecutionNode> = [];
const EMPTY_PLANS: ReadonlyArray<OrchestrationV2PlanArtifact> = [];
const EMPTY_TURN_DIFFS: ReadonlyArray<TurnDiffSummary> = [];
const EMPTY_REQUEST_IDS: ReadonlySet<RuntimeRequestId> = new Set();
const EMPTY_PENDING_APPROVALS: ReadonlyMap<RuntimeRequestId, PendingApproval> = new Map();
const EMPTY_RESPONDING_REQUEST_IDS: ReadonlyArray<RuntimeRequestId> = [];
const EMPTY_RUN_IDS: ReadonlySet<RunId> = new Set();
const NOOP = () => {};

const INTERACTIVE_HISTORY_ITEM_TYPES = new Set<OrchestrationV2ProjectedTurnItem["item"]["type"]>([
  "approval_request",
  "user_input_request",
  "secret_request",
  "feedback_request",
  "handoff_request",
  "link_request",
]);

const HISTORY_ACTIVITY_STATE: TimelineRowActivityState = {
  activityLabel: threadActivityLabel(undefined, false, false),
  isWorking: false,
  isCompacting: false,
  isRevertingCheckpoint: false,
  awaitingUser: false,
  isPreparingWorktree: false,
  providerStartingLabel: null,
  providerStarting: null,
  latestRunId: null,
  backgroundWorktreeSetup: null,
  liveAnswerPreview: null,
};

function sanitizeHistoricalTurnItems(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  let changed = false;
  const sanitized = items.map((entry) => {
    if (entry.visibility === "local" && INTERACTIVE_HISTORY_ITEM_TYPES.has(entry.item.type)) {
      changed = true;
      return { ...entry, visibility: "inherited" as const };
    }
    return entry;
  });
  return changed ? sanitized : items;
}

function DispatcherLoadEarlierControl({
  session,
  onLoadEarlier,
}: {
  readonly session: DispatcherHistorySession;
  readonly onLoadEarlier: () => void;
}) {
  const shell = useQuietThreadShell({
    environmentId: session.environmentId,
    threadId: session.threadId,
  });
  const title = session.title ?? (shell?.title.trim() || null);
  return <DispatcherLoadEarlierSessionButton sessionTitle={title} onLoadEarlier={onLoadEarlier} />;
}

const DispatcherHistorySessionBlock = memo(function DispatcherHistorySessionBlock({
  session,
  isLatestHistorical,
  parentCtx,
}: {
  readonly session: DispatcherHistorySession;
  readonly isLatestHistorical: boolean;
  readonly parentCtx: TimelineRowSharedState;
}) {
  const messages = useMessages();
  const sessionRef: ScopedThreadRef = {
    environmentId: session.environmentId,
    threadId: session.threadId,
  };
  const sessionKey = scopedThreadKey(sessionRef);
  const projection = useThreadProjection(sessionRef);
  const rawVisibleTurnItems = useTimelineVisibleTurnItems(sessionRef);
  const status = useThreadStatus(sessionRef);
  const error = useThreadError(sessionRef);
  const shell = useQuietThreadShell(sessionRef);

  const [runFolds, setRunFolds] = useState(INITIAL_RUN_FOLDS);
  const [expandedWorkGroupIds, setExpandedWorkGroupIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [expandedAttemptIds, setExpandedAttemptIds] = useState<ReadonlySet<RunAttemptId>>(
    () => new Set(),
  );
  const [workGroupViewState] = useState<WorkGroupViewState>(() => ({
    scrollPositions: new Map(),
    expandedEntries: new Set(),
  }));

  const preferredToolCallVisibility = useClientSettings((settings) => settings.toolCallVisibility);
  const foldBackgroundUpdates = useClientSettings(
    (settings) => settings.foldBackgroundUpdates && settings.toolCallVisibility !== "zen",
  );
  const toolCallVisibility =
    parentCtx.findActive && preferredToolCallVisibility === "zen"
      ? "hideAll"
      : preferredToolCallVisibility;

  const visibleTurnItems = sanitizeHistoricalTurnItems(rawVisibleTurnItems);
  const entries = useIncrementalTimelineEntries(sessionKey, {
    visibleTurnItems,
    optimisticMessages: EMPTY_OPTIMISTIC_MESSAGES,
    attempts: projection?.projection.attempts ?? EMPTY_ATTEMPTS,
    nodes: projection?.projection.nodes ?? EMPTY_NODES,
    plans: projection?.projection.plans ?? EMPTY_PLANS,
  });
  const rawRows = useIncrementalTimelineRows(
    `dispatcher-history:${sessionKey}\0${parentCtx.workspaceRoot ?? ""}`,
    {
      timelineEntries: entries,
      pendingApprovalRequestIds: EMPTY_REQUEST_IDS,
      latestRun: null,
      cutOffRun: undefined,
      runningRunId: null,
      expandedRunIds: runFolds.expandedRunIds,
      subagentRequests: undefined,
      expandedAttemptIds,
      expandedWorkGroupIds,
      isWorking: false,
      waitingForProviderActivity: false,
      runlessWorkActive: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: EMPTY_TURN_DIFFS,
      supportsConversationRollback: false,
      threadStartCheckpointAvailable: false,
      historyGaps: undefined,
      availableRevertTurnCounts: undefined,
      worktreeSetup: null,
      toolCallVisibility,
      foldBackgroundUpdates,
      revealedMessageId: null,
    },
  );
  const rows = useStableRows(rawRows, `dispatcher-history:${sessionKey}`);
  const runs = useStableHandoffRuns(projection?.projection.runs ?? []);

  const onToggleTurnFold = (runId: RunId) => {
    setRunFolds((folds) => toggleRunFold(folds, runId));
  };
  const onToggleWorkGroup = (groupId: string) => {
    setExpandedWorkGroupIds((existing) => {
      const next = new Set(existing);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };
  const onToggleAttemptFold = (attemptId: RunAttemptId) => {
    setExpandedAttemptIds((existing) => {
      const next = new Set(existing);
      if (next.has(attemptId)) next.delete(attemptId);
      else next.add(attemptId);
      return next;
    });
  };

  const sessionSharedState: TimelineRowSharedState = {
    ...parentCtx,
    pendingApprovals: EMPTY_PENDING_APPROVALS,
    respondingRequestIds: EMPTY_RESPONDING_REQUEST_IDS,
    canOperateThread: false,
    onRespondToApproval: undefined,
    onCiteAssistantText: parentCtx.onCiteAssistantText,
    onAskAssistantTextInSideChat: undefined,
    citationRequest: null,
    onReplyToResponse: parentCtx.onReplyToResponse,
    routeThreadKey: sessionKey,
    threadRef: sessionRef,
    runs,
    activeThreadEnvironmentId: session.environmentId,
    onRevertToTurnCount: NOOP,
    onUseArtifactTemplate: NOOP,
    onSendAppMessage: undefined,
    onRunShellCommand: undefined,
    onForkFromRun: undefined,
    onToggleTurnFold,
    onToggleAttemptFold,
    onToggleWorkGroup,
    onToggleWorkEntry: NOOP,
    onCancelWorktreeSetup: null,
    retryableWorkspacePreparationRunIds: EMPTY_RUN_IDS,
    onRetryWorkspacePreparation: null,
    onWorktreeSetupWorkLocally: null,
    onOpenWorktreeSetupTerminal: null,
    workGroupViewState,
  };

  const sessionTitle =
    session.title ??
    (shell?.title.trim() || null) ??
    (projection?.projection.thread.title.trim() || null);
  const dividerTimestamp =
    session.retiredAt ??
    session.threadCreatedAt ??
    (projection?.projection.thread.createdAt
      ? DateTime.formatIso(projection.projection.thread.createdAt)
      : null);
  const isLoading = projection === null && error === null && status !== "deleted";

  return (
    <section
      data-dispatcher-history-session={session.threadId}
      data-dispatcher-history-environment={session.environmentId}
    >
      {isLoading ? (
        <div className="messages-timeline-row-frame">
          <div className="chat-content-lane space-y-2.5 py-2" aria-busy="true">
            <Skeleton className="ml-auto h-9 w-2/5" />
            <Skeleton className="h-14 w-3/4" />
          </div>
        </div>
      ) : status === "deleted" ? (
        <div className="messages-timeline-row-frame">
          <div className="chat-content-lane py-2 text-center text-xs text-muted-foreground">
            <T>This earlier Dispatcher session is no longer available.</T>
          </div>
        </div>
      ) : error !== null && projection === null ? (
        <div className="messages-timeline-row-frame">
          <div
            role="status"
            className="chat-content-lane py-2 text-center text-xs text-muted-foreground"
          >
            {threadErrorText(error, messages)}
          </div>
        </div>
      ) : rows.length === 0 ? (
        <div className="messages-timeline-row-frame">
          <div className="chat-content-lane py-2 text-center text-xs text-muted-foreground">
            <T>No messages in this earlier session.</T>
          </div>
        </div>
      ) : (
        <TimelineRowActivityCtx value={HISTORY_ACTIVITY_STATE}>
          <TimelineRowCtx value={sessionSharedState}>
            {rows.map((row) => (
              <div
                key={row.id}
                className="messages-timeline-row-frame @container/chat-table-row w-full min-w-0 overflow-x-clip"
                data-dispatcher-history-row="true"
              >
                <div className="chat-content-lane" data-timeline-root="true">
                  <TimelineRowContent row={row} />
                </div>
              </div>
            ))}
          </TimelineRowCtx>
        </TimelineRowActivityCtx>
      )}
      {isLatestHistorical ? (
        <DispatcherContextResetDivider
          sessionTitle={sessionTitle}
          timestamp={dividerTimestamp}
          timestampFormat={parentCtx.timestampFormat}
          onOpenThread={() => parentCtx.onOpenThread(session.threadId, session.environmentId)}
        />
      ) : (
        <DispatcherSessionBoundaryDivider
          sessionTitle={sessionTitle}
          timestamp={dividerTimestamp}
          timestampFormat={parentCtx.timestampFormat}
          onOpenThread={() => parentCtx.onOpenThread(session.threadId, session.environmentId)}
        />
      )}
    </section>
  );
});

export function DispatcherHistoryTimeline({
  state,
  liveFollowEnabled,
}: {
  readonly state: DispatcherHistoryTimelineState;
  readonly liveFollowEnabled: boolean;
}) {
  const parentCtx = use(TimelineRowCtx);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const prevHeightRef = useRef<number | null>(null);
  const prependingRef = useRef(false);
  const initialSnapActiveRef = useRef(true);
  const readLiveFollow = useStableCallback(() => liveFollowEnabled);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes async historical session height changes to preserve scroll anchoring and initial bottom snap
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    prependingRef.current = false;
    initialSnapActiveRef.current = true;
    prevHeightRef.current = container.getBoundingClientRect().height;
    const scrollNode = parentCtx.listRef.current?.getScrollableNode() ?? null;
    const onUserScrollIntent = () => {
      initialSnapActiveRef.current = false;
    };
    scrollNode?.addEventListener("wheel", onUserScrollIntent, { passive: true });
    scrollNode?.addEventListener("touchstart", onUserScrollIntent, { passive: true });
    scrollNode?.addEventListener("pointerdown", onUserScrollIntent, { passive: true });
    const stopObserving = observeResize(container, () => {
      const nextHeight = container.getBoundingClientRect().height;
      const previousHeight = prevHeightRef.current;
      prevHeightRef.current = nextHeight;
      if (previousHeight === null) return;
      const delta = nextHeight - previousHeight;
      if (Math.abs(delta) < 0.5) return;
      const list = parentCtx.listRef.current;
      const scroller = list?.getScrollableNode();
      if (!scroller) return;
      if (prependingRef.current) {
        if (delta > 0) scroller.scrollTop += delta;
        return;
      }
      const distanceFromEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const shouldPinToEnd =
        readLiveFollow() &&
        (initialSnapActiveRef.current || distanceFromEnd - Math.max(0, delta) <= 64);
      if (shouldPinToEnd) {
        const endOffset = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        scroller.scrollTop = endOffset;
        void list?.scrollToEnd({ animated: false });
      } else if (delta > 0 && scroller.scrollTop > 0) {
        scroller.scrollTop += delta;
      }
    });
    return () => {
      stopObserving();
      scrollNode?.removeEventListener("wheel", onUserScrollIntent);
      scrollNode?.removeEventListener("touchstart", onUserScrollIntent);
      scrollNode?.removeEventListener("pointerdown", onUserScrollIntent);
    };
  }, [parentCtx.listRef, readLiveFollow]);

  const handleLoadEarlier = () => {
    initialSnapActiveRef.current = false;
    prependingRef.current = true;
    state.loadEarlierSession();
  };

  if (!state.hasHistory) return null;

  return (
    <div ref={containerRef} data-dispatcher-history-timeline="true">
      {state.nextEarlierSession ? (
        <DispatcherLoadEarlierControl
          session={state.nextEarlierSession}
          onLoadEarlier={handleLoadEarlier}
        />
      ) : null}
      {state.loadedSessions.map((session, index) => (
        <DispatcherHistorySessionBlock
          key={scopedThreadKey({
            environmentId: session.environmentId,
            threadId: session.threadId,
          })}
          session={session}
          isLatestHistorical={index === state.loadedSessions.length - 1}
          parentCtx={parentCtx}
        />
      ))}
    </div>
  );
}
