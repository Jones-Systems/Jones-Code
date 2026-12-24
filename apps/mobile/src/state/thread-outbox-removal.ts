import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { threadOutboxManager } from "./thread-outbox";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import {
  archiveCloudComposerDrafts,
  clearComposerDraft,
  cloudOutboxArchiveFencesAtom,
  composerDraftsAtom,
  dropUnreadableComposerDrafts,
  flushComposerDrafts,
  getComposerCloudAccountId,
  scheduleUnusedComposerAttachmentCleanup,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

async function cleanUpRemovedMessages(
  removedMessages: ReadonlyArray<QueuedThreadMessage>,
): Promise<void> {
  const attachments: Array<Parameters<typeof scheduleUnusedComposerAttachmentCleanup>[0][number]> =
    removedMessages.flatMap((message) => message.attachments);
  const removedCreations = removedMessages.filter((message) => message.creation !== undefined);
  if (removedCreations.length === 0) {
    scheduleUnusedComposerAttachmentCleanup(attachments);
    return;
  }

  try {
    await waitForComposerDraftsLoaded();
    const liveMessageIds = new Set(
      Object.values(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom))
        .flat()
        .map((message) => message.messageId),
    );
    const drafts = appAtomRegistry.get(composerDraftsAtom);
    let clearedDraft = false;
    for (const message of removedCreations) {
      if (liveMessageIds.has(message.messageId)) {
        continue;
      }
      const draftKey = `pending-task:${message.messageId}`;
      attachments.push(...dropUnreadableComposerDrafts((key) => key === draftKey));
      const draft = drafts[draftKey];
      if (draft === undefined) {
        continue;
      }
      attachments.push(...draft.attachments);
      clearComposerDraft(draftKey, { deferAttachmentCleanup: true });
      clearedDraft = true;
    }
    if (clearedDraft) {
      await flushComposerDrafts();
    }
  } catch (error) {
    // Removal is already durable; retain files and report secondary cleanup failure without changing success.
    console.warn("[thread-outbox] failed to clean up removed pending task drafts", error);
    return;
  }

  scheduleUnusedComposerAttachmentCleanup(attachments);
}

/** Returns false without releasing files if expectedRevision changed or canRemove rejects current ownership. */
export async function removeThreadOutboxMessage(
  message: QueuedThreadMessage,
  expectedRevision?: number,
  canRemove?: () => boolean,
): Promise<boolean> {
  const removed = await threadOutboxManager.remove(message, expectedRevision, canRemove);
  if (removed === null) {
    return false;
  }
  // Clean the removed payload; accepted updates may contain files absent from the caller's snapshot.
  await cleanUpRemovedMessages([removed]);
  return true;
}

export async function clearThreadOutboxEnvironment(environmentId: EnvironmentId): Promise<void> {
  const archivedRows = appAtomRegistry.get(cloudOutboxArchiveFencesAtom).get(environmentId);
  if (archivedRows !== undefined) {
    // A delivery receipt or editor can advance the row while its archive is written.
    for (const { message, revision } of archivedRows) {
      const key = scopedThreadKey(environmentId, message.threadId);
      await removeThreadOutboxMessage(message, revision, () => {
        const queued = appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom);
        return queued[key]?.includes(message) === true;
      });
    }
    return;
  }
  // Use the actual removed set, including persisted messages missed by an earlier failed hydration.
  const removed = await threadOutboxManager.clearEnvironment(environmentId);
  await cleanUpRemovedMessages(removed);
}

/** Finish the owner handoff while the outgoing connection still cannot enqueue or dispatch. */
export async function archiveAndClearCloudOutbox(
  accountId: string | null,
  environmentIds: ReadonlySet<EnvironmentId>,
  knownEnvironmentIds: ReadonlyArray<EnvironmentId>,
): Promise<void> {
  const hasLiveRows = () =>
    Object.values(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).some(
      (messages) => messages.some((message) => environmentIds.has(message.environmentId)),
    );
  do {
    await archiveCloudComposerDrafts(accountId, environmentIds, knownEnvironmentIds);
    if (!hasLiveRows()) return;
    if (accountId === null && (await getComposerCloudAccountId()) === null)
      throw new Error("The queued messages have no cloud archive owner.");
    for (const environmentId of environmentIds) {
      await clearThreadOutboxEnvironment(environmentId);
    }
    // Preserve any newer upload or delivery receipt in the same private archive.
  } while (hasLiveRows());
}
