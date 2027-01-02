import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { derivePendingUserInputs } from "../../session-logic";
import { PictureNumberBadge } from "../../jones/composer/PictureNumberBadge";
import { pendingQuestionBlocksSteering } from "../../jones/questionAnswer/questionAnswerCard";
import { useAtomValue } from "@effect/atom-react";
import { serverEnvironment } from "../../state/server";
import { GripVerticalIcon, ListOrderedIcon } from "lucide-react";
import { PendingSendStatus } from "../../jones/pendingSends/PendingSendStatus";
import { QueuedClearAction } from "../../jones/queue/QueuedClearAction";
import { useQueuedRunRemoval } from "../../jones/queue/useQueuedRunRemoval";
import { canDispatchQueuedRun } from "../../jones/queue/queuedRunAdmission";
import { QueuedSteerBatchAction } from "../../jones/queue/QueuedSteerBatchAction";
import { useQueuedSteerBatch } from "../../jones/queue/useQueuedSteerBatch";
import { importedHistoryCommands } from "../../jones/importedHistory/commands";
import type { PreparedImportedHistoryChoice } from "../../jones/importedHistory/ContinuationChoiceBanner";
import { agentMessageHeaderLinksTo } from "../../jones/agentMessages/header";
import {
  importedHistoryContinuationEligible,
  resolveImportedHistoryReview,
} from "@t3tools/client-runtime/jones/imported-history/continuation";
import { importedHistoryCanonicalJson } from "@t3tools/shared/jones/importedHistoryCanonical";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveThreadQueueWorkflowState,
  queuedRunMoves,
} from "@t3tools/client-runtime/state/thread-workflows";
import {
  assistantCitationsToPlainText,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import { collectModelMentionsOutsideCodeBlocks } from "@t3tools/client-runtime/composer-model-mentions";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import type { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment as ContractChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { KeybindingShortcut } from "@t3tools/contracts/keybindings";
import { parseGoalCommand } from "@t3tools/contracts/orchestrationV2";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  MessagesSquareIcon,
  PencilIcon,
  XIcon,
} from "lucide-react";
import * as DateTime from "effect/DateTime";
import {
  useLayoutEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import { threadEnvironment } from "../../state/threads";
import { useQuietThreadProjection } from "../../state/entities";
import { useThreadTitle } from "../../state/threadTitles";
import { messageSenderReference, threadReferenceRef } from "@t3tools/client-runtime/thread-origin";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useAtomCommand } from "../../state/use-atom-command";
import { isImageAttachment, type ChatImageAttachment, type ChatMessage } from "../../types";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { trimMessageText } from "@t3tools/shared/model";
import { formatShortcutKeyParts, formatShortcutLabel } from "../../keybindings";
import { Button, InlineButton } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Kbd, KbdGroup } from "../ui/kbd";
import { useAtom } from "@effect/atom-react";
import { queueBusyRunAtom, useSendQueuedRun } from "./useSendQueuedRun";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { AssistantCitationChip } from "./AssistantCitationChip";
import { GuestMessageName } from "./guestMessageStyle";
import { ModelMentionChip } from "./ModelMentionChip";
import { TimelineRowTimestamp } from "./TimelineRowParts";
import { FoldedMessageHeader, useScheduledTaskTitle } from "./TimelineUserMessageRow";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { useGT, useMessages, T, plural, part } from "gt-react";

export interface EditQueuedRunRequest {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ContractChatAttachment>;
}

// A longer queue shows its first messages and a button that shows the rest.
const QUEUE_VISIBLE_ROWS = 3;
const QUEUED_RUN_DRAG_TYPE = "application/x-t3code-queued-run";

export interface QueuedRunsControlHandle {
  steerNext: (repeat: boolean) => boolean;
  editLatest: (repeat: boolean) => boolean;
}

type ThreadQueueProjection = Parameters<typeof deriveThreadQueueWorkflowState>[0];

function queuedImageResources(projection: ThreadQueueProjection | undefined) {
  if (!projection) return [];
  return deriveThreadQueueWorkflowState(projection).queuedRuns.flatMap(({ attachments }) =>
    attachments.flatMap((attachment) =>
      isImageAttachment(attachment)
        ? [{ _tag: "attachment" as const, attachmentId: attachment.id }]
        : [],
    ),
  );
}

