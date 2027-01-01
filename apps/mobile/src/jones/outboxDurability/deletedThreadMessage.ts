import { ProjectId } from "@t3tools/contracts/baseSchemas";

import { restoredNewTaskDraftKey } from "../../state/new-task-draft-key";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { removeThreadOutboxMessage } from "../../state/thread-outbox-removal";
import {
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  undoComposerDraftMerge,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";

/**
 * Moves an unsent message whose thread was deleted elsewhere into a new-task draft, which the chat
 * list shows, and then drops it from the outbox. Returns false when the message changed meanwhile.
 * A repeat after a kill or a failed removal finds its own draft and adds nothing.
 */
export async function moveDeletedThreadMessageToDraft(
  message: QueuedThreadMessage,
  expectedRevision: number,
  canRemove: () => boolean,
): Promise<boolean> {
  // A standalone command such as `/goal clear` only meant something to its thread.
  if (message.restoreToDraft === false) {
    return removeThreadOutboxMessage(message, expectedRevision, canRemove);
  }
  await waitForComposerDraftsLoaded();
  const draftKey = restoredNewTaskDraftKey(message.messageId);
  const before = getComposerDraftSnapshot(draftKey);
  let merged = before;
  updateComposerDraftSettings(draftKey, {
    project: {
      environmentId: message.environmentId,
      // Older versions did not save the project. An ID no project has makes the draft ask for one.
      projectId: message.threadProjectId ?? ProjectId.make(message.threadId),
      createdAt: message.createdAt,
    },
  });
  await mergeComposerDraftContent(
    draftKey,
    { text: message.text, context: message.context, attachments: message.attachments },
    {
      restoreAttachments: true,
      onMerged: (draft) => {
        merged = draft;
      },
    },
  );
  const removed = await removeThreadOutboxMessage(message, expectedRevision, canRemove);
  if (!removed) await undoComposerDraftMerge(draftKey, before, merged);
  return removed;
}
