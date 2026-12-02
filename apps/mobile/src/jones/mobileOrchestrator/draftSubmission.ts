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
  stageOrchestratorSubmission,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import {
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
  holdEditingQueuedMessage,
  releaseEditingQueuedMessage,
} from "../../state/use-thread-outbox";
import { readOrchestratorDraftKey } from "./draft";
import { isUnknownOrchestratorDelivery } from "./requestRecovery";

export function isCurrentUnknownOrchestratorMessage(
  message: QueuedThreadMessage,
  revision: number,
): boolean {
  const key = scopedThreadKey(message.environmentId, message.threadId);
  const queued = appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom);
  return (
    queued[key]?.includes(message) === true &&
    threadOutboxRevision(message.messageId) === revision &&
    !appAtomRegistry.get(cloudOutboxArchiveFencesAtom).has(message.environmentId) &&
    !appAtomRegistry.get(dispatchingQueuedMessageIdsAtom)[message.messageId] &&
    isUnknownOrchestratorDelivery(message)
  );
}

/** The published row and its receipt must still match when removal becomes durable. */
export async function removeUnknownOrchestratorMessage(
  message: QueuedThreadMessage,
  revision: number,
): Promise<boolean> {
  if (
    appAtomRegistry.get(editingQueuedMessageIdsAtom)[message.messageId] ||
    !isCurrentUnknownOrchestratorMessage(message, revision)
  ) {
    return false;
  }
  holdEditingQueuedMessage(message.messageId);
  try {
    return await removeThreadOutboxMessage(message, revision, () =>
      isCurrentUnknownOrchestratorMessage(message, revision),
    );
  } finally {
    releaseEditingQueuedMessage(message.messageId);
  }
}

export async function storeOrchestratorRequest(
  draftKey: string,
  text: string,
  message: QueuedThreadMessage,
): Promise<void> {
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
        (message) => message.messageId === submission.messageId && message.fromOrchestrator,
      ) === true;
    if (exists || completeLoad) finishOrchestratorSubmission(key, submission.messageId, exists);
  }
  await flushComposerDrafts();
}