export function QueuedRunsControl({
  ref,
  ...props
}: {
  readonly ref?: Ref<QueuedRunsControlHandle>;
  readonly canOperateThread: boolean;
  readonly steerShortcut?: KeybindingShortcut | null;
  readonly editShortcutLabel?: string | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly optimisticMessages: ReadonlyArray<
    Pick<ChatMessage, "id" | "inputIntent" | "text" | "attachments">
  >;
  readonly editingRunId: RunId | null;
  readonly isSavingEdit?: boolean;
  readonly workspaceMissing?: boolean;
  /** Set while something else holds the composer, such as an open question or another edit. */
  readonly editBlockedReason: string | null;
  readonly onEditQueuedRun: (request: EditQueuedRunRequest) => void;
  readonly onCancelEdit: () => void;
  readonly onImportedHistoryChoice?: (choice: {
    environmentId: EnvironmentId;
    threadId: ThreadId;
    reason: string | null;
    prepared: PreparedImportedHistoryChoice | null;
  }) => void;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const steerShortcutLabel = props.steerShortcut ? formatShortcutLabel(props.steerShortcut) : null;
  const steerShortcutKeyParts = props.steerShortcut
    ? formatShortcutKeyParts(props.steerShortcut)
    : null;
  const projection = useQuietThreadProjection(
    scopeThreadRef(props.environmentId, props.threadId),
  )?.projection;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const reviewImportedHistory = useAtomCommand(importedHistoryCommands.review, {
    reportFailure: false,
  });
  const importedEligible = importedHistoryContinuationEligible(projection);
  const liveQuestion = projection
    ? pendingQuestionBlocksSteering(
        derivePendingUserInputs(derivePendingThreadRequests(projection).userInputs),
      )
    : false;
  const [dragState, setDragState] = useState<{
    readonly runId: RunId;
    readonly insertIndex: number | null;
  } | null>(null);
  const dragArmedRunIdRef = useRef<RunId | null>(null);
  const reorder = useAtomCommand(threadEnvironment.reorderQueuedRun);
  const [showAll, setShowAll] = useState(false);
  const queueListId = useId();
  const sendQueuedRun = useSendQueuedRun();
  const threadKey = scopedThreadKey(props);
  const [busyRunId, setBusyRunId] = useAtom(queueBusyRunAtom(threadKey));
  const steerInFlightRef = useRef(false);
  // Queue messages hand off through their projection; cancellation also retires local rows.
  const acknowledgedMessageIds = new Set([
    ...(projection?.messages ?? []).map((message) => message.id),
    ...(projection?.runs ?? []).flatMap((run) =>
      run.userMessageId && run.status === "cancelled" ? [run.userMessageId] : [],
    ),
  ]);
  const queuedImageAttachmentResources = queuedImageResources(projection);
  const queuedImageAttachmentUrls = useAssetUrls(
    props.environmentId,
    queuedImageAttachmentResources,
  );
  const workflow = projection ? deriveThreadQueueWorkflowState(projection, messages) : null;
  const queued = workflow?.queuedRuns ?? [];
  const removals = useQueuedRunRemoval({
    environmentId: props.environmentId,
    threadId: props.threadId,
    queuedRunIds: queued.map(({ run }) => run.id),
    blocked: () => busyRunId !== null || steerInFlightRef.current,
  });
  const currentQueueRef = useRef({
    environmentId: props.environmentId,
    threadId: props.threadId,
    queued,
    importedEligible,
  });
  // Async review guards always compare against the latest committed route and queue.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish the committed route and queue to asynchronous imported-run review guards.
  useLayoutEffect(() => {
    currentQueueRef.current = {
      environmentId: props.environmentId,
      threadId: props.threadId,
      queued,
      importedEligible,
    };
  }, [props.environmentId, props.threadId, queued, importedEligible, currentQueueRef]);
  const reviewImportedQueued = async (runId: RunId, messageId: MessageId) => {
    const onImportedHistoryChoice = props.onImportedHistoryChoice;
    if (
      !importedEligible ||
      !onImportedHistoryChoice ||
      busyRunId !== null ||
      removals.isBusy() ||
      steerInFlightRef.current
    )
      return;
    const entry = queued.find((item) => item.run.id === runId && item.messageId === messageId);
    if (!entry || entry !== queued[0]) return;
    const snapshot = importedHistoryCanonicalJson(entry);
    const queueIdentity = importedHistoryCanonicalJson(queued);
    const environmentId = props.environmentId;
    const threadId = props.threadId;
    const unchanged = () => {
      const current = currentQueueRef.current;
      const item = current.queued.find(
        (candidate) => candidate.run.id === runId && candidate.messageId === messageId,
      );
      return (
        current.importedEligible &&
        current.environmentId === environmentId &&
        current.threadId === threadId &&
        item !== undefined &&
        importedHistoryCanonicalJson(item) === snapshot &&
        importedHistoryCanonicalJson(current.queued) === queueIdentity
      );
    };
    steerInFlightRef.current = true;
    setBusyRunId(runId);
    await (async () => {
      const delivery = { type: "queued_run" as const, runId, messageId };
      const result = await reviewImportedHistory({ environmentId, input: { threadId, delivery } });
      const review = resolveImportedHistoryReview(result._tag === "Success" ? result.value : null);
      if (unchanged()) {
        onImportedHistoryChoice({
          environmentId,
          threadId,
          reason: review.reason,
          prepared:
            review.status === "available"
              ? {
                  delivery,
                  reviewedBasis: review.reviewedBasis,
                  draftIdentity: snapshot,
                  unchanged,
                }
              : null,
        });
      }
    })().finally(() => {
      steerInFlightRef.current = false;
      setBusyRunId(null);
    });
  };

  const canReorder = workflow?.canReorder === true;
  const activeRun = workflow?.activeRun ?? null;
  const queuedImageUrlById = new Map(
    queuedImageAttachmentUrls.flatMap((url, index) => {
      const resource = queuedImageAttachmentResources[index];
      return url && resource ? [[resource.attachmentId, url] as const] : [];
    }),
  );
  const optimisticQueued = props.optimisticMessages.filter(
    (message) => message.inputIntent === "queued_turn" && !acknowledgedMessageIds.has(message.id),
  );
  const batch = useQueuedSteerBatch({
    environmentId: props.environmentId,
    threadId: props.threadId,
    projection,
    editing: props.editingRunId !== null,
    hasUnsavedMessages: optimisticQueued.length > 0,
    busy: liveQuestion || busyRunId !== null || removals.busy || dragState !== null,
    mutationLock: {
      acquire: () => {
        if (liveQuestion || steerInFlightRef.current || removals.isBusy()) return false;
        steerInFlightRef.current = true;
        return true;
      },
      release: () => {
        steerInFlightRef.current = false;
      },
    },
  });
  const queueBusy = busyRunId !== null || batch.pending || removals.busy;
  const removalBlocked = busyRunId !== null || batch.pending;
  // A message that starts its own turn may skip compaction, but not steer into a turn.
  const canSteerRun = (startsOwnTurn: boolean) =>
    workflow?.canPromoteToSteer === true &&
    (!startsOwnTurn || workflow.promoteSkipsCompaction === true);
  const canDispatchRun = (startsOwnTurn: boolean, stopBlocksPromotion = false) =>
    !props.workspaceMissing &&
    canDispatchQueuedRun({
      busy: liveQuestion || queueBusy,
      importedHistory: importedEligible,
      canStart: workflow?.canSendNow === true,
      canSteer: !stopBlocksPromotion && canSteerRun(startsOwnTurn),
      queuedRunStart: serverConfig?.environment.capabilities.queuedRunStart,
    });
  const items = [
    ...queued.map(
      (
        { run, text, attachments, context, message, startsOwnTurn, stopBlocksPromotion },
        serverIndex,
      ) => ({
        key: run.id,
        message,
        runId: run.id,
        messageId: run.userMessageId,
        startsOwnTurn,
        stopBlocksPromotion,
        serverIndex,
        text,
        // A guest's message keeps the guest's words; the owner can cancel it, not rewrite it.
        editable: context?.guest === undefined,
        attachments,
        thumbnails: attachments.filter(isImageAttachment).map<ChatImageAttachment>((attachment) => {
          const previewUrl = queuedImageUrlById.get(attachment.id);
          return {
            ...attachment,
            type: "image",
            ...(previewUrl ? { previewUrl } : {}),
          };
        }),
        pending: false,
      }),
    ),
    ...optimisticQueued.map((message) => ({
      key: message.id,
      message: undefined,
      runId: null,
      messageId: message.id,
      startsOwnTurn: false,
      stopBlocksPromotion: false,
      serverIndex: null,
      text: message.text,
      editable: true,
      attachments: [] as ReadonlyArray<ContractChatAttachment>,
      thumbnails: (message.attachments ?? []).filter(isImageAttachment),
      pending: true,
    })),
  ];

  const move = async (runId: RunId, beforeRunId: RunId | null, expand = false) => {
    if (queueBusy || steerInFlightRef.current || removals.isBusy()) return;
    if (expand) setShowAll(true);
    steerInFlightRef.current = true;
    setBusyRunId(runId);
    await Promise.resolve()
      .then(() =>
        reorder({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, runId, beforeRunId },
        }),
      )
      .finally(() => {
        steerInFlightRef.current = false;
        setBusyRunId(null);
      });
  };

  const completeDrag = (runId: RunId, insertIndex: number | null) => {
    setDragState(null);
    dragArmedRunIdRef.current = null;
    if (insertIndex === null || queueBusy || steerInFlightRef.current || removals.isBusy()) return;
    const draggedIndex = queued.findIndex(({ run }) => run.id === runId);
    if (draggedIndex === -1) return;
    if (insertIndex === draggedIndex || insertIndex === draggedIndex + 1) return;
    void move(runId, queued[insertIndex]?.run.id ?? null);
  };

  const retryBlocked = useStableCallback(
    (key: string, runId: RunId) =>
      key !== threadKey ||
      !props.canOperateThread ||
      liveQuestion ||
      removals.isBusy() ||
      steerInFlightRef.current ||
      !queued.some(({ run }) => run.id === runId),
  );

  const sendQueuedMessage = async (queuedRunId: RunId) => {
    const message = queued.find(({ run }) => run.id === queuedRunId);
    if (
      !message ||
      !canDispatchRun(message.startsOwnTurn, message.stopBlocksPromotion) ||
      steerInFlightRef.current ||
      removals.isBusy()
    )
      return;
    steerInFlightRef.current = true;
    await sendQueuedRun(
      props.environmentId,
      props.threadId,
      queuedRunId,
      workflow?.canSendNow ? null : activeRun,
      () => retryBlocked(threadKey, queuedRunId),
    ).finally(() => {
      steerInFlightRef.current = false;
    });
  };

  useImperativeHandle(ref, () => ({
    steerNext(repeat) {
      const next = queued[0];
      if (!next) return optimisticQueued.length > 0;
      // Keep the chord whenever a queued head exists, even if blocked or being edited,
      // so it cannot fall through to submit the composer draft or insert a line break.
      if (
        next.run.id === props.editingRunId ||
        !canDispatchRun(next.startsOwnTurn, next.stopBlocksPromotion)
      ) {
        return true;
      }
      if (!repeat && !queueBusy) void sendQueuedMessage(next.run.id);
      return true;
    },
    // Leave the key to caret navigation while editing.
    editLatest(repeat) {
      const latest = queued.at(-1);
      if (
        !latest ||
        latest.context?.guest !== undefined ||
        props.editingRunId !== null ||
        props.isSavingEdit === true ||
        props.editBlockedReason !== null ||
        queueBusy ||
        steerInFlightRef.current ||
        removals.isBusy()
      ) {
        return false;
      }
      if (!repeat) {
        setShowAll(true);
        props.onEditQueuedRun({
          runId: latest.run.id,
          messageId: latest.run.userMessageId,
          text: latest.text,
          attachments: latest.attachments,
        });
      }
      return true;
    },
  }));

  if (items.length === 0) return null;

  const collapsible = items.length > QUEUE_VISIBLE_ROWS;
  const visibleItems = collapsible && !showAll ? items.slice(0, QUEUE_VISIBLE_ROWS - 1) : items;

  return (
    <section
      aria-label={gt`${plural(
        { count: items.length },
        {
          one: part`${{ count: items.length }} queued message`,
          other: part`${{ count: items.length }} queued messages`,
        },
      )}`}
      data-thread-queue="true"
      // Anchors the sr-only live region; unanchored, it escapes the timeline scroller and makes the chat column scroll.
      className="relative mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-2 pb-4"
    >
      <span className="sr-only" aria-live="polite">
        {gt`${plural(
          { count: items.length },
          {
            one: part`${{ count: items.length }} queued`,
            other: part`${{ count: items.length }} queued`,
          },
        )}`}
      </span>
      <div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 border-b border-border/50 pb-1.5 text-xs">
        <span className="me-auto flex items-center gap-1.5 ps-1 font-medium text-muted-foreground">
          <ListOrderedIcon aria-hidden className="size-3.5" />
          Queued <span className="tabular-nums">{items.length}</span>
        </span>
        <QueuedClearAction
          disabled={
            removalBlocked ||
            props.editingRunId !== null ||
            optimisticQueued.length > 0 ||
            !queued.some(({ run }) => !removals.isRemoving(run.id))
          }
          onClear={() => {
            if (props.editingRunId === null && optimisticQueued.length === 0) {
              setShowAll(true);
              void removals.remove(queued.map(({ run }) => run.id));
            }
          }}
          failedCount={removals.failedCount}
        />
        <QueuedSteerBatchAction batch={batch} onSend={() => setShowAll(true)} />
      </div>
      <ol className="flex flex-col items-end gap-3" id={queueListId}>
        {visibleItems.map((item, position) => {
          const previewText = isAttachmentOnlyBootstrapPrompt(item.text)
            ? ""
            : trimMessageText(
                composerFileLinksToPlainText(
                  replaceComposerContextReferences(item.text, (reference) => reference.label),
                ),
              );
          const rowRunId = item.runId;
          const rowServerIndex = item.serverIndex;
          const lastCollapsedRow = collapsible && !showAll && position === visibleItems.length - 1;
          const isEditing = item.runId !== null && item.runId === props.editingRunId;
          // One gate for the drag handle and the Move up/down buttons.
          const rowReorderable =
            props.canOperateThread &&
            canReorder &&
            rowRunId !== null &&
            rowServerIndex !== null &&
            queued.length > 1 &&
            !isEditing;
          const rowDraggable = rowReorderable && !queueBusy;
          // The server decides on the agent's text, and a goal command can stop the turn.
          const sentText = { text: item.message?.text ?? item.text, attachments: item.attachments };
          const movesCommandFirst = isSlashCommand(sentText) && parseGoalCommand(sentText) === null;
          const steerHint = workflow?.canSendNow
            ? gt`Start a turn with this message`
            : workflow?.promoteSkipsCompaction
              ? gt`Skip compaction and send this message`
              : movesCommandFirst
                ? gt`Move this command to the front of the queue`
                : gt`Send into the current turn`;
          return (
            <li
              draggable={rowDraggable}
              onDragStart={(event) => {
                if (item.runId === null || dragArmedRunIdRef.current !== item.runId) {
                  event.preventDefault();
                  return;
                }
                event.dataTransfer.setData(QUEUED_RUN_DRAG_TYPE, item.runId);
                event.dataTransfer.effectAllowed = "move";
                setDragState({ runId: item.runId, insertIndex: null });
              }}
              onDragEnd={() => {
                dragArmedRunIdRef.current = null;
                setDragState(null);
              }}
              onDragOver={(event) => {
                if (dragState === null || item.serverIndex === null) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                const rect = event.currentTarget.getBoundingClientRect();
                const insertIndex =
                  event.clientY < rect.top + rect.height / 2
                    ? item.serverIndex
                    : item.serverIndex + 1;
                if (dragState.insertIndex !== insertIndex) {
                  setDragState({ runId: dragState.runId, insertIndex });
                }
              }}
              onDrop={(event) => {
                if (dragState === null) return;
                event.preventDefault();
                completeDrag(dragState.runId, dragState.insertIndex);
              }}
              key={item.key}
              aria-label={gt`Queued message ${{ position: position + 1 }} of ${{ total: items.length }}, not sent`}
              aria-posinset={position + 1}
              aria-setsize={items.length}
              aria-current={isEditing ? "true" : undefined}
              className="group/queued flex w-full flex-col items-end gap-1"
            >
              <QueuedMessage
                environmentId={props.environmentId}
                message={item.message}
                previewText={previewText}
                thumbnails={item.thumbnails}
                isEditing={isEditing}
                timestampFormat={props.timestampFormat}
                onOpenThread={props.onOpenThread}
                onImageExpand={props.onImageExpand}
              >
                {rowReorderable ? (
                  <span className="flex opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/queued:opacity-100">
                    {queuedRunMoves(queued, rowServerIndex, messages).map(
                      ({ id, title, beforeRunId }) => (
                        <SharedTooltipTrigger
                          key={id}
                          render={
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              aria-label={title}
                              disabled={
                                busyRunId !== null || queueBusy || beforeRunId === undefined
                              }
                              onClick={() => {
                                if (beforeRunId === undefined) return;
                                void move(
                                  rowRunId,
                                  beforeRunId,
                                  id === "moveDown" && lastCollapsedRow,
                                );
                              }}
                            />
                          }
                          label={title}
                        >
                          {id === "moveUp" ? <ChevronUpIcon /> : <ChevronDownIcon />}
                        </SharedTooltipTrigger>
                      ),
                    )}
                  </span>
                ) : null}
                {rowReorderable ? (
                  // Pointer-only: Move up and Move down cover keyboard and touch.
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Drag to reorder queued message`}
                    tabIndex={-1}
                    className="cursor-grab active:cursor-grabbing disabled:cursor-default"
                    disabled={queueBusy}
                    onPointerDown={() => {
                      dragArmedRunIdRef.current = rowRunId;
                    }}
                  >
                    <GripVerticalIcon />
                  </Button>
                ) : null}
                {(workflow?.canSendNow ||
                  (!item.stopBlocksPromotion && canSteerRun(item.startsOwnTurn))) &&
                !isEditing ? (
                  <>
                    <Tooltip>
                      <TooltipTrigger render={<span className="flex shrink-0" />}>
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          disabled={
                            item.runId === null ||
                            !canDispatchRun(item.startsOwnTurn, item.stopBlocksPromotion)
                          }
                          onClick={() => {
                            if (item.runId !== null) {
                              void sendQueuedMessage(item.runId);
                            }
                          }}
                        >
                          <ArrowUpIcon />
                          {workflow?.canSendNow ? "Send now" : "Steer"}
                          {item.serverIndex === 0 && steerShortcutKeyParts ? (
                            <span aria-hidden className="inline-flex pointer-coarse:hidden">
                              <KbdGroup>
                                {steerShortcutKeyParts.map((part, index) => (
                                  <Kbd
                                    key={index === steerShortcutKeyParts.length - 1 ? "key" : part}
                                  >
                                    {part === "Enter" ? "\u21b5" : part}
                                  </Kbd>
                                ))}
                              </KbdGroup>
                            </span>
                          ) : null}
                        </Button>
                      </TooltipTrigger>
                      <TooltipPopup>
                        {steerHint}
                        {item.serverIndex === 0 && steerShortcutLabel
                          ? ` (${steerShortcutLabel})`
                          : null}
                      </TooltipPopup>
                    </Tooltip>
                  </>
                ) : null}
                {importedEligible &&
                !isEditing &&
                item.serverIndex === 0 &&
                item.runId !== null &&
                item.messageId !== null ? (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={queueBusy}
                    onClick={() => void reviewImportedQueued(item.runId!, item.messageId!)}
                  >
                    Review imported history
                  </Button>
                ) : null}
                {item.pending ? (
                  <PendingSendStatus
                    environmentId={props.environmentId}
                    threadId={props.threadId}
                    messageId={item.messageId}
                  />
                ) : null}
                {isEditing ? (
                  <>
                    <span className="px-1 text-foreground">
                      <T>Editing in the composer</T>
                    </span>
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt`Cancel editing queued message`}
                      disabled={props.isSavingEdit === true}
                      onClick={props.onCancelEdit}
                    >
                      <T>Cancel</T>
                    </Button>
                  </>
                ) : (
                  <>
                    {/* The span keeps the tooltip, and its reason, on a disabled button. */}
                    <SharedTooltipTrigger
                      render={<span className="flex shrink-0" />}
                      label={
                        props.editBlockedReason ??
                        (item.serverIndex === queued.length - 1 && props.editShortcutLabel
                          ? gt`Edit in the composer (${{ shortcut: props.editShortcutLabel }})`
                          : gt`Edit in the composer`)
                      }
                    >
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Edit queued message`}
                        disabled={
                          item.runId === null ||
                          !item.editable ||
                          queueBusy ||
                          props.isSavingEdit === true ||
                          props.editBlockedReason !== null
                        }
                        onClick={() => {
                          if (
                            queueBusy ||
                            steerInFlightRef.current ||
                            removals.isBusy() ||
                            props.editBlockedReason !== null
                          )
                            return;
                          if (item.runId !== null && item.messageId !== null) {
                            props.onEditQueuedRun({
                              runId: item.runId,
                              messageId: item.messageId,
                              text: item.text,
                              attachments: item.attachments,
                            });
                          }
                        }}
                      >
                        <PencilIcon />
                      </Button>
                    </SharedTooltipTrigger>
                    <SharedTooltipTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          aria-label={gt`Remove queued message`}
                          disabled={
                            item.runId === null || removalBlocked || removals.isRemoving(item.runId)
                          }
                          onClick={() => {
                            if (item.runId !== null) void removals.remove([item.runId]);
                          }}
                        />
                      }
                      label={<T>Remove from queue</T>}
                    >
                      <XIcon />
                    </SharedTooltipTrigger>
                  </>
                )}
              </QueuedMessage>
            </li>
          );
        })}
      </ol>
      {collapsible ? (
        <div className="self-end pe-1 text-xs pointer-coarse:[&_[data-slot=inline-button]]:relative pointer-coarse:[&_[data-slot=inline-button]]:after:absolute pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-x-1.5 pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-y-3.5">
          <InlineButton
            tone="muted"
            aria-label={showAll ? "Collapse queued messages" : "Expand queued messages"}
            aria-expanded={showAll}
            aria-controls={queueListId}
            // Keep the composer focused; keyboard activation still works.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => setShowAll((value) => !value)}
          >
            {showAll
              ? gt`Show fewer`
              : gt`${plural(
                  { count: items.length },
                  {
                    one: part`Show all ${{ count: items.length }} queued`,
                    other: part`Show all ${{ count: items.length }} queued`,
                  },
                )}`}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                showAll && "rotate-180",
              )}
            />
          </InlineButton>
        </div>
      ) : null}
    </section>
  );
}

