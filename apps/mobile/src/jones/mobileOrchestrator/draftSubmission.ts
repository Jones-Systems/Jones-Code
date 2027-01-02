import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { cloudOutboxArchiveFencesAtom } from "../accountRouting/cloudOutboxFence";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  enqueueThreadOutboxMessage,
  threadOutboxManager,
  threadOutboxRevision,
  type QueuedThreadMessage,
} from "../../state/thread-outbox";
import { removeThreadOutboxMessage } from "../../state/thread-outbox-removal";
import {
  composerDraftsAtom,
  finishOrchestratorSubmission,
  flushComposerDrafts,
  getComposerDraftSnapshot,
  raiseLastPictureNumber,
  recoverOrchestratorSubmission,
  stageOrchestratorSubmission,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import {
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
  holdEditingQueuedMessage,
  releaseEditingQueuedMessage,
} from "../../state/use-thread-outbox";
import {
  orchestratorRecoveryDraftKey,
  queuedOrchestratorDraft,
  readOrchestratorAnswerReply,
  readOrchestratorDraftKey,
  readOrchestratorRequest,
  recoverOrchestratorDraft,
} from "./draft";

export async function storeOrchestratorRequest(
  draftKey: string,
  text: string,
  message: QueuedThreadMessage,
): Promise<void> {
  const owner = readOrchestratorDraftKey(draftKey);
  const { key, reply } = queuedOrchestratorDraft(message);
  const request = readOrchestratorRequest(message.text);
  const binding = getComposerDraftSnapshot(draftKey).orchestratorAnswerReply?.binding;
  if (
    !message.fromOrchestrator ||
    request?.id !== message.commandId ||
    request.text !== recoverOrchestratorDraft(text) ||
    request.id === reply?.requestId ||
    owner?.environmentId !== message.environmentId ||
    owner.threadId !== message.threadId ||
    (draftKey !== key && (reply || draftKey !== orchestratorRecoveryDraftKey(message))) ||
    (readOrchestratorAnswerReply(message.text) !== undefined && !reply) ||
    binding?.environmentId !== reply?.environmentId ||
    binding?.threadId !== reply?.threadId ||
    binding?.requestId !== reply?.requestId ||
    binding?.matchingVariant !== reply?.matchingVariant ||
    binding?.originTitle !== reply?.originTitle ||
    binding?.origin?.environmentId !== reply?.origin?.environmentId ||
    binding?.origin?.threadId !== reply?.origin?.threadId ||
    binding?.excerpt !== reply?.excerpt
  ) {
    throw new Error("The Orchestrator draft belongs to a different request.");
  }
  holdEditingQueuedMessage(message.messageId);
  try {
    if (
      !stageOrchestratorSubmission(
        draftKey,
        message.messageId,
        text,
        message.attachments.map((attachment) => attachment.id),
      )
    ) {
      throw new Error("The Orchestrator draft is already being saved.");
    }
    try {
      await flushComposerDrafts();
      await enqueueThreadOutboxMessage(message);
    } catch (error) {
      finishOrchestratorSubmission(draftKey, message.messageId, false);
      await flushComposerDrafts();
      throw error;
    }
    // The worker also flushes this handoff before delivery, including on cold start.
    finishOrchestratorSubmission(draftKey, message.messageId, true);
  } finally {
    releaseEditingQueuedMessage(message.messageId);
  }
}

/** An unissued request can give its contents back to its original dispatcher draft. */
export async function editSavedOrchestratorRequest(message: QueuedThreadMessage) {
  const { messageId } = message;
  const key = scopedThreadKey(message.environmentId, message.threadId);
  const readQueue = () =>
    appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)[key];
  const currentQueue = readQueue();
  const headId = currentQueue?.[0]?.messageId;
  const isCurrent = () =>
    message.issuance?.state === "unissued" &&
    !appAtomRegistry.get(cloudOutboxArchiveFencesAtom).has(message.environmentId) &&
    !appAtomRegistry.get(dispatchingQueuedMessageIdsAtom)[messageId] &&
    readQueue()?.includes(message) === true;
  const editing = appAtomRegistry.get(editingQueuedMessageIdsAtom);
  if (
    !isCurrent() ||
    !headId ||
    editing[headId] ||
    editing[messageId] ||
    appAtomRegistry.get(dispatchingQueuedMessageIdsAtom)[headId]
  ) {
    throw new Error("The request has already started sending.");
  }
  holdEditingQueuedMessage(headId);
  if (headId !== messageId) holdEditingQueuedMessage(messageId);
  try {
    const revision = threadOutboxRevision(messageId);
    const { key: draftKey, reply } = queuedOrchestratorDraft(message);
    const draft = getComposerDraftSnapshot(draftKey);
    const attachmentIds = new Set(
      [...draft.attachments, ...message.attachments].map(({ id }) => id),
    );
    if (
      draft.orchestratorSubmission ||
      attachmentIds.size > PROVIDER_SEND_TURN_MAX_ATTACHMENTS ||
      (draft.lastOrchestratorRecoveryId !== messageId &&
        currentQueue?.some((row) => row.messageId === draft.lastOrchestratorRecoveryId))
    ) {
      throw new Error("Make room in the dispatcher draft before moving this request.");
    }
    // The recovery ID fences delivery if the app exits after the draft write but before removal.
    recoverOrchestratorSubmission(
      draftKey,
      messageId,
      recoverOrchestratorDraft(message.text),
      message.attachments,
      undefined,
      reply,
    );
    raiseLastPictureNumber(draftKey, message.context?.lastPictureNumber);
    await flushComposerDrafts();
    if (!(await removeThreadOutboxMessage(message, revision, () => isCurrent() === true))) {
      throw new Error("Could not move the request to its dispatcher draft.");
    }
    return reply;
  } finally {
    if (headId !== messageId) releaseEditingQueuedMessage(messageId);
    releaseEditingQueuedMessage(headId);
  }
}

export function recoverRejectedOrchestratorRequest(message: QueuedThreadMessage, reason: string) {
  const { key, reply } = queuedOrchestratorDraft(message);
  recoverOrchestratorSubmission(
    key,
    message.messageId,
    recoverOrchestratorDraft(message.text),
    message.attachments,
    reason,
    reply,
  );
  raiseLastPictureNumber(key, message.context?.lastPictureNumber);
}

/** An absent row only proves no handoff after a complete read of the durable outbox. */
export async function reconcileOrchestratorDraftSubmissions(completeLoad: boolean): Promise<void> {
  await waitForComposerDraftsLoaded();
  const editing = appAtomRegistry.get(editingQueuedMessageIdsAtom);
  const queued = appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom);
  for (const [key, draft] of Object.entries(appAtomRegistry.get(composerDraftsAtom))) {
    const submission = draft.orchestratorSubmission;
    if (!submission || editing[submission.messageId]) continue;
    const target = readOrchestratorDraftKey(key);
    if (!target) continue;
    const exists =
      queued[scopedThreadKey(target.environmentId, target.threadId)]?.some(
        (message) =>
          message.messageId === submission.messageId &&
          message.fromOrchestrator &&
          (queuedOrchestratorDraft(message).key === key ||
            (!readOrchestratorAnswerReply(message.text) &&
              orchestratorRecoveryDraftKey(message) === key)),
      ) === true;
    if (exists || completeLoad) finishOrchestratorSubmission(key, submission.messageId, exists);
  }
  await flushComposerDrafts();
}
