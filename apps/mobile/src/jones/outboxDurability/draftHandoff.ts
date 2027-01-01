import type { MessageId } from "@t3tools/contracts/baseSchemas";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  enqueueThreadOutboxMessage,
  threadOutboxManager,
  type QueuedThreadMessage,
} from "../../state/thread-outbox";
import { threadOutboxMessageIsStored } from "../../state/thread-outbox-storage";
import {
  clearComposerDraftContent,
  composerDraftsAtom,
  flushComposerDrafts,
  getComposerDraftSnapshot,
  isComposerDraftEmpty,
  mergeComposerDraftContentState,
  updateComposerDrafts,
  waitForComposerDraftsLoaded,
  type ComposerDraft,
} from "../../state/use-composer-drafts";
import { findSubmittedDraftKey, withoutSubmission, type SubmittedDraft } from "./submittedDrafts";

/** Sends of this process that have not settled, which startup recovery must leave alone. */
const sending = new Set<MessageId>();
const releases = new Map<MessageId, Promise<void>>();

/**
 * Queues the draft's content and clears the composer at once. The saved draft keeps a copy until
 * the outbox file is written, so a kill at any point leaves the message in exactly one place.
 * Rejects when the message could not be saved; the caller puts the content back.
 */
export async function queueThreadDraft(
  draftKey: string,
  message: QueuedThreadMessage,
): Promise<void> {
  const { messageId, text, context, attachments, freshContext } = message;
  sending.add(messageId);
  updateComposerDrafts((current) => {
    const draft = current[draftKey] ?? getComposerDraftSnapshot(draftKey);
    const submission: SubmittedDraft = { messageId, text, context, attachments, freshContext };
    return {
      ...current,
      [draftKey]: { ...draft, submissions: [...(draft.submissions ?? []), submission] },
    };
  });
  clearComposerDraftContent(draftKey, { deferAttachmentCleanup: true });
  // Ahead of the message in the outbox's write queue, so the message never reaches the disk while
  // the saved draft still holds it as unsent text. Failing to save a draft does not stop a send.
  void threadOutboxManager.serialize(flushComposerDrafts).catch((error) => {
    console.warn("[composer-drafts] failed to save a draft being sent", error);
  });
  try {
    await enqueueThreadOutboxMessage(message);
  } catch (error) {
    dropSubmission(messageId);
    sending.delete(messageId);
    throw error;
  }
  void releaseThreadDraft(messageId).finally(() => sending.delete(messageId));
}

function dropSubmission(messageId: MessageId): SubmittedDraft | undefined {
  let dropped: SubmittedDraft | undefined;
  updateComposerDrafts((current) => {
    const key = findSubmittedDraftKey(current, messageId);
    if (key === undefined) return current;
    const held = current[key]!;
    dropped = held.submissions?.find((submission) => submission.messageId === messageId);
    const draft = withoutSubmission(held, messageId);
    const { [key]: _, ...rest } = current;
    return isComposerDraftEmpty(draft) ? rest : { ...rest, [key]: draft };
  });
  return dropped;
}

/**
 * Drops the saved draft's copy of a message the outbox file holds, and waits until that is saved.
 * Delivery waits for it: once the message leaves the outbox, a copy left here would look unsent.
 */
export function releaseThreadDraft(messageId: MessageId): Promise<void> {
  const running = releases.get(messageId);
  if (running !== undefined) return running;
  const release = (async () => {
    await waitForComposerDraftsLoaded();
    if (findSubmittedDraftKey(appAtomRegistry.get(composerDraftsAtom), messageId) === undefined) {
      return;
    }
    dropSubmission(messageId);
    await flushComposerDrafts();
  })()
    .catch((error) => {
      console.warn("[composer-drafts] failed to clear a sent draft", error);
    })
    .finally(() => releases.delete(messageId));
  releases.set(messageId, release);
  return release;
}

/** Settles sends that an earlier process did not finish. Call after the outbox has loaded. */
export async function recoverThreadDrafts(): Promise<void> {
  await waitForComposerDraftsLoaded();
  for (const draft of Object.values(appAtomRegistry.get(composerDraftsAtom))) {
    for (const { messageId } of draft.submissions ?? []) {
      if (sending.has(messageId)) continue;
      if (!(await threadOutboxMessageIsStored(messageId))) {
        returnSubmissionToDraft(messageId);
      } else if (isQueued(messageId)) {
        await releaseThreadDraft(messageId);
      }
      // A stored message that could not be read keeps its copy here until it can.
    }
  }
  await flushComposerDrafts();
}

function isQueued(messageId: MessageId): boolean {
  return Object.values(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).some(
    (queue) => queue.some((message) => message.messageId === messageId),
  );
}

function returnSubmissionToDraft(messageId: MessageId): void {
  const key = findSubmittedDraftKey(appAtomRegistry.get(composerDraftsAtom), messageId);
  const submission = dropSubmission(messageId);
  if (key === undefined || submission === undefined) return;
  updateComposerDrafts((current) => {
    const merged = mergeComposerDraftContentState(current, key, submission, true);
    const draft: ComposerDraft | undefined = merged[key];
    return submission.freshContext && draft
      ? { ...merged, [key]: { ...draft, freshContext: true } }
      : merged;
  });
}