type QueuedRunMessage = NonNullable<ThreadQueueProjection["messages"][number]>;

function QueuedMessageText(props: {
  readonly text: string;
  readonly environmentId: EnvironmentId;
}) {
  const { text } = props;
  const chips: Array<{ start: number; end: number; node: ReactNode }> = [];
  for (const { citation, start, end } of collectAssistantCitations(text)) {
    chips.push({ start, end, node: <AssistantCitationChip key={start} citation={citation} /> });
  }
  for (const mention of collectModelMentionsOutsideCodeBlocks(text)) {
    chips.push({
      start: mention.start,
      end: mention.end,
      node: (
        <ModelMentionChip
          key={mention.start}
          environmentId={props.environmentId}
          instanceId={mention.instanceId}
          model={mention.model}
          source={mention.source}
        />
      ),
    });
  }
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const chip of chips.toSorted((left, right) => left.start - right.start)) {
    if (chip.start < cursor) continue;
    parts.push(text.slice(cursor, chip.start), chip.node);
    cursor = chip.end;
  }
  parts.push(text.slice(cursor));
  const prose = parts.filter((part) => typeof part === "string").join(" ");
  return (
    <p className="whitespace-pre-wrap wrap-anywhere" dir={markdownProseDirection(prose)}>
      {parts}
    </p>
  );
}

