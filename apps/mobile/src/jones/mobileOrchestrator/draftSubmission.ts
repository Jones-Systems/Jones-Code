import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  enqueueThreadOutboxMessage,
  threadOutboxManager,
  type QueuedThreadMessage,
} from "../../state/thread-outbox";
import {
  composerDraftsAtom,
  finishOrchestratorSubmission,
  flushComposerDrafts,
  stageOrchestratorSubmission,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import {
  editingQueuedMessageIdsAtom,
  holdEditingQueuedMessage,
  releaseEditingQueuedMessage,
} from "../../state/use-thread-outbox";
import { readOrchestratorDraftKey } from "./draft";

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
