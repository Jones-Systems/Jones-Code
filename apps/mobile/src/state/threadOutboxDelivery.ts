import { retainAcceptedDispatcherRequest } from "../jones/mobileOrchestrator/dispatcherRecoveryStore";
import { dispatcherWaitReason } from "../jones/mobileOrchestrator/dispatcherAvailability";
import { setBackgroundUse } from "@t3tools/client-runtime/connection";
import { isBackgroundWorkRefusal } from "@t3tools/client-runtime/state/thread-execution";
import {
  type DispatcherOutboxFallbacks,
  mayRerouteDispatcherRequest,
  retargetDispatcherRequest,
} from "../jones/mobileOrchestrator/dispatcherOutboxFailover";
import { revalidateDispatcherPreamble } from "../jones/mobileOrchestrator/dispatcherPreamble";
import {
  queuedOrchestratorDraft,
  orchestratorRecoveryDraftKey,
} from "../jones/mobileOrchestrator/draft";
import {
  reconcileOrchestratorDraftSubmissions,
  recoverRejectedOrchestratorRequest,
} from "../jones/mobileOrchestrator/draftSubmission";
import { moveDeletedThreadMessageToDraft } from "../jones/outboxDurability/deletedThreadMessage";
import { recoverThreadDrafts, releaseThreadDraft } from "../jones/outboxDurability/draftHandoff";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  readPreparedThreadTurnDeliveryEvidence,
  threadTurnDeliveryStatus,
} from "@t3tools/client-runtime/jones/deliveryEvidence";
import {
  deriveThreadTitleSeed,
  type PreparedThreadTurn,
  type StartThreadTurnInput,
} from "@t3tools/client-runtime/operations";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { skillReloadRefresh } from "@t3tools/client-runtime/providerSkills";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  type AtomCommand,
  type AtomCommandResult,
  awaitAtomResult,
  reportAtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { threadFamilyRead, type ThreadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { currentThreadGroup } from "@t3tools/client-runtime/state/thread-groups";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, MessageId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
} from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, getMessages, msg, select } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import {
  automaticAccountHoldReason,
  automaticAccountWorkspaceError,
  preparedUsesAutomaticAccounts,
} from "../jones/accountRouting/outbox";
import { canUseAutomaticAccounts } from "../jones/accountRouting/selection";
import { legacyQueuedThreadMessageAccepted } from "../jones/threadConfiguration/legacyOutbox";
import {
  acceptedQueuedThreadDelivery,
  canRestoreQueuedThreadMessage,
  observeQueuedThreadDelivery,
  queuedThreadContentChanged,
  queuedThreadDeliveryEvidence,
  queuedThreadDeliveryStatus,
  queuedThreadProvenTarget,
  queuedThreadRecoveryCreation,
  withIssuedQueuedThreadTurn,
} from "../jones/threadConfiguration/outboxDelivery";
import {
  outboxSelectionRestoreSettings,
  retainComposerModelSelectionSnapshot,
  trackComposerModelSelectionInteractions,
} from "../jones/threadConfiguration/outboxSelection";
import { buildQueuedThreadCreationStartTurnInput } from "../jones/threadConfiguration/queuedCreation";
import { buildQueuedFollowUpStartTurnInput } from "../jones/threadConfiguration/queuedFollowUp";
import { prepareTurnAttachments } from "../lib/attachmentUpload";
import { changeRequestTermKind } from "../lib/changeRequestTerm";
import type { DraftComposerAttachment } from "../lib/composerImages";
import { createDebugLogger } from "../lib/debugLog";
import {
  describeUnavailableModelSelection,
  isModelSelectionUnavailable,
} from "../lib/modelOptions";
import { scopedThreadKey } from "../lib/scopedEntities";
import {
  retainAcknowledgedThreadMessage,
  forgetAcknowledgedThreadMessage,
} from "./acknowledged-thread-messages";
import { appAtomRegistry } from "./atom-registry";
import { restoredNewTaskDraftKey } from "./new-task-draft-key";
import {
  clearPendingThreadCreationOutcome,
  launchingCreationIds,
  pendingThreadCreationOutcomesAtom,
  recordPendingThreadCreationOutcome,
} from "./pending-thread-creation";
import { orchestrationEnvironment } from "./orchestration";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { environmentProjects } from "./projects";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { uploadComposerAttachmentShared } from "./composer-attachment-uploads";
import { gitEnvironment } from "./git";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";
import {
  confirmThreadOutboxMessageQueued,
  modifyThreadOutboxMessage,
  threadOutboxManager,
  threadOutboxRevision,
  updateThreadOutboxMessage,
} from "./thread-outbox";
import { ThreadOutboxManagerError } from "./thread-outbox-manager";
import { removeThreadOutboxMessage } from "./thread-outbox-removal";
import {
  isQueuedThreadCreationSendable,
  resolveThreadOutboxDeliveryAction,
  resolveThreadOutboxDispatchStep,
  resolveThreadOutboxFailureAction,
  resolveQueuedThreadSettings,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
  type QueuedThreadCreation,
  type QueuedThreadMessage,
  type ThreadOutboxCommandStage,
  type ThreadOutboxFailureAction,
} from "./thread-outbox-model";
import {
  environmentThreadDetails,
  environmentThreadShells,
  observeMobileAutomaticLaunch,
  threadEnvironment,
  threadFamilies,
} from "./threads";
import {
  appendComposerDraftAttachments,
  raiseLastPictureNumber,
  clearComposerDraft,
  cloudOutboxArchiveFencesAtom,
  composerDraftsAtom,
  finishOrchestratorSubmission,
  flushComposerDrafts,
  type ComposerDraft,
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  replaceComposerDraftAttachments,
  removeDeliveredCloudQueuedMessage,
  undoComposerDraftMerge,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";
import {
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
  retryingQueuedMessageIdsAtom,
  threadOutboxShellStatusesAtom,
} from "./use-thread-outbox";
import { clearThreadComposerError, setThreadComposerError } from "./thread-composer-error";
import { workspaceConnections } from "./workspace";

export { buildQueuedThreadCreationStartTurnInput };

const threadOutboxDebug = createDebugLogger("thread-outbox");

function isRpcClientDecodeDefect(error: unknown): boolean {
  if (
    typeof error !== "object" ||
    error === null ||
    !("_tag" in error) ||
    error._tag !== "RpcClientError"
  ) {
    return false;
  }
  const reason: unknown = (error as { readonly reason?: unknown }).reason;
  return (
    typeof reason === "object" &&
    reason !== null &&
    "_tag" in reason &&
    reason._tag === "RpcClientDefect"
  );
}

function isOrdinaryThreadOutboxTransportFailure(error: unknown): boolean {
  return shouldRetryThreadOutboxDelivery(error) && !isRpcClientDecodeDefect(error);
}

function logThreadOutboxDeliveryFailure(input: {
  readonly stage: ThreadOutboxCommandStage;
  readonly error: unknown;
  readonly interrupted: boolean;
  readonly context: Record<string, unknown>;
}): ThreadOutboxFailureAction {
  const action = resolveThreadOutboxFailureAction({
    stage: input.stage,
    error: input.error,
    interrupted: input.interrupted,
  });
  const details = { ...input.context, stage: input.stage, action };
  if (action === "retry" && !isRpcClientDecodeDefect(input.error)) {
    threadOutboxDebug.log("queued message delivery failed", details);
  } else {
    console.warn("[thread-outbox] queued message delivery failed", details);
  }
  return action;
}

function logThreadOutboxUploadFailure(queuedMessage: QueuedThreadMessage, error: unknown): void {
  const context = {
    environmentId: queuedMessage.environmentId,
    threadId: queuedMessage.threadId,
    messageId: queuedMessage.messageId,
  };
  if (isOrdinaryThreadOutboxTransportFailure(error)) {
    threadOutboxDebug.log("attachment upload failed; retrying", { ...context, error });
  } else {
    console.warn("[thread-outbox] failed to upload attachments", { ...context, error });
  }
}

function setQueuedMessageRetrying(queuedMessageId: MessageId, retrying: boolean): void {
  const { [queuedMessageId]: current, ...others } = appAtomRegistry.get(
    retryingQueuedMessageIdsAtom,
  );
  if ((current === true) === retrying) return;
  appAtomRegistry.set(
    retryingQueuedMessageIdsAtom,
    retrying ? { ...others, [queuedMessageId]: true } : others,
  );
}

function beginDispatchingQueuedMessage(queuedMessageId: MessageId): void {
  appAtomRegistry.set(dispatchingQueuedMessageIdsAtom, {
    ...appAtomRegistry.get(dispatchingQueuedMessageIdsAtom),
    [queuedMessageId]: true,
  });
}

function finishDispatchingQueuedMessage(queuedMessageId: MessageId): void {
  launchingCreationIds.delete(queuedMessageId);
  const { [queuedMessageId]: _finished, ...others } = appAtomRegistry.get(
    dispatchingQueuedMessageIdsAtom,
  );
  appAtomRegistry.set(dispatchingQueuedMessageIdsAtom, others);
}

function findThread(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  message: QueuedThreadMessage,
): EnvironmentThreadShell | undefined {
  return threads.find(
    (candidate) =>
      candidate.environmentId === message.environmentId && candidate.id === message.threadId,
  );
}

function findCreationProject(
  projects: ReadonlyArray<EnvironmentProject>,
  message: QueuedThreadMessage,
): EnvironmentProject | undefined {
  return projects.find(
    (candidate) =>
      candidate.environmentId === message.environmentId &&
      candidate.id === message.creation?.projectId,
  );
}

function settingsCommandId(message: QueuedThreadMessage, setting: string): CommandId {
  return CommandId.make(`${message.commandId}:${setting}`);
}

/** Outbox or draft storage refused a step; the step decides what that means for the message. */
class ThreadOutboxStorageError extends Schema.TaggedError<ThreadOutboxStorageError>()(
  "ThreadOutboxStorageError",
  {
    operation: Schema.Literals([
      "forget-sign-out-snapshot",
      "persist-issued-request",
      "reroute-dispatcher-request",
      "refresh-dispatcher-preamble",
      "persist-delivery-evidence",
      "remove-delivered",
      "remove-unsendable",
      "hand-back-to-draft",
      "restore-to-draft",
      "undo-draft-merge",
      "load-drafts",
      "flush-drafts",
      "finalize-orchestrator-draft",
      "retain-dispatcher-recovery",
      "remove-recovered",
      "remove-restored",
    ]),
    messageId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Queued message ${this.messageId} could not ${this.operation.replaceAll("-", " ")}.`;
  }
}

const storage = <A>(
  operation: ThreadOutboxStorageError["operation"],
  messageId: MessageId,
  write: () => Promise<A>,
) =>
  Effect.tryPromise({
    try: write,
    catch: (cause) => new ThreadOutboxStorageError({ operation, messageId, cause }),
  });

/** The head was not handled; back off and try it again. */
export class DeliveryRetry extends Schema.TaggedError<DeliveryRetry>()("DeliveryRetry", {}) {}

const retryDelivery = Effect.fail(new DeliveryRetry());

const isEditingQueuedMessage = (messageId: MessageId): boolean =>
  appAtomRegistry.get(editingQueuedMessageIdsAtom)[messageId] === true;

const confirmQueued = (message: QueuedThreadMessage) =>
  Effect.promise(() => confirmThreadOutboxMessageQueued(message));

const abandoned = { status: "abandoned" } as const;

export const prepareQueuedMessageAttachments = Effect.fn("ThreadOutbox.prepareAttachments")(
  function* (queuedMessage: QueuedThreadMessage) {
    if (!(yield* confirmQueued(queuedMessage))) return abandoned;
    if (!readEnvironmentScope(queuedMessage.environmentId, AuthOrchestrationOperateScope)) {
      return abandoned;
    }
    const revision = threadOutboxRevision(queuedMessage.messageId);
    if (!isQueuedMessagePayloadCurrent(queuedMessage, revision)) return abandoned;
    let persistedMessage = queuedMessage;
    let deliveryRevision = revision;
    const result = yield* prepareTurnAttachments({
      environmentId: queuedMessage.environmentId,
      attachments: queuedMessage.attachments,
      supportsImageUploads: true,
      uploadAttachment: (attachment) =>
        uploadComposerAttachmentShared(queuedMessage.environmentId, attachment),
      persistUploadedReferences: Effect.fn("ThreadOutbox.persistUploadedReferences")(function* (
        draftAttachments: ReadonlyArray<DraftComposerAttachment>,
      ) {
        if (isEditingQueuedMessage(queuedMessage.messageId)) return "abandon" as const;
        const updatedMessage = { ...queuedMessage, attachments: draftAttachments };
        if (!(yield* Effect.promise(() => updateThreadOutboxMessage(updatedMessage, revision)))) {
          return "abandon" as const;
        }
        persistedMessage = updatedMessage;
        deliveryRevision = revision + 1;
        return "persisted" as const;
      }),
    });
    if (
      result.status === "abandoned" ||
      !isQueuedMessagePayloadCurrent(persistedMessage, deliveryRevision)
    ) {
      return abandoned;
    }
    return { status: "ready", prepared: result, persistedMessage, deliveryRevision } as const;
  },
);

function isQueuedMessagePayloadCurrent(
  message: QueuedThreadMessage,
  expectedRevision: number,
): boolean {
  return (
    threadOutboxRevision(message.messageId) === expectedRevision &&
    currentQueuedMessage(message) === message
  );
}

function currentQueuedMessage(message: QueuedThreadMessage): QueuedThreadMessage | undefined {
  const messages = appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom);
  return messages[scopedThreadKey(message.environmentId, message.threadId)]?.find(
    (candidate) => candidate.messageId === message.messageId,
  );
}

const forgetCloudQueuedMessage = (queuedMessage: QueuedThreadMessage) =>
  storage("forget-sign-out-snapshot", queuedMessage.messageId, () =>
    removeDeliveredCloudQueuedMessage(queuedMessage),
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("[thread-outbox] could not update sign-out snapshot after delivery", {
        messageId: queuedMessage.messageId,
        error: error.cause,
      }),
    ),
  );

export const completeQueuedMessageDelivery = Effect.fn("ThreadOutbox.completeDelivery")(function* (
  queuedMessage: QueuedThreadMessage,
  deliveryRevision: number,
  sequence?: number,
  canComplete: () => boolean = () => true,
) {
  if (!canComplete()) return "failed" as const;
  clearThreadComposerError(
    queuedMessage.fromOrchestrator
      ? queuedOrchestratorDraft(queuedMessage).key
      : scopedThreadKey(queuedMessage.environmentId, queuedMessage.threadId),
    queuedMessage.messageId,
  );
  yield* forgetCloudQueuedMessage(queuedMessage);
  // Editors can acquire entries during startTurn without bumping revisions; CAS alone would lose unsaved edits.
  if (!canComplete()) return "failed" as const;
  if (
    isEditingQueuedMessage(queuedMessage.messageId) ||
    queuedThreadContentChanged(queuedMessage)
  ) {
    return "edited" as const;
  }
  if (queuedMessage.fromOrchestrator) {
    const saved = yield* storage("retain-dispatcher-recovery", queuedMessage.messageId, () =>
      retainAcceptedDispatcherRequest(queuedMessage),
    ).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning(
          "[thread-outbox] could not retain the accepted dispatcher request",
          error,
        ).pipe(Effect.as(false)),
      ),
    );
    if (!saved || !canComplete()) return "failed" as const;
  }
  retainAcknowledgedThreadMessage(
    sequence === undefined ? queuedMessage : { ...queuedMessage, sequence },
  );
  const removed = yield* storage("remove-delivered", queuedMessage.messageId, () =>
    removeThreadOutboxMessage(
      queuedMessage,
      deliveryRevision,
      () => canComplete() && !isEditingQueuedMessage(queuedMessage.messageId),
    ),
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("[thread-outbox] failed to remove delivered queued message", {
        environmentId: queuedMessage.environmentId,
        threadId: queuedMessage.threadId,
        messageId: queuedMessage.messageId,
        error: error.cause,
      }).pipe(Effect.as(null)),
    ),
  );
  if (removed === true) return "removed" as const;
  forgetAcknowledgedThreadMessage(queuedMessage);
  if (removed === null) return "failed" as const;
  threadOutboxDebug.log("delivered message was edited before cleanup", {
    environmentId: queuedMessage.environmentId,
    threadId: queuedMessage.threadId,
    messageId: queuedMessage.messageId,
  });
  return "edited" as const;
});

export const queuedMessageThreadExists = Effect.fn("ThreadOutbox.threadExists")(function* (
  queuedMessage: QueuedThreadMessage,
) {
  const threads = yield* awaitAtomResult(
    appAtomRegistry,
    orchestrationEnvironment.threadLinkMetadata({
      environmentId: queuedMessage.environmentId,
      input: { threadIds: [queuedMessage.threadId] },
    }),
    { refresh: true },
  ).pipe(Effect.catch(() => retryDelivery));
  return threads[queuedMessage.threadId] !== undefined;
});

/** Hands edits made after issuance back to the composer before dropping their queued copy. */
export const recoverEditedCreationAfterDelivery = Effect.fn("ThreadOutbox.recoverEditedCreation")(
  function* (queuedMessage: QueuedThreadMessage) {
    const kept = currentQueuedMessage(queuedMessage);
    if (!kept || isEditingQueuedMessage(kept.messageId)) return;
    const keptRevision = threadOutboxRevision(kept.messageId);
    const draftKey = scopedThreadKey(
      kept.environmentId,
      queuedThreadProvenTarget(kept) ?? kept.threadId,
    );
    const releaseSelectionTracking = trackComposerModelSelectionInteractions(draftKey);
    const handedBack = yield* Effect.gen(function* () {
      yield* storage("load-drafts", kept.messageId, () => waitForComposerDraftsLoaded());
      if (isEditingQueuedMessage(kept.messageId)) return "edited" as const;
      if (!isQueuedMessagePayloadCurrent(kept, keptRevision)) return "changed" as const;
      const originalDraft = getComposerDraftSnapshot(draftKey);
      // Merge before removal to retain file ownership; allow overflow and let send guards require trimming.
      yield* storage("hand-back-to-draft", kept.messageId, () =>
        mergeComposerDraftContent(draftKey, {
          text: kept.text,
          context: kept.context,
          attachments: [],
          // Raised below, once the pictures with lower numbers are back.
          lastPictureNumber: 0,
        }),
      );
      if (isEditingQueuedMessage(kept.messageId)) return "edited" as const;
      if (!isQueuedMessagePayloadCurrent(kept, keptRevision)) return "changed" as const;
      const existingAttachmentIds = new Set(
        getComposerDraftSnapshot(draftKey).attachments.map((attachment) => attachment.id),
      );
      appendComposerDraftAttachments(
        draftKey,
        kept.attachments.filter((attachment) => !existingAttachmentIds.has(attachment.id)),
        { restore: true },
      );
      raiseLastPictureNumber(draftKey, kept.context?.lastPictureNumber);
      const currentDraft = getComposerDraftSnapshot(draftKey);
      updateComposerDraftSettings(draftKey, {
        ...outboxSelectionRestoreSettings(kept, draftKey, originalDraft, currentDraft),
        ...(kept.runtimeMode !== undefined && currentDraft.runtimeMode === originalDraft.runtimeMode
          ? { runtimeMode: kept.runtimeMode }
          : {}),
        ...(kept.interactionMode !== undefined &&
        currentDraft.interactionMode === originalDraft.interactionMode
          ? { interactionMode: kept.interactionMode }
          : {}),
      });
      // Flush before removal: append only schedules persistence, leaving the queue as the sole durable copy.
      yield* storage("flush-drafts", kept.messageId, () => flushComposerDrafts());
      return "handed-back" as const;
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "[thread-outbox] could not hand an edited pending task to the composer",
          error.cause,
        ).pipe(Effect.as("failed" as const)),
      ),
      Effect.ensuring(Effect.sync(releaseSelectionTracking)),
    );
    if (handedBack === "edited") return;
    if (handedBack !== "handed-back") return yield* retryDelivery;
    if (isEditingQueuedMessage(kept.messageId)) return;
    const removed = yield* storage("remove-recovered", kept.messageId, () =>
      removeThreadOutboxMessage(kept, keptRevision, () => !isEditingQueuedMessage(kept.messageId)),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "[thread-outbox] could not remove recovered pending task",
          error.cause,
        ).pipe(Effect.as(false)),
      ),
    );
    if (!removed) return yield* retryDelivery;
  },
);

/**
 * Hands an undeliverable message back to its draft with the reason. "blocked" means the draft
 * cannot take it yet (attachment cap); "deferred" means an editor or newer write owns it.
 */
export const restoreRejectedQueuedMessage = Effect.fn("ThreadOutbox.restoreRejectedMessage")(
  function* (queuedMessage: QueuedThreadMessage, message: string, blockedByBackgroundWork = false) {
    const draftKey = recoveryDraftKey(queuedMessage);
    const errorKey = queuedMessage.fromOrchestrator
      ? draftKey
      : scopedThreadKey(
          queuedMessage.environmentId,
          queuedThreadProvenTarget(queuedMessage) ?? queuedMessage.threadId,
        );
    const creation = queuedThreadRecoveryCreation(queuedMessage);
    const editing = () => isEditingQueuedMessage(queuedMessage.messageId);
    const canRestore = () =>
      canRestoreQueuedThreadMessage(queuedMessage) && recoveryDraftKey(queuedMessage) === draftKey;
    const canTransfer = () => canRestore() && !editing();
    const releaseSelectionTracking = trackComposerModelSelectionInteractions(draftKey);
    // Until the queue drops the message, a failure undoes the merge, keeping concurrent edits.
    let rollback: { readonly snapshot: ComposerDraft; readonly merged: ComposerDraft } | null =
      null;
    const undo = (snapshot: ComposerDraft, merged: ComposerDraft) =>
      storage("undo-draft-merge", queuedMessage.messageId, () =>
        undoComposerDraftMerge(draftKey, snapshot, merged),
      );
    return yield* Effect.gen(function* () {
      const m = yield* Effect.promise(() => getMessages());
      if (!canTransfer() || !(yield* confirmQueued(queuedMessage)) || !canTransfer()) {
        return "deferred" as const;
      }
      const revision = threadOutboxRevision(queuedMessage.messageId);
      if (queuedMessage.restoreToDraft === false) {
        const removed = yield* storage("remove-unsendable", queuedMessage.messageId, () =>
          removeThreadOutboxMessage(queuedMessage, revision, canTransfer),
        );
        if (!removed) return "deferred" as const;
        setThreadComposerError(errorKey, message, queuedMessage.messageId, blockedByBackgroundWork);
        return "restored" as const;
      }
      yield* storage("load-drafts", queuedMessage.messageId, () => waitForComposerDraftsLoaded());
      if (!canTransfer() || !isQueuedMessagePayloadCurrent(queuedMessage, revision)) {
        return "deferred" as const;
      }
      const originalDraft = getComposerDraftSnapshot(draftKey);
      if (queuedMessage.fromOrchestrator && originalDraft.orchestratorSubmission) {
        return "retry" as const;
      }
      const existingAttachmentIds = new Set(
        originalDraft.attachments.map((attachment) => attachment.id),
      );
      const addedAttachmentCount = queuedMessage.attachments.filter(
        (attachment) => !existingAttachmentIds.has(attachment.id),
      ).length;
      if (existingAttachmentIds.size + addedAttachmentCount > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        setThreadComposerError(
          errorKey,
          m(
            msg`Remove attachments from the draft before restoring this message. Messages can contain at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments.`,
          ),
          queuedMessage.messageId,
        );
        return "blocked" as const;
      }
      if (queuedMessage.fromOrchestrator) {
        recoverRejectedOrchestratorRequest(queuedMessage, message);
        yield* storage("flush-drafts", queuedMessage.messageId, () => flushComposerDrafts());
        if (!canTransfer()) return "deferred" as const;
        const removed = yield* storage("remove-restored", queuedMessage.messageId, () =>
          removeThreadOutboxMessage(queuedMessage, revision, canTransfer),
        );
        if (!removed) return "deferred" as const;
        setThreadComposerError(errorKey, message, queuedMessage.messageId);
        return "restored" as const;
      }

      const withdraw = (merged: ComposerDraft) =>
        Effect.sync(() => clearThreadComposerError(errorKey, queuedMessage.messageId)).pipe(
          Effect.andThen(undo(originalDraft, merged)),
          Effect.as("deferred" as const),
        );
      if (!creation) {
        setThreadComposerError(errorKey, message, queuedMessage.messageId, blockedByBackgroundWork);
      }
      let mergedDraft = originalDraft;
      stampRecoveryDraftProject(queuedMessage, draftKey);
      yield* storage("restore-to-draft", queuedMessage.messageId, () =>
        mergeComposerDraftContent(
          draftKey,
          {
            text: queuedMessage.text,
            context: queuedMessage.context,
            attachments: queuedMessage.attachments,
          },
          {
            onMerged: (draft) => {
              mergedDraft = retainComposerModelSelectionSnapshot(draft, originalDraft);
              rollback = { snapshot: originalDraft, merged: mergedDraft };
            },
          },
        ),
      );
      if (!canTransfer() || !isQueuedMessagePayloadCurrent(queuedMessage, revision)) {
        return yield* withdraw(mergedDraft);
      }
      const currentDraft = getComposerDraftSnapshot(draftKey);
      const selectionSettings = outboxSelectionRestoreSettings(
        creation ? { ...queuedMessage, modelSelectionExplicit: true } : queuedMessage,
        draftKey,
        originalDraft,
        currentDraft,
      );
      const settings = {
        ...(queuedMessage.accountRouting === undefined
          ? selectionSettings
          : creation &&
              selectionSettings.modelSelection &&
              currentDraft.automaticAccountModel === undefined
            ? { automaticAccountModel: selectionSettings.modelSelection }
            : {}),
        ...(queuedMessage.runtimeMode && currentDraft.runtimeMode === mergedDraft.runtimeMode
          ? { runtimeMode: queuedMessage.runtimeMode }
          : {}),
        ...(queuedMessage.interactionMode &&
        currentDraft.interactionMode === mergedDraft.interactionMode
          ? { interactionMode: queuedMessage.interactionMode }
          : {}),
        ...(queuedMessage.freshContext && currentDraft.freshContext === mergedDraft.freshContext
          ? { freshContext: true }
          : {}),
        ...(creation && currentDraft.workspaceSelection === mergedDraft.workspaceSelection
          ? {
              workspaceSelection: {
                mode: creation.workspaceMode,
                branch: creation.branch,
                worktreePath: creation.worktreePath,
                pullRequestReference: creation.pullRequestReference,
                ...(creation.startFromOrigin !== undefined
                  ? { startFromOrigin: creation.startFromOrigin }
                  : {}),
                ...(creation.repositories !== undefined
                  ? { repositories: creation.repositories }
                  : {}),
              },
            }
          : {}),
      };
      const restoredDraft = updateComposerDraftSettings(draftKey, settings);
      // Use the pick returned by the publish; the composer clones it and can publish a newer pick synchronously.
      const rollbackDraft = retainComposerModelSelectionSnapshot(
        {
          ...mergedDraft,
          ...settings,
          modelSelection:
            "modelSelection" in settings
              ? restoredDraft.modelSelection
              : mergedDraft.modelSelection,
        },
        "modelSelection" in settings || "automaticAccountModel" in settings
          ? restoredDraft
          : originalDraft,
      );
      rollback = { snapshot: originalDraft, merged: rollbackDraft };
      yield* storage("flush-drafts", queuedMessage.messageId, () => flushComposerDrafts());
      if (!canTransfer() || !(yield* confirmQueued(queuedMessage)) || !canTransfer()) {
        return yield* withdraw(rollbackDraft);
      }
      const removed = yield* storage("remove-restored", queuedMessage.messageId, () =>
        removeThreadOutboxMessage(queuedMessage, revision, canTransfer),
      );
      if (!removed) return yield* withdraw(rollbackDraft);
      // After queue removal, the draft owns content and must never roll back.
      rollback = null;
      if (queuedMessage.creation) {
        if (creation) clearThreadComposerError(errorKey, queuedMessage.messageId);
        recordPendingThreadCreationOutcome({
          kind: "failed",
          message: queuedMessage,
          reason: message,
        });
      }
      return "restored" as const;
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const m = yield* Effect.promise(() => getMessages());
          const pending: typeof rollback = rollback;
          if (pending !== null) {
            yield* undo(pending.snapshot, pending.merged).pipe(
              Effect.catch((undoError) =>
                Effect.logWarning(
                  "[thread-outbox] failed to persist a recovery rollback",
                  undoError.cause,
                ),
              ),
            );
          }
          if (!canRestore()) {
            clearThreadComposerError(errorKey, queuedMessage.messageId);
            return "deferred" as const;
          }
          yield* Effect.logWarning(
            "[thread-outbox] failed to restore an undeliverable message",
            error.cause,
          );
          setThreadComposerError(
            errorKey,
            errorDisplayMessage(error.cause, m) ??
              m(msg("The unsent message could not be restored.")),
            queuedMessage.messageId,
          );
          return "retry" as const;
        }),
      ),
      Effect.ensuring(Effect.sync(releaseSelectionTracking)),
    );
  },
);

/** Derive keys from message ids so failed recovery retries reuse the same draft. */
function recoveryDraftKey(queuedMessage: QueuedThreadMessage): string {
  if (queuedMessage.fromOrchestrator) return queuedOrchestratorDraft(queuedMessage).key;
  return queuedThreadRecoveryCreation(queuedMessage)
    ? restoredNewTaskDraftKey(queuedMessage.messageId)
    : scopedThreadKey(
        queuedMessage.environmentId,
        queuedThreadProvenTarget(queuedMessage) ?? queuedMessage.threadId,
      );
}

function stampRecoveryDraftProject(queuedMessage: QueuedThreadMessage, draftKey: string): void {
  const creation = queuedThreadRecoveryCreation(queuedMessage);
  if (!creation) {
    return;
  }
  updateComposerDraftSettings(draftKey, {
    project: {
      environmentId: queuedMessage.environmentId,
      projectId: creation.projectId,
      createdAt: queuedMessage.createdAt,
    },
    ...(creation.group ? { group: creation.group } : {}),
  });
}

const preserveUploadedAttachmentsForEditor = Effect.fn(
  "ThreadOutbox.preserveUploadedAttachmentsForEditor",
)(function* (originalMessage: QueuedThreadMessage, uploadedMessage: QueuedThreadMessage) {
  if (!originalMessage.creation) return;
  const draftKey = `pending-task:${originalMessage.messageId}`;
  const draft = getComposerDraftSnapshot(draftKey);
  const uploadedById = new Map(
    uploadedMessage.attachments.map((attachment) => [attachment.id, attachment] as const),
  );
  let changed = false;
  const nextAttachments = draft.attachments.map((attachment) => {
    const uploaded = uploadedById.get(attachment.id);
    if (
      !uploaded?.uploadedAttachmentId ||
      uploaded.uploadEnvironmentId !== originalMessage.environmentId ||
      (attachment.uploadedAttachmentId === uploaded.uploadedAttachmentId &&
        attachment.uploadEnvironmentId === uploaded.uploadEnvironmentId)
    ) {
      return attachment;
    }
    changed = true;
    return {
      ...attachment,
      uploadedAttachmentId: uploaded.uploadedAttachmentId,
      uploadEnvironmentId: uploaded.uploadEnvironmentId,
    };
  });
  if (!changed) return;
  replaceComposerDraftAttachments(draftKey, nextAttachments);
  yield* Effect.promise(() => flushComposerDrafts());
});

// Everything delivery decides from. Each queued environment's session is read
// here so a granted or revoked operate scope wakes delivery.

function readDeliveryInputs(
  get: Atom.AtomContext,
  dispatcherFallbacksAtom: Atom.Atom<DispatcherOutboxFallbacks | null> | undefined,
) {
  const connectedEnvironments = get(workspaceConnections.environmentsAtom);
  const operableEnvironments = new Set<EnvironmentId>();
  for (const { environmentId } of connectedEnvironments) {
    if (
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      )
    ) {
      operableEnvironments.add(environmentId);
    }
  }
  const queuedMessagesByThreadKey = get(threadOutboxManager.queuedMessagesByThreadKeyAtom);
  const offline = new Set(
    connectedEnvironments
      .filter(
        ({ isEnabled, connectionState }) =>
          isEnabled && (connectionState === "offline" || connectionState === "reconnecting"),
      )
      .map(({ environmentId }) => environmentId),
  );
  const dispatcherFallbacks =
    dispatcherFallbacksAtom &&
    Object.values(queuedMessagesByThreadKey).some(
      ([head]) => head && offline.has(head.environmentId) && mayRerouteDispatcherRequest(head),
    )
      ? get(dispatcherFallbacksAtom)
      : null;
  const legacyStates = new Map<MessageId, ReturnType<typeof getLegacyThreadState>>();
  function getLegacyThreadState(message: QueuedThreadMessage) {
    return get(
      environmentThreadDetails.stateAtom({
        environmentId: message.environmentId,
        threadId: message.threadId,
      }),
    );
  }
  for (const messages of Object.values(queuedMessagesByThreadKey)) {
    const message = messages[0];
    if (
      message !== undefined &&
      message.issuance === undefined &&
      message.creation === undefined &&
      operableEnvironments.has(message.environmentId) &&
      connectedEnvironments.some(
        (environment) =>
          environment.environmentId === message.environmentId &&
          environment.connectionState === "connected",
      )
    ) {
      legacyStates.set(message.messageId, getLegacyThreadState(message));
    }
  }
  return {
    cloudOutboxArchiveFences: get(cloudOutboxArchiveFencesAtom),
    editingQueuedMessageIds: get(editingQueuedMessageIdsAtom),
    queuedMessagesByThreadKey,
    legacyStates,
    shellStatuses: get(threadOutboxShellStatusesAtom),
    threads: get(environmentThreadShells.threadShellsAtom),
    projects: get(environmentProjects.projectsAtom),
    serverConfigs: get(environmentServerConfigsAtom),
    connectedEnvironments,
    operableEnvironments,
    offline,
    dispatcherFallbacks,
  };
}

// Read through the shell atom, not once: the shell often lands before the
// outcome is recorded, and that entry must still be collected when it does.
const settledCreationOutcomeKeysAtom = Atom.make((get): ReadonlyArray<string> => {
  const outcomes = get(pendingThreadCreationOutcomesAtom);
  const threads = get(environmentThreadShells.threadShellsAtom);
  return Object.entries(outcomes).flatMap(([threadKey, outcome]) =>
    outcome.kind === "delivered" &&
    threads.some(
      (thread) =>
        scopedThreadKey(thread.environmentId, thread.id) === threadKey &&
        (thread.latestRun !== null ||
          thread.runtime?.status === "failed" ||
          thread.runtime?.status === "cancelled" ||
          thread.runtime?.status === "interrupted"),
    )
      ? [threadKey]
      : [],
  );
}).pipe(Atom.withLabel("mobile:thread-outbox:settled-creation-outcomes"));

const deliveryCommand = <W, A, E>(
  command: AtomCommand<W, A, E>,
  input: W,
): Effect.Effect<AtomCommandResult<A, E>> =>
  command.run(appAtomRegistry, input).pipe(
    Effect.exit,
    Effect.map((exit) => {
      const result = AsyncResult.fromExit(exit);
      reportAtomCommandResult(result, { label: command.label, reportFailure: false });
      return result;
    }),
  );

function reportCommandFailure(
  queuedMessage: QueuedThreadMessage,
  commandResult: AtomCommandResult<unknown, unknown>,
  stage: ThreadOutboxCommandStage,
  m: M,
): {
  readonly action: "retry" | "restore";
  readonly message: string;
  readonly blockedByBackgroundWork: boolean;
} | null {
  if (!AsyncResult.isFailure(commandResult)) {
    return null;
  }
  const error = Cause.squash(commandResult.cause);
  const action = logThreadOutboxDeliveryFailure({
    stage,
    error,
    interrupted: Cause.hasInterruptsOnly(commandResult.cause),
    context: {
      environmentId: queuedMessage.environmentId,
      threadId: queuedMessage.threadId,
      messageId: queuedMessage.messageId,
      cause: commandResult.cause,
    },
  });
  return {
    action,
    message: errorDisplayMessage(error, m) ?? m(msg("The message could not be sent.")),
    blockedByBackgroundWork: isBackgroundWorkRefusal(error),
  };
}

interface ThreadOutboxRetry {
  readonly attempt: number;
  readonly notBefore: number;
}

/** A thread's delivery fiber; `retiring` once interrupted, until the fiber has exited. */
interface ThreadFiber {
  readonly wake: Latch.Latch;
  fiber: Fiber.Fiber<never> | undefined;
  retiring: boolean;
}

/** What a thread's delivery fiber does next with the head of its queue. */
type ThreadDeliveryStep =
  /** Nothing to send until an input changes, or until `until` when a backoff is running. */
  | { readonly _tag: "Wait"; readonly until?: number }
  /** The head failed without a send; back off before trying it again. */
  | { readonly _tag: "Backoff"; readonly messageId: MessageId }
  | {
      readonly _tag: "Dispatch" | "Reroute";
      readonly messageId: MessageId;
      /** Succeeds once the message is handled (sent, removed or handed back). */
      readonly run: Effect.Effect<void, DeliveryRetry>;
    };

/**
 * Delivers queued thread messages, one fiber per thread so a slow send in one thread never
 * holds another. Each fiber sends its thread's head message in order, backs off after a
 * failure, and otherwise waits until an input changes (outbox, locks, shells, projects,
 * configs, connections, scopes).
 */
export function createThreadOutboxDelivery(
  dispatcherFallbacksAtom?: Atom.Atom<DispatcherOutboxFallbacks | null>,
): {
  readonly drain: () => void;
  readonly dispose: () => void;
} {
  const deliveryInputsAtom = Atom.make((get) =>
    readDeliveryInputs(get, dispatcherFallbacksAtom),
  ).pipe(Atom.withLabel("mobile:thread-outbox:delivery-inputs"));
  let disposed = false;
  const retries = new Map<MessageId, ThreadOutboxRetry>();
  let readyEnvironmentIds = new Set<EnvironmentId>();
  // Targets the shell may have left out hold their thread family until they leave the queue, so
  // the row stays readable through dispatch.
  const familyMounts = new Map<MessageId, () => void>();
  const blockedRecoveries = new Map<
    MessageId,
    { readonly message: QueuedThreadMessage; readonly unsubscribe: () => void }
  >();

  const retryNotBefore = (messageId: MessageId): number => retries.get(messageId)?.notBefore ?? 0;

  const scheduleRetry = (messageId: MessageId): void => {
    if (disposed) return;
    const attempt = (retries.get(messageId)?.attempt ?? 0) + 1;
    retries.set(messageId, {
      attempt,
      notBefore: Date.now() + threadOutboxRetryDelayMs(attempt),
    });
    setQueuedMessageRetrying(messageId, true);
  };

  const clearRetry = (messageId: MessageId): void => {
    if (!retries.delete(messageId)) return;
    setQueuedMessageRetrying(messageId, false);
  };

  // An over-cap draft blocks recovery until the user changes its attachments;
  // parking on the draft avoids hammering the restore with backoff retries.
  const restoreQueuedMessage = Effect.fn("ThreadOutbox.restoreQueuedMessage")(function* (
    queuedMessage: QueuedThreadMessage,
    message: string,
    blockedByBackgroundWork = false,
  ) {
    const result = yield* restoreRejectedQueuedMessage(
      queuedMessage,
      message,
      blockedByBackgroundWork,
    );
    if (result === "retry") return yield* retryDelivery;
    if (result !== "blocked" || disposed || blockedRecoveries.has(queuedMessage.messageId)) {
      return;
    }
    const draftKey = recoveryDraftKey(queuedMessage);
    const editorDraftKey = queuedMessage.creation
      ? `pending-task:${queuedMessage.messageId}`
      : null;
    const currentDrafts = appAtomRegistry.get(composerDraftsAtom);
    const blockedAttachments = currentDrafts[draftKey]?.attachments;
    const editorAttachments =
      editorDraftKey === null ? undefined : currentDrafts[editorDraftKey]?.attachments;
    const unsubscribe = appAtomRegistry.subscribe(composerDraftsAtom, (drafts) => {
      if (
        drafts[draftKey]?.attachments === blockedAttachments &&
        (editorDraftKey === null || drafts[editorDraftKey]?.attachments === editorAttachments)
      ) {
        return;
      }
      const active = blockedRecoveries.get(queuedMessage.messageId);
      if (!active) {
        return;
      }
      blockedRecoveries.delete(queuedMessage.messageId);
      active.unsubscribe();
      nameUnsentMessages();
      wakeThreads();
    });
    blockedRecoveries.set(queuedMessage.messageId, { message: queuedMessage, unsubscribe });
    nameUnsentMessages();
  });

  const autoRoutingSupported = (message: QueuedThreadMessage) => {
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(message.environmentId));
    return (
      canUseAutomaticAccounts(config) &&
      (message.creation?.workspaceMode !== "worktree" ||
        config?.environment.capabilities.accountAutoRoutingWorktree === true)
    );
  };
  const holdAutomaticLaunch = (message: QueuedThreadMessage, issued: boolean) =>
    setThreadComposerError(
      scopedThreadKey(message.environmentId, message.threadId),
      automaticAccountHoldReason(issued),
      message.messageId,
    );

  function canDeliverDispatcherMessage(message: QueuedThreadMessage): boolean {
    const { connectedEnvironments, operableEnvironments, serverConfigs, threads, shellStatuses } =
      appAtomRegistry.get(deliveryInputsAtom);
    const config = serverConfigs.get(message.environmentId);
    const thread = findThread(threads, message);
    return (
      dispatcherWaitReason({
        connected: connectedEnvironments.some(
          (environment) =>
            environment.environmentId === message.environmentId &&
            environment.connectionState === "connected",
        ),
        permitted: operableEnvironments.has(message.environmentId),
        config,
        thread: shellStatuses.get(message.environmentId) === "live" ? thread : undefined,
        selection: thread
          ? resolveQueuedThreadSettings(message, thread, config?.providers).modelSelection
          : null,
      }) === null
    );
  }

  function findDispatcherFallback(
    message: QueuedThreadMessage,
    {
      offline,
      dispatcherFallbacks,
      operableEnvironments,
      cloudOutboxArchiveFences,
    }: Atom.Type<typeof deliveryInputsAtom>,
  ) {
    if (
      !dispatcherFallbacks ||
      !offline.has(message.environmentId) ||
      !mayRerouteDispatcherRequest(message)
    )
      return;
    const { order, readyHosts } = dispatcherFallbacks;
    const origin = order.indexOf(message.environmentId);
    if (origin < 0) return;
    for (const environmentId of order.slice(origin + 1)) {
      const thread = readyHosts.get(environmentId);
      if (
        thread &&
        operableEnvironments.has(environmentId) &&
        !cloudOutboxArchiveFences.has(environmentId)
      )
        return thread;
    }
  }

  const deliverPreparedMessage = Effect.fn("ThreadOutbox.deliverPreparedMessage")(
    function* (
      queuedMessage: QueuedThreadMessage,
      revision: number,
      prepared?: PreparedThreadTurn,
    ) {
      const hasAccess = () =>
        readEnvironmentScope(queuedMessage.environmentId, AuthOrchestrationOperateScope);
      const canDispatch = () =>
        !disposed &&
        !appAtomRegistry.get(cloudOutboxArchiveFencesAtom).has(queuedMessage.environmentId) &&
        !isEditingQueuedMessage(queuedMessage.messageId) &&
        hasAccess();
      if (
        !canDispatch() ||
        !(yield* confirmQueued(queuedMessage)) ||
        !isQueuedMessagePayloadCurrent(queuedMessage, revision) ||
        !canDispatch()
      ) {
        return;
      }

      if (
        queuedMessage.fromOrchestrator &&
        queuedThreadDeliveryStatus(queuedMessage) !== "accepted" &&
        !canDeliverDispatcherMessage(queuedMessage)
      )
        return yield* retryDelivery;

      let message = queuedMessage;
      if (message.issuance?.state === "unissued" && prepared !== undefined) {
        if (
          message.fromOrchestrator &&
          (yield* Effect.promise(() => revalidateDispatcherPreamble(message))) !== message.text
        ) {
          // Reprepare from the current queue after this prerequisite changed.
          return;
        }
        if (message.accountRouting !== undefined && !autoRoutingSupported(message)) {
          holdAutomaticLaunch(message, false);
          return;
        }
        const issued = withIssuedQueuedThreadTurn(message, prepared);
        // The request, including its resolved attachments and workspace, is durable before the RPC starts.
        // Sign-out can acquire its fence while this write waits in the outbox queue.
        const persisted = yield* storage("persist-issued-request", message.messageId, () =>
          modifyThreadOutboxMessage(message.messageId, (current) =>
            current === message &&
            threadOutboxRevision(message.messageId) === revision &&
            canDispatch()
              ? issued
              : null,
          ),
        );
        const current = currentQueuedMessage(message);
        if (
          !persisted ||
          current?.issuance?.state !== "issued" ||
          current.issuance.prepared !== prepared
        )
          return;
        if (!(yield* confirmQueued(current)) || currentQueuedMessage(current) !== current) return;
        message = current;
      }
      const issuance = message.issuance;
      if (issuance?.state !== "issued" || !canDispatch()) return;

      let sequence: number | undefined;
      let acceptedLaunch: OrchestrationV2AppThread | undefined;
      let rejection: unknown;
      let evidence = queuedThreadDeliveryEvidence(message);
      if (
        (evidence === undefined || threadTurnDeliveryStatus(evidence) === "unknown") &&
        preparedUsesAutomaticAccounts(issuance.prepared) &&
        !autoRoutingSupported(message)
      ) {
        holdAutomaticLaunch(message, true);
        const observed = yield* deliveryCommand(observeMobileAutomaticLaunch, {
          environmentId: message.environmentId,
          input: issuance.prepared,
        });
        if (!AsyncResult.isSuccess(observed) || observed.value === undefined) {
          return yield* retryDelivery;
        }
        sequence = observed.value;
        evidence = acceptedQueuedThreadDelivery(message);
      }
      if (evidence === undefined || threadTurnDeliveryStatus(evidence) === "unknown") {
        if (message.fromOrchestrator && !canDeliverDispatcherMessage(message))
          return yield* retryDelivery;
        if (message.creation) launchingCreationIds.add(message.messageId);
        const result = yield* deliveryCommand(threadEnvironment.dispatchPreparedTurn, {
          environmentId: message.environmentId,
          input: issuance.prepared,
        });
        if (AsyncResult.isSuccess(result)) {
          sequence = result.value?.sequence;
          if (
            result.value &&
            "projection" in result.value &&
            result.value.threadId === message.threadId
          )
            acceptedLaunch = result.value.projection.thread;
          evidence = acceptedQueuedThreadDelivery(message);
        } else {
          rejection = Cause.squash(result.cause);
          evidence = readPreparedThreadTurnDeliveryEvidence(rejection, issuance.prepared);
          threadOutboxDebug.log("issued request response failed", {
            environmentId: message.environmentId,
            threadId: message.threadId,
            messageId: message.messageId,
            status: threadTurnDeliveryStatus(evidence),
          });
        }
      }

      // Fence stale recovery immediately, then persist the evidence on the current editor revision.
      observeQueuedThreadDelivery(message, evidence);
      const observed = evidence;
      const persisted = yield* storage("persist-delivery-evidence", message.messageId, () =>
        modifyThreadOutboxMessage(message.messageId, (current) =>
          current.issuance?.state === "issued" && current.issuance.prepared === issuance.prepared
            ? observeQueuedThreadDelivery(current, observed)
            : null,
        ),
      );
      const current = currentQueuedMessage(message);
      if (
        current?.issuance?.state !== "issued" ||
        current.issuance.prepared !== issuance.prepared
      ) {
        return;
      }
      if (!persisted) return yield* retryDelivery;
      const currentRevision = threadOutboxRevision(current.messageId);
      if (
        !(yield* confirmQueued(current)) ||
        !isQueuedMessagePayloadCurrent(current, currentRevision)
      )
        return;

      switch (queuedThreadDeliveryStatus(current)) {
        case "unknown":
          if (canDispatch()) return yield* retryDelivery;
          return;
        case "rejected": {
          if (!canDispatch()) return;
          const m = yield* Effect.promise(() => getMessages());
          return yield* restoreQueuedMessage(
            current,
            errorDisplayMessage(rejection, m) ??
              m(msg("The message was rejected. Edit it and send again.")),
            isBackgroundWorkRefusal(rejection),
          );
        }
        case "accepted":
          break;
      }

      if (current.creation !== undefined) {
        recordPendingThreadCreationOutcome({ kind: "delivered", message: current });
        if (preparedUsesAutomaticAccounts(issuance.prepared) && canDispatch()) {
          const thread =
            acceptedLaunch ??
            appAtomRegistry.get(
              environmentThreadShells.threadShellAtom({
                environmentId: current.environmentId,
                threadId: current.threadId,
              }),
            );
          const cwd = thread?.worktreePath ?? current.creation.projectCwd;
          const refresh = skillReloadRefresh({
            prompt: current.text,
            environmentId: current.environmentId,
            instanceId: thread?.providerInstanceId,
            cwd,
          });
          if (refresh)
            yield* deliveryCommand(serverEnvironment.refreshProviders, refresh).pipe(
              Effect.forkDetach,
            );
        }
      }
      const outcome = yield* completeQueuedMessageDelivery(current, currentRevision, sequence);
      if (outcome === "removed" || isEditingQueuedMessage(current.messageId)) return;
      if (outcome === "edited") {
        const edited = currentQueuedMessage(current);
        if (
          edited?.issuance?.state === "issued" &&
          edited.issuance.prepared === issuance.prepared &&
          queuedThreadContentChanged(edited)
        )
          return yield* recoverEditedCreationAfterDelivery(edited);
      }
      return yield* retryDelivery;
    },
    Effect.catchTags({
      ThreadOutboxStorageError: (error) =>
        Effect.logWarning(
          "[thread-outbox] could not persist or reconcile an issued request",
          error,
        ).pipe(Effect.andThen(retryDelivery)),
    }),
  );

  const prepareAndDeliverMessage = Effect.fn("ThreadOutbox.prepareAndDeliverMessage")(function* (
    message: QueuedThreadMessage,
    revision: number,
    input: StartThreadTurnInput,
  ) {
    if (
      disposed ||
      !readEnvironmentScope(message.environmentId, AuthOrchestrationOperateScope) ||
      isEditingQueuedMessage(message.messageId) ||
      !isQueuedMessagePayloadCurrent(message, revision)
    )
      return;
    if (message.accountRouting !== undefined && !autoRoutingSupported(message)) {
      holdAutomaticLaunch(message, false);
      return;
    }
    const result = yield* deliveryCommand(threadEnvironment.prepareTurn, {
      environmentId: message.environmentId,
      input,
    });
    if (AsyncResult.isFailure(result)) {
      if (!readEnvironmentScope(message.environmentId, AuthOrchestrationOperateScope)) return;
      if (message.accountRouting !== undefined && !autoRoutingSupported(message)) {
        holdAutomaticLaunch(message, false);
        return;
      }
      const m = yield* Effect.promise(() => getMessages());
      const failure = reportCommandFailure(message, result, "start-turn", m);
      if (failure?.action === "restore")
        return yield* restoreQueuedMessage(
          message,
          failure.message,
          failure.blockedByBackgroundWork,
        );
      return yield* retryDelivery;
    }
    return yield* deliverPreparedMessage(message, revision, result.value);
  });

  const prepareSendAttachments = Effect.fn("ThreadOutbox.prepareSendAttachments")(function* (
    queuedMessage: QueuedThreadMessage,
  ) {
    // A retiring fiber can stop waiting on the shared upload while the upload's other owners continue.
    const preparedExit = yield* Effect.exit(
      Effect.interruptible(prepareQueuedMessageAttachments(queuedMessage)),
    );
    if (Exit.isFailure(preparedExit)) {
      if (Cause.hasInterruptsOnly(preparedExit.cause)) return yield* Effect.interrupt;
      const m = yield* Effect.promise(() => getMessages());
      if (!readEnvironmentScope(queuedMessage.environmentId, AuthOrchestrationOperateScope)) return;
      const error = Cause.squash(preparedExit.cause);
      logThreadOutboxUploadFailure(queuedMessage, error);
      // oxlint-disable-next-line effecttsgo/instance-of-schema -- Keeps the established class-identity check across this upstream sync.
      if (error instanceof ThreadOutboxManagerError || shouldRetryThreadOutboxDelivery(error)) {
        return yield* retryDelivery;
      }
      yield* restoreQueuedMessage(
        queuedMessage,
        errorDisplayMessage(error, m) ?? m(msg("An attachment could not upload.")),
      );
      return;
    }
    if (preparedExit.value.status === "abandoned") return;
    const { persistedMessage, deliveryRevision } = preparedExit.value;
    if (isEditingQueuedMessage(queuedMessage.messageId)) {
      yield* preserveUploadedAttachmentsForEditor(queuedMessage, persistedMessage);
      return;
    }
    if (isQueuedMessagePayloadCurrent(persistedMessage, deliveryRevision))
      return preparedExit.value;
  });

  const sendQueuedMessage = Effect.fn("ThreadOutbox.sendQueuedMessage")(function* (
    queuedMessage: QueuedThreadMessage,
    thread: EnvironmentThreadShell,
  ) {
    const initialMessages = yield* Effect.promise(() => getMessages());
    const hasAccess = () =>
      readEnvironmentScope(queuedMessage.environmentId, AuthOrchestrationOperateScope);
    if (!hasAccess()) return;
    const serverConfig = appAtomRegistry.get(
      serverEnvironment.configValueAtom(queuedMessage.environmentId),
    );
    if (!serverConfig) return yield* retryDelivery;
    const settings = resolveQueuedThreadSettings(queuedMessage, thread, serverConfig.providers);
    if (queuedMessage.fromOrchestrator && !canDeliverDispatcherMessage(queuedMessage)) {
      return yield* retryDelivery;
    }
    if (isModelSelectionUnavailable(serverConfig, settings.modelSelection, thread.projectId)) {
      const { title, detail } = describeUnavailableModelSelection(
        serverConfig,
        settings.modelSelection,
        thread.projectId,
        initialMessages,
      );
      return yield* restoreQueuedMessage(queuedMessage, `${title}. ${detail}`);
    }
    // The server would refuse this mode in settings sync; stop before sending it.
    const runtimeModeDenial = managedRuntimeModeDenial(
      serverConfig.managedPolicy,
      settings.runtimeMode,
      initialMessages,
    );
    if (runtimeModeDenial !== undefined) {
      return yield* restoreQueuedMessage(queuedMessage, runtimeModeDenial);
    }

    if (settings.runtimeMode !== thread.runtimeMode) {
      if (!hasAccess()) return;
      const runtimeResult = yield* deliveryCommand(threadEnvironment.setRuntimeMode, {
        environmentId: queuedMessage.environmentId,
        input: {
          commandId: settingsCommandId(queuedMessage, "runtime-mode"),
          threadId: queuedMessage.threadId,
          runtimeMode: settings.runtimeMode,
          createdAt: queuedMessage.createdAt,
        },
      });
      if (AsyncResult.isFailure(runtimeResult)) {
        const m = yield* Effect.promise(() => getMessages());
        if (!hasAccess()) return;
        const failure = reportCommandFailure(queuedMessage, runtimeResult, "settings-sync", m);
        if (failure?.action === "restore") {
          return yield* restoreQueuedMessage(
            queuedMessage,
            failure.message,
            failure.blockedByBackgroundWork,
          );
        }
        return yield* retryDelivery;
      }
    }

    if (settings.interactionMode !== thread.interactionMode) {
      if (!hasAccess()) return;
      const interactionResult = yield* deliveryCommand(threadEnvironment.setInteractionMode, {
        environmentId: queuedMessage.environmentId,
        input: {
          commandId: settingsCommandId(queuedMessage, "interaction-mode"),
          threadId: queuedMessage.threadId,
          interactionMode: settings.interactionMode,
          createdAt: queuedMessage.createdAt,
        },
      });
      if (AsyncResult.isFailure(interactionResult)) {
        const m = yield* Effect.promise(() => getMessages());
        if (!hasAccess()) return;
        const failure = reportCommandFailure(queuedMessage, interactionResult, "settings-sync", m);
        if (failure?.action === "restore") {
          return yield* restoreQueuedMessage(queuedMessage, failure.message);
        }
        return yield* retryDelivery;
      }
    }

    if (!hasAccess()) return;
    const ready = yield* prepareSendAttachments(queuedMessage);
    if (ready === undefined || !hasAccess()) return;
    const { prepared, persistedMessage, deliveryRevision } = ready;
    const m = yield* Effect.promise(() => getMessages());
    const currentConfig = appAtomRegistry.get(
      serverEnvironment.configValueAtom(queuedMessage.environmentId),
    );
    if (!currentConfig) return yield* retryDelivery;
    const liveThread =
      findThread(appAtomRegistry.get(environmentThreadShells.threadShellsAtom), queuedMessage) ??
      thread;
    const sendSettings = resolveQueuedThreadSettings(
      persistedMessage,
      liveThread,
      currentConfig.providers,
    );
    if (persistedMessage.fromOrchestrator && !canDeliverDispatcherMessage(persistedMessage)) {
      return yield* retryDelivery;
    }
    if (isModelSelectionUnavailable(currentConfig, sendSettings.modelSelection, thread.projectId)) {
      const { title, detail } = describeUnavailableModelSelection(
        currentConfig,
        sendSettings.modelSelection,
        thread.projectId,
        m,
      );
      return yield* restoreQueuedMessage(persistedMessage, `${title}. ${detail}`);
    }
    if (persistedMessage.fromOrchestrator) {
      const text = yield* Effect.promise(() => revalidateDispatcherPreamble(persistedMessage));
      if (text !== persistedMessage.text) {
        if (!hasAccess() || isEditingQueuedMessage(persistedMessage.messageId)) return;
        if (text.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
          return yield* restoreQueuedMessage(
            persistedMessage,
            m(msg("This request is too long to send. Shorten it and try again.")),
          );
        }
        yield* storage("refresh-dispatcher-preamble", persistedMessage.messageId, () =>
          updateThreadOutboxMessage({ ...persistedMessage, text }, deliveryRevision),
        ).pipe(Effect.catch(() => retryDelivery));
        // The durable update wakes the worker with the new payload and revision.
        return;
      }
    }
    if (queuedMessage.compactBeforeSend === true) {
      if (!hasAccess()) return;
      // Queued, since steering a running turn with a compaction is rejected.
      const compactionResult = yield* deliveryCommand(threadEnvironment.startTurn, {
        environmentId: queuedMessage.environmentId,
        input: {
          commandId: settingsCommandId(queuedMessage, "compact"),
          creationSource: "mobile",
          threadId: queuedMessage.threadId,
          message: {
            messageId: MessageId.make(`${queuedMessage.messageId}:compact`),
            role: "user",
            text: "/compact",
            attachments: [],
            idleCompaction: "onReturn",
          },
          modelSelection: sendSettings.modelSelection,
          runtimeMode: sendSettings.runtimeMode,
          interactionMode: sendSettings.interactionMode,
          createdAt: queuedMessage.createdAt,
          dispatchMode: "queue",
          resendAfterSocketLoss: false,
        },
      });
      if (AsyncResult.isFailure(compactionResult) && !hasAccess()) return;
      const compactionFailure = reportCommandFailure(
        queuedMessage,
        compactionResult,
        "start-turn",
        m,
      );
      if (compactionFailure?.action === "retry") return yield* retryDelivery;
      if (compactionFailure?.action === "restore") {
        return yield* restoreQueuedMessage(
          persistedMessage,
          compactionFailure.message,
          compactionFailure.blockedByBackgroundWork,
        );
      }
      if (!isQueuedMessagePayloadCurrent(persistedMessage, deliveryRevision)) return;
    }
    return yield* prepareAndDeliverMessage(persistedMessage, deliveryRevision, {
      ...buildQueuedFollowUpStartTurnInput({
        message: persistedMessage,
        settings: sendSettings,
        attachments: prepared.attachments,
        inlineMessageContext: currentConfig.environment.capabilities.inlineMessageContext === true,
      }),
      titleSeed: deriveThreadTitleSeed(
        { text: persistedMessage.text, attachments: persistedMessage.attachments },
        m,
      ),
    });
  });

  const sendQueuedCreation = Effect.fn("ThreadOutbox.sendQueuedCreation")(function* (
    queuedMessage: QueuedThreadMessage,
    creation: QueuedThreadCreation,
    projectCwd: string,
  ) {
    const initialMessages = yield* Effect.promise(() => getMessages());
    const hasAccess = () =>
      readEnvironmentScope(queuedMessage.environmentId, AuthOrchestrationOperateScope);
    if (!hasAccess()) return;
    const modelSelection = queuedMessage.modelSelection;
    if (modelSelection === undefined) {
      return yield* retryDelivery;
    }
    const serverConfig = appAtomRegistry.get(
      serverEnvironment.configValueAtom(queuedMessage.environmentId),
    );
    if (!serverConfig) return yield* retryDelivery;
    if (queuedMessage.accountRouting !== undefined && !canUseAutomaticAccounts(serverConfig)) {
      holdAutomaticLaunch(queuedMessage, false);
      return;
    }
    if (queuedMessage.accountRouting !== undefined) {
      const workspaceError = automaticAccountWorkspaceError({
        mode: creation.workspaceMode,
        scratch: isScratchProject(
          findCreationProject(
            appAtomRegistry.get(environmentProjects.projectsAtom),
            queuedMessage,
          ) ?? { workspaceRoot: projectCwd },
          serverConfig.scratchWorkspaceRoot,
        ),
        supportsWorktreeAuto:
          serverConfig.environment.capabilities.accountAutoRoutingWorktree === true,
        pullRequestReference: creation.pullRequestReference,
      });
      if (workspaceError !== undefined)
        return yield* restoreQueuedMessage(queuedMessage, workspaceError);
    }
    const settings = resolveQueuedThreadSettings(
      queuedMessage,
      {
        modelSelection,
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      },
      serverConfig.providers,
    );
    if (
      queuedMessage.accountRouting === undefined &&
      isModelSelectionUnavailable(serverConfig, settings.modelSelection, creation.projectId)
    ) {
      const { title, detail } = describeUnavailableModelSelection(
        serverConfig,
        settings.modelSelection,
        creation.projectId,
        initialMessages,
      );
      return yield* restoreQueuedMessage(queuedMessage, `${title}. ${detail}`);
    }
    const runtimeModeDenial = managedRuntimeModeDenial(
      serverConfig.managedPolicy,
      settings.runtimeMode,
      initialMessages,
    );
    if (runtimeModeDenial !== undefined) {
      return yield* restoreQueuedMessage(queuedMessage, runtimeModeDenial);
    }
    const ready = yield* prepareSendAttachments(queuedMessage);
    if (ready === undefined || !hasAccess()) return;
    const { prepared, persistedMessage, deliveryRevision } = ready;
    let m = yield* Effect.promise(() => getMessages());
    const currentConfig = appAtomRegistry.get(
      serverEnvironment.configValueAtom(queuedMessage.environmentId),
    );
    if (!currentConfig) return yield* retryDelivery;
    if (queuedMessage.accountRouting !== undefined && !autoRoutingSupported(queuedMessage)) {
      holdAutomaticLaunch(persistedMessage, false);
      return;
    }
    if (
      queuedMessage.accountRouting === undefined &&
      isModelSelectionUnavailable(currentConfig, settings.modelSelection, creation.projectId)
    ) {
      const { title, detail } = describeUnavailableModelSelection(
        currentConfig,
        settings.modelSelection,
        creation.projectId,
        m,
      );
      return yield* restoreQueuedMessage(persistedMessage, `${title}. ${detail}`);
    }
    const sendSettings = resolveQueuedThreadSettings(
      queuedMessage,
      settings,
      currentConfig.providers,
    );
    let workspace = creation;
    if (creation.pullRequestReference) {
      const checkout = yield* deliveryCommand(gitEnvironment.preparePullRequestThread, {
        environmentId: queuedMessage.environmentId,
        input: { cwd: projectCwd, reference: creation.pullRequestReference, mode: "worktree" },
      });
      m = yield* Effect.promise(() => getMessages());
      if (!isQueuedMessagePayloadCurrent(persistedMessage, deliveryRevision) || !hasAccess())
        return;
      if (isEditingQueuedMessage(queuedMessage.messageId)) {
        yield* preserveUploadedAttachmentsForEditor(queuedMessage, persistedMessage);
        return;
      }
      const failure = reportCommandFailure(queuedMessage, checkout, "start-turn", m);
      if (failure?.action === "retry") return yield* retryDelivery;
      if (failure?.action === "restore")
        return yield* restoreQueuedMessage(persistedMessage, failure.message);
      if (!AsyncResult.isSuccess(checkout)) return yield* retryDelivery;
      if (!checkout.value.worktreePath || !checkout.value.isOnPullRequestHead) {
        const term = changeRequestTermKind(
          (
            sourceControlClients.findByChangeRequestUrl(creation.pullRequestReference) ??
            sourceControlClients.get(undefined)
          ).changeRequest,
        );
        return yield* restoreQueuedMessage(
          persistedMessage,
          m(
            msg`${select(
              { term },
              {
                mr: "The MR worktree has local changes and could not update to the MR head. Resolve them before trying again.",
                cr: "The change request worktree has local changes and could not update to the change request head. Resolve them before trying again.",
                other:
                  "The PR worktree has local changes and could not update to the PR head. Resolve them before trying again.",
              },
            )}`,
          ),
        );
      }
      workspace = {
        ...creation,
        workspaceMode: "local",
        branch: checkout.value.branch,
        worktreePath: checkout.value.worktreePath,
        startFromOrigin: false,
      };
    }
    return yield* prepareAndDeliverMessage(
      persistedMessage,
      deliveryRevision,
      buildQueuedThreadCreationStartTurnInput({
        message: persistedMessage,
        creation: workspace,
        projectCwd,
        attachments: prepared.attachments,
        settings: sendSettings,
        serverResolvesWorktreeBase: true,
        serverSupportsAccountAutoRouting: canUseAutomaticAccounts(currentConfig),
        serverSupportsRepoFreshness:
          "repoFreshness" in currentConfig.environment.capabilities &&
          currentConfig.environment.capabilities.repoFreshness === true,
        inlineMessageContext: currentConfig.environment.capabilities.inlineMessageContext === true,
        ...(creation.group &&
        appAtomRegistry.get(serverEnvironment.threadGroupsEnabledAtom(queuedMessage.environmentId))
          ? {
              group: currentThreadGroup(
                creation.group,
                appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
              ),
            }
          : {}),
      }),
    );
  });

  /** The head of one thread's queue, as the inputs stand now. */
  function nextStep(
    threadKey: string,
    queuedMessages: ReadonlyArray<QueuedThreadMessage>,
    inputs: Atom.Type<typeof deliveryInputsAtom>,
  ): ThreadDeliveryStep {
    const {
      cloudOutboxArchiveFences,
      editingQueuedMessageIds,
      shellStatuses,
      threads,
      projects,
      serverConfigs,
      connectedEnvironments,
      operableEnvironments,
      legacyStates,
    } = inputs;
    const nextQueuedMessage = queuedMessages[0];
    if (!nextQueuedMessage || cloudOutboxArchiveFences.has(nextQueuedMessage.environmentId)) {
      return { _tag: "Wait" };
    }
    const messageId = nextQueuedMessage.messageId;
    if (editingQueuedMessageIds[messageId]) {
      return { _tag: "Wait" };
    }
    if (
      nextQueuedMessage.reroutedFrom &&
      queuedThreadDeliveryStatus(nextQueuedMessage) !== "accepted" &&
      appAtomRegistry.get(dispatchingQueuedMessageIdsAtom)[messageId]
    ) {
      return { _tag: "Wait" };
    }
    const blockedRecovery = blockedRecoveries.get(messageId);
    if (blockedRecovery) {
      if (blockedRecovery.message === nextQueuedMessage) {
        return { _tag: "Wait" };
      }
      blockedRecoveries.delete(messageId);
      blockedRecovery.unsubscribe();
    }
    if (
      findDispatcherFallback(nextQueuedMessage, inputs) &&
      retryNotBefore(messageId) <= Date.now()
    ) {
      return {
        _tag: "Reroute",
        messageId,
        run: storage("reroute-dispatcher-request", messageId, () =>
          modifyThreadOutboxMessage(messageId, (current) => {
            if (current !== nextQueuedMessage || isEditingQueuedMessage(messageId)) return null;
            const live = appAtomRegistry.get(deliveryInputsAtom);
            if (live.cloudOutboxArchiveFences.has(current.environmentId)) return null;
            const fallback = findDispatcherFallback(current, live);
            return fallback
              ? retargetDispatcherRequest(current, fallback, new Date().toISOString())
              : null;
          }),
        ).pipe(
          Effect.asVoid,
          Effect.catch(() => retryDelivery),
        ),
      };
    }
    if (retryNotBefore(messageId) > Date.now()) {
      return { _tag: "Wait", until: retryNotBefore(messageId) };
    }
    const environment = connectedEnvironments.find(
      (candidate) => candidate.environmentId === nextQueuedMessage.environmentId,
    );
    const revision = threadOutboxRevision(messageId);
    if (nextQueuedMessage.issuance === undefined) {
      const canComplete = () =>
        legacyStates.has(messageId) &&
        isQueuedMessagePayloadCurrent(nextQueuedMessage, revision) &&
        readEnvironmentScope(nextQueuedMessage.environmentId, AuthOrchestrationOperateScope) &&
        !isEditingQueuedMessage(messageId) &&
        legacyQueuedThreadMessageAccepted(
          nextQueuedMessage,
          nextQueuedMessage.environmentId,
          appAtomRegistry.get(
            environmentThreadDetails.stateAtom({
              environmentId: nextQueuedMessage.environmentId,
              threadId: nextQueuedMessage.threadId,
            }),
          ),
        );
      if (canComplete()) {
        return {
          _tag: "Dispatch",
          messageId,
          run: Effect.gen(function* () {
            if (!(yield* confirmQueued(nextQueuedMessage)) || !canComplete()) return;
            const outcome = yield* completeQueuedMessageDelivery(
              nextQueuedMessage,
              revision,
              undefined,
              canComplete,
            );
            if (outcome !== "removed") return yield* retryDelivery;
          }),
        };
      }
      setThreadComposerError(
        nextQueuedMessage.fromOrchestrator
          ? queuedOrchestratorDraft(nextQueuedMessage).key
          : threadKey,
        // The composer resolves the stored message in the language on screen.
        msg(
          "This saved message may already have been delivered. Its original request is unavailable, so automatic retry is paused.",
        ),
        messageId,
      );
      return { _tag: "Wait" };
    }
    if (
      nextQueuedMessage.issuance.state === "issued" &&
      (!nextQueuedMessage.fromOrchestrator ||
        queuedThreadDeliveryStatus(nextQueuedMessage) === "accepted")
    ) {
      // The recorded request can reconcile through its receipt before the shell or catalog catches up.
      if (
        environment?.connectionState !== "connected" ||
        !operableEnvironments.has(nextQueuedMessage.environmentId)
      )
        return { _tag: "Wait" };
      return {
        _tag: "Dispatch",
        messageId,
        run: deliverPreparedMessage(nextQueuedMessage, revision),
      };
    }

    let thread = findThread(threads, nextQueuedMessage);
    if (thread && scopedThreadKey(thread.environmentId, thread.id) !== threadKey) {
      return { _tag: "Wait" };
    }

    const creation = nextQueuedMessage.creation;
    const shellStatus = shellStatuses.get(nextQueuedMessage.environmentId) ?? "empty";
    const serverConfig = serverConfigs.get(nextQueuedMessage.environmentId);
    if (
      nextQueuedMessage.accountRouting !== undefined &&
      environment?.connectionState === "connected" &&
      serverConfig &&
      !canUseAutomaticAccounts(serverConfig)
    ) {
      holdAutomaticLaunch(nextQueuedMessage, false);
      return { _tag: "Wait" };
    }
    let familyRead: ThreadFamilyRead | undefined;
    if (
      thread === undefined &&
      creation === undefined &&
      serverConfig?.shellThreadFamilies === true
    ) {
      // The family keeps the row readable through dispatch once it loads; the current shell
      // generation's read decides whether the thread is gone.
      if (!familyMounts.has(nextQueuedMessage.messageId)) {
        familyMounts.set(
          nextQueuedMessage.messageId,
          threadFamilies.mount(
            appAtomRegistry,
            nextQueuedMessage.environmentId,
            nextQueuedMessage.threadId,
          ),
        );
      }
      familyRead = threadFamilyRead(
        appAtomRegistry.get(
          threadFamilies.familyAtom(nextQueuedMessage.environmentId, nextQueuedMessage.threadId),
        ),
      );
      if (familyRead === "settled") {
        // The rows read at the start of this pass can lag the family that just settled;
        // decide from the merged rows as they are now.
        thread = findThread(
          appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
          nextQueuedMessage,
        );
      } else if (familyRead === "failed") {
        threadFamilies.refresh(
          appAtomRegistry,
          nextQueuedMessage.environmentId,
          nextQueuedMessage.threadId,
        );
      }
    }
    if (
      nextQueuedMessage.fromOrchestrator &&
      queuedThreadDeliveryStatus(nextQueuedMessage) !== "accepted" &&
      !canDeliverDispatcherMessage(nextQueuedMessage)
    ) {
      return familyRead === "failed" ? { _tag: "Backoff", messageId } : { _tag: "Wait" };
    }
    if (nextQueuedMessage.issuance.state === "issued") {
      return {
        _tag: "Dispatch",
        messageId,
        run: deliverPreparedMessage(nextQueuedMessage, revision),
      };
    }

    const deliveryAction = resolveThreadOutboxDeliveryAction({
      isCreation: creation !== undefined,
      threadExists: thread !== undefined,
      shellStatus,
      environmentConnected: environment?.connectionState === "connected",
      ...(familyRead === undefined ? {} : { familyRead }),
    });
    if (
      deliveryAction === "wait" &&
      shellStatus === "live" &&
      familyRead !== undefined &&
      familyRead !== "settled"
    ) {
      // An empty family read changes no merged row, so nothing else would wake the thread.
      return { _tag: "Backoff", messageId };
    }
    if (deliveryAction === "send" && !operableEnvironments.has(nextQueuedMessage.environmentId)) {
      return { _tag: "Wait" };
    }
    const dispatchStep = resolveThreadOutboxDispatchStep({
      deliveryAction,
      fileAttachments: nextQueuedMessage.attachments.filter(
        (attachment) => attachment.type === "file",
      ),
      serverConfig: serverConfig
        ? {
            maxFileUploadBytes:
              serverConfig.environment.capabilities.fileAttachments?.maxUploadBytes,
          }
        : null,
    });
    if (dispatchStep.step === "wait") {
      return { _tag: "Wait" };
    }
    if (dispatchStep.step === "retry") {
      return { _tag: "Backoff", messageId };
    }
    if (dispatchStep.step === "restore") {
      return {
        _tag: "Dispatch",
        messageId,
        run: Effect.gen(function* () {
          if (!(yield* confirmQueued(nextQueuedMessage)) || isEditingQueuedMessage(messageId)) {
            return;
          }
          const m = yield* Effect.promise(() => getMessages());
          yield* restoreQueuedMessage(nextQueuedMessage, dispatchStep.reason(m));
        }),
      };
    }
    const creationProjectCwd =
      creation !== undefined
        ? (findCreationProject(projects, nextQueuedMessage)?.workspaceRoot ??
          creation.projectCwd ??
          null)
        : null;
    if (deliveryAction === "send" && creation !== undefined) {
      if (!isQueuedThreadCreationSendable(nextQueuedMessage)) {
        return { _tag: "Wait" };
      }
      if (creationProjectCwd === null && shellStatus !== "live") {
        return { _tag: "Wait" };
      }
    }

    const removeQueuedMessage = (
      warning: string,
      remove: typeof moveDeletedThreadMessageToDraft = removeThreadOutboxMessage,
    ) =>
      storage("remove-unsendable", messageId, () =>
        remove(nextQueuedMessage, revision, () => !isEditingQueuedMessage(messageId)),
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning(warning, {
            environmentId: nextQueuedMessage.environmentId,
            threadId: nextQueuedMessage.threadId,
            messageId,
            error: error.cause,
          }).pipe(Effect.andThen(retryDelivery)),
        ),
        Effect.asVoid,
      );
    // Confirm durability before sending; optimistic enqueue can still roll back on write failure.
    const run = Effect.gen(function* () {
      const m = yield* Effect.promise(() => getMessages());
      if (!(yield* confirmQueued(nextQueuedMessage))) return;
      // An editor that took the message after confirmation owns it; that is not a failure.
      if (
        !isQueuedMessagePayloadCurrent(nextQueuedMessage, revision) ||
        isEditingQueuedMessage(messageId)
      )
        return;
      if (deliveryAction === "send") {
        const liveThread = findThread(
          appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
          nextQueuedMessage,
        );
        const liveDeliveryAction = resolveThreadOutboxDeliveryAction({
          isCreation: creation !== undefined,
          threadExists: liveThread !== undefined,
          shellStatus,
          environmentConnected: environment?.connectionState === "connected",
        });
        if (liveDeliveryAction !== "send") return;
      }
      if (deliveryAction === "remove") {
        if (creation !== undefined) {
          // A reserved creation that now has a thread can hand its unsent text to that composer.
          return yield* recoverEditedCreationAfterDelivery(nextQueuedMessage);
        }
        if (yield* queuedMessageThreadExists(nextQueuedMessage)) {
          return yield* restoreQueuedMessage(
            nextQueuedMessage,
            m(msg("Archived threads can't receive messages. Unarchive the thread to send this.")),
          );
        }
        return yield* removeQueuedMessage(
          "[thread-outbox] failed to keep the message of a deleted thread as a draft",
          moveDeletedThreadMessageToDraft,
        );
      }
      if (creation !== undefined) {
        return yield* creationProjectCwd !== null
          ? sendQueuedCreation(nextQueuedMessage, creation, creationProjectCwd)
          : removeQueuedMessage("[thread-outbox] dropped pending task for a missing project");
      }
      return yield* thread !== undefined
        ? sendQueuedMessage(nextQueuedMessage, thread)
        : retryDelivery;
    });
    return { _tag: "Dispatch", messageId, run };
  }

  // One fiber per thread with queued messages. Opening a thread's latch wakes its fiber to
  // reconsider its head; the fiber closes it before reading the inputs, so no wake is lost.
  // An entry outlives its interrupted fiber until that fiber exits, so a thread never has two.
  const threadFibers = new Map<string, ThreadFiber>();

  const deliverThread = (threadKey: string, wake: Latch.Latch) =>
    Effect.forever(
      Effect.gen(function* () {
        yield* wake.close;
        const inputs = appAtomRegistry.get(deliveryInputsAtom);
        const messages = inputs.queuedMessagesByThreadKey[threadKey] ?? [];
        const head = messages[0];
        const step = nextStep(threadKey, messages, inputs);
        if (step._tag === "Backoff") {
          scheduleRetry(step.messageId);
          return;
        }
        if (step._tag === "Wait") {
          if (step.until === undefined) {
            yield* wake.await;
            return;
          }
          const now = yield* Clock.currentTimeMillis;
          yield* wake.await.pipe(
            Effect.timeoutOrElse({
              duration: Math.max(0, step.until - now),
              orElse: () => Effect.void,
            }),
          );
          return;
        }
        // A send that started finishes, even when its thread leaves the queue meanwhile; only
        // its wait on a shared upload stops early.
        beginDispatchingQueuedMessage(step.messageId);
        const run = head?.fromOrchestrator
          ? Effect.gen(function* () {
              if (!(yield* confirmQueued(head))) return;
              const draftKey = queuedOrchestratorDraft(head).key;
              // Finish a cold-start handoff before this row can deliver or disappear.
              yield* storage("finalize-orchestrator-draft", head.messageId, async () => {
                await waitForComposerDraftsLoaded();
                finishOrchestratorSubmission(draftKey, head.messageId, true);
                finishOrchestratorSubmission(
                  orchestratorRecoveryDraftKey(head),
                  head.messageId,
                  true,
                );
                await flushComposerDrafts();
              }).pipe(Effect.catch(() => retryDelivery));
              if (
                getComposerDraftSnapshot(draftKey).lastOrchestratorRecoveryId === head.messageId
              ) {
                const m = yield* Effect.promise(() => getMessages());
                return yield* restoreQueuedMessage(
                  head,
                  m(msg("The unsent request is back in its dispatcher draft.")),
                );
              }
              return yield* step.run;
            })
          : Effect.gen(function* () {
              if (head && (yield* confirmQueued(head))) {
                yield* Effect.promise(() => releaseThreadDraft(head.messageId));
              }
              return yield* step.run;
            });
        const sent = yield* run.pipe(
          Effect.as(true),
          Effect.catchTags({ DeliveryRetry: () => Effect.succeed(false) }),
          // A send that throws backs off like any failure, not straight back into the send.
          Effect.catchDefect((error) =>
            Effect.logWarning("[thread-outbox] queued message delivery threw", {
              messageId: step.messageId,
              error,
            }).pipe(Effect.as(false)),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              // An accepted message whose removal failed stays locked: editing it would send it twice.
              const pending = head && currentQueuedMessage(head);
              if (pending && queuedThreadDeliveryStatus(pending) === "accepted") return;
              finishDispatchingQueuedMessage(step.messageId);
            }),
          ),
          Effect.uninterruptible,
        );
        if (sent) clearRetry(step.messageId);
        else scheduleRetry(step.messageId);
        // The replacement queue may have started while this fiber still owned the message.
        if (step._tag === "Reroute") wakeThreads();
      }),
    );

  /** Keeps the machines in use that still have to get a message, also while the app is closed. */
  function nameUnsentMessages(): void {
    if (disposed) return;
    const { queuedMessagesByThreadKey, editingQueuedMessageIds } =
      appAtomRegistry.get(deliveryInputsAtom);
    setBackgroundUse(
      "messages",
      // A thread sends in order, so a head that waits for the user holds the rest of its queue.
      Object.values(queuedMessagesByThreadKey).flatMap(([head]) =>
        head &&
        !editingQueuedMessageIds[head.messageId] &&
        queuedThreadDeliveryStatus(head) !== "accepted" &&
        blockedRecoveries.get(head.messageId)?.message !== head &&
        (head.creation === undefined || isQueuedThreadCreationSendable(head))
          ? [head.environmentId]
          : [],
      ),
    );
  }

  function wakeThreads(): void {
    for (const { wake } of threadFibers.values()) wake.openUnsafe();
  }

  /** Starts a fiber for each thread with queued messages, stops the rest, and wakes them all. */
  function onInputs(): void {
    if (disposed) return;
    const { queuedMessagesByThreadKey, serverConfigs, connectedEnvironments } =
      appAtomRegistry.get(deliveryInputsAtom);
    const queued = Object.values(queuedMessagesByThreadKey).flat();
    // Failures while an environment was unreachable say nothing about it now; a backoff
    // started then would hold a message for up to its full delay after reconnecting.
    const ready = new Set(
      connectedEnvironments
        .filter(
          (environment) =>
            environment.connectionState === "connected" &&
            serverConfigs.has(environment.environmentId),
        )
        .map((environment) => environment.environmentId),
    );
    for (const message of queued) {
      if (ready.has(message.environmentId) && !readyEnvironmentIds.has(message.environmentId)) {
        clearRetry(message.messageId);
      }
    }
    readyEnvironmentIds = ready;
    nameUnsentMessages();

    const queuedMessageIds = new Set(queued.map((message) => message.messageId));
    // Removing a delivered message interrupts its fiber before the fiber can clear the retry.
    for (const messageId of retries.keys()) {
      if (!queuedMessageIds.has(messageId)) clearRetry(messageId);
    }
    for (const [messageId, release] of familyMounts) {
      if (!queuedMessageIds.has(messageId)) {
        release();
        familyMounts.delete(messageId);
      }
    }

    for (const [threadKey, entry] of threadFibers) {
      if ((queuedMessagesByThreadKey[threadKey]?.length ?? 0) > 0 || entry.retiring) continue;
      entry.retiring = true;
      if (entry.fiber !== undefined) Effect.runFork(Fiber.interrupt(entry.fiber));
    }
    for (const [threadKey, messages] of Object.entries(queuedMessagesByThreadKey)) {
      if (messages.length === 0 || threadFibers.has(threadKey)) continue;
      // Registered before the fiber starts: its first step runs synchronously and can re-enter here.
      const entry: ThreadFiber = {
        wake: Latch.makeUnsafe(true),
        fiber: undefined,
        retiring: false,
      };
      threadFibers.set(threadKey, entry);
      const fiber = Effect.runFork(deliverThread(threadKey, entry.wake));
      entry.fiber = fiber;
      fiber.addObserver(() => {
        if (threadFibers.get(threadKey) !== entry) return;
        threadFibers.delete(threadKey);
        // A message queued while this fiber finished its send starts the next fiber now.
        if (!disposed) onInputs();
      });
      if (entry.retiring) Effect.runFork(Fiber.interrupt(fiber));
    }
    wakeThreads();
  }

  const stopDelivering = appAtomRegistry.subscribe(deliveryInputsAtom, onInputs, {
    immediate: true,
  });
  const stopCollectingOutcomes = appAtomRegistry.subscribe(
    settledCreationOutcomeKeysAtom,
    (threadKeys) => {
      for (const threadKey of threadKeys) clearPendingThreadCreationOutcome(threadKey);
    },
    { immediate: true },
  );

  return {
    drain: wakeThreads,
    dispose: () => {
      disposed = true;
      stopDelivering();
      setBackgroundUse("messages", []);
      stopCollectingOutcomes();
      for (const { fiber } of threadFibers.values()) {
        if (fiber !== undefined) Effect.runFork(Fiber.interrupt(fiber));
      }
      threadFibers.clear();
      retries.clear();
      appAtomRegistry.set(retryingQueuedMessageIdsAtom, {});
      for (const blocked of blockedRecoveries.values()) blocked.unsubscribe();
      blockedRecoveries.clear();
      for (const release of familyMounts.values()) release();
      familyMounts.clear();
    },
  };
}

/** The outbox and drafts are separate files, so a kill during a send can leave the task in both. */
export async function discardSentNewTaskDrafts(): Promise<void> {
  const sentDraftKeys = Object.values(
    appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
  )
    .flat()
    .flatMap((message) => message.sourceDraftKey ?? []);
  if (sentDraftKeys.length === 0) return;
  await waitForComposerDraftsLoaded();
  const drafts = appAtomRegistry.get(composerDraftsAtom);
  const leftover = sentDraftKeys.filter((draftKey) => drafts[draftKey] !== undefined);
  if (leftover.length === 0) return;
  // The queued message owns the attachments.
  for (const draftKey of leftover) clearComposerDraft(draftKey, { deferAttachmentCleanup: true });
  await flushComposerDrafts();
}

function loadThreadOutbox(isActive: () => boolean): void {
  void threadOutboxManager.load().then(async (loaded) => {
    if (!isActive()) return;
    // Readable queued rows still own their handoff after a partial load.
    void reconcileOrchestratorDraftSubmissions(loaded).catch((error) => {
      console.warn("[thread-outbox] could not reconcile saved Orchestrator drafts", error);
    });
    void discardSentNewTaskDrafts().catch((error) => {
      console.warn("[thread-outbox] could not discard sent drafts", error);
    });
    void recoverThreadDrafts().catch((error) => {
      console.warn("[thread-outbox] could not recover interrupted sends", error);
    });
    if (loaded) return;
    const m = await getMessages();
    if (!isActive()) return;
    Dialog.alert(
      m(msg("Some queued messages could not be loaded")),
      m(
        msg(
          "Unreadable records and attachment files are still saved. Other messages can still be sent.",
        ),
      ),
      [
        { text: m(msg("Dismiss")), style: "cancel" },
        { text: m(msg("Retry")), onPress: () => loadThreadOutbox(isActive) },
      ],
    );
  });
}

/** App-lifetime: loads the persisted outbox and delivers queued messages. */
export function installThreadOutboxDelivery(
  dispatcherFallbacksAtom: Atom.Atom<DispatcherOutboxFallbacks | null>,
): () => void {
  let active = true;
  loadThreadOutbox(() => active);
  const delivery = createThreadOutboxDelivery(dispatcherFallbacksAtom);
  return () => {
    active = false;
    delivery.dispose();
  };
}