/** A queued turn wears its sent form's attribution; only the dashed edge and controls differ. */
function QueuedMessage(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage | undefined;
  readonly previewText: string;
  readonly thumbnails: ReadonlyArray<ChatImageAttachment>;
  readonly isEditing: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly children: ReactNode;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();
  const presentation = props.message ? resolveUserMessagePresentation(props.message) : null;
  const attribution = presentation?.attribution ?? null;
  const scheduledTaskId = presentation?.scheduledTaskId;
  const sender =
    attribution === "agent" && props.message ? messageSenderReference(props.message) : null;
  const senderRef = sender === null ? null : threadReferenceRef(sender, props.environmentId);
  const [expanded, setExpanded] = useState(false);
  const taskTitle = useScheduledTaskTitle(props.environmentId, scheduledTaskId);
  const senderTitle = useThreadTitle(senderRef, props.environmentId) || sender?.title?.trim();
  const summaryText =
    attribution === "automation" || attribution === "agent"
      ? assistantCitationsToPlainText(props.previewText).trim()
      : "";
  const fold =
    attribution === "automation"
      ? {
          icon: CalendarClockIcon,
          label: gt`Automation`,
          fitLabel: true,
          summary: taskTitle ?? summaryText.split(/\r?\n/, 1)[0] ?? "",
        }
      : attribution === "agent"
        ? {
            icon: MessagesSquareIcon,
            label:
              senderTitle ||
              gt({ context: "fallback name of the agent that sent a message" })`Agent`,
            fitLabel: !senderTitle,
            summary: summaryText.split(/\r?\n/).find((line) => line.trim()) ?? "",
          }
        : null;
  const bodyVisible = fold === null || expanded;

  return (
    <>
      {attribution === "t3code" ? (
        <p className="me-1 text-2xs text-muted-foreground/70">
          <T>Sent by T3 Code</T>
        </p>
      ) : null}
      {presentation?.guestName === undefined ? null : (
        <GuestMessageName name={presentation.guestName} />
      )}
      {/* Dashed and unfilled: a turn that has not been sent yet. */}
      <div
        className={cn(
          "flex min-w-0 max-w-[80%] flex-col rounded-2xl border border-dashed text-sm",
          props.isEditing
            ? "border-primary/60 text-foreground"
            : attribution === "guest"
              ? "border-guest/50 text-muted-foreground"
              : "border-muted-foreground/40 text-muted-foreground",
          fold === null && "px-3 py-2",
          fold !== null && expanded && "w-full",
        )}
      >
        {fold ? (
          <FoldedMessageHeader
            icon={fold.icon}
            label={fold.label}
            fitLabel={fold.fitLabel}
            summary={fold.summary}
            expanded={expanded}
            onToggle={() => setExpanded((value) => !value)}
            onOpenLabel={
              senderRef === null ||
              (expanded && agentMessageHeaderLinksTo(props.message?.text ?? "", senderRef.threadId))
                ? undefined
                : () => props.onOpenThread(senderRef.threadId, senderRef.environmentId)
            }
          />
        ) : null}
        {bodyVisible ? (
          <div
            className={cn(
              "flex flex-col gap-2",
              fold !== null && "max-h-96 overflow-auto px-3 pb-2",
            )}
          >
            {props.thumbnails.length > 0 ? (
              <span className="flex flex-wrap items-center gap-1">
                {props.thumbnails.map((thumbnail) => (
                  <button
                    key={thumbnail.id}
                    type="button"
                    aria-label={gt`Preview ${{ name: thumbnail.name }}`}
                    disabled={!thumbnail.previewUrl}
                    className="relative size-8 overflow-hidden rounded-md border border-border/70 bg-background enabled:cursor-zoom-in"
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => {
                      const preview = buildExpandedImagePreview(props.thumbnails, thumbnail.id);
                      if (preview) props.onImageExpand(preview);
                    }}
                  >
                    {thumbnail.previewUrl ? (
                      <img
                        src={thumbnail.previewUrl}
                        alt={thumbnail.name}
                        className="size-full object-cover"
                      />
                    ) : (
                      <span aria-label={thumbnail.name} className="block size-full bg-muted/60" />
                    )}
                    <PictureNumberBadge picture={thumbnail} size="small" />
                  </button>
                ))}
              </span>
            ) : null}
            {/* In full, like a sent turn: a queued message is read before it is sent. */}
            {props.previewText ? (
              <QueuedMessageText text={props.previewText} environmentId={props.environmentId} />
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="flex max-w-full flex-wrap items-center justify-end gap-x-0.5 gap-y-1 pe-1 text-xs text-muted-foreground">
        {props.message ? (
          <span className="me-1 flex items-center gap-2 px-1 opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/queued:opacity-100">
            {scheduledTaskId ? (
              <InlineButton
                tone="muted"
                render={
                  <Link
                    to="/settings/scheduled-tasks"
                    search={{ environmentId: props.environmentId, taskId: scheduledTaskId }}
                  />
                }
              >
                <T>Open automation</T>
              </InlineButton>
            ) : null}
            <TimelineRowTimestamp
              createdAt={DateTime.formatIso(props.message.createdAt)}
              timestampFormat={props.timestampFormat}
              alwaysVisible
            />
          </span>
        ) : null}
        {props.children}
      </div>
    </>
  );
}
