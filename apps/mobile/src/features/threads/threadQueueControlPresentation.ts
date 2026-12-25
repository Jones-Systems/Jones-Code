import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, type M } from "gt-react-native";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";

export const REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL = msg("Remove queued message");

export interface ThreadQueueRowControls {
  readonly canDismiss: boolean;
  readonly canEdit: boolean;
  readonly canSend: boolean;
  readonly dismissAccessibilityLabel: string;
  readonly displayText: string;
  readonly isEditing: boolean;
}

export function resolveThreadQueueRowControls(input: {
  readonly busy: boolean;
  readonly canPromoteToSteer: boolean;
  readonly canSendNow: boolean;
  /** Something else holds the composer, such as an open question. */
  readonly editBlocked?: boolean;
  readonly isEditing?: boolean;
  /** An edit save is in flight, so switching edits would discard the saving draft. */
  readonly isSavingEdit?: boolean;
  /** A guest's message keeps the guest's words; the owner can cancel it, not rewrite it. */
  readonly isGuestMessage?: boolean;
  readonly text: string;
}): ThreadQueueRowControls {
  const mutationEnabled = !input.busy;
  const isEditing = input.isEditing === true;

  return {
    canDismiss: !input.busy,
    // Re-opening the row already in the composer would reload it and throw
    // away whatever has been typed since.
    canEdit:
      mutationEnabled &&
      !isEditing &&
      input.isSavingEdit !== true &&
      input.isGuestMessage !== true &&
      input.editBlocked !== true,
    canSend: mutationEnabled && (input.canPromoteToSteer || input.canSendNow) && !isEditing,
    dismissAccessibilityLabel: REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
    // Editing and sending keep the original text so quoted citations stay linked.
    displayText: isAttachmentOnlyBootstrapPrompt(input.text)
      ? ""
      : assistantCitationsToPlainText(
          composerFileLinksToPlainText(
            replaceComposerContextReferences(input.text, (reference) => reference.label),
          ),
        ).trim(),
    isEditing,
  };
}

export function buildCancelQueuedRunCommand(input: {
  readonly environmentId: EnvironmentId;
  readonly runId: RunId;
  readonly threadId: ThreadId;
}): {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly runId: RunId;
    readonly threadId: ThreadId;
  };
} {
  return {
    environmentId: input.environmentId,
    input: {
      runId: input.runId,
      threadId: input.threadId,
    },
  };
}

const QUEUE_ACTION_FAILURE_TITLES = {
  send: msg("Could not send queued message"),
  move: msg("Could not save the queued message"),
  remove: msg("Could not remove the queued message"),
} as const;

/** What to tell the person when a queue action fails, or null when there is nothing to say. */
export function queueActionFailure(
  action: keyof typeof QUEUE_ACTION_FAILURE_TITLES,
  result: AtomCommandResult<unknown, unknown> | null,
  m: M,
): { readonly title: string; readonly message: string } | null {
  if (result?._tag !== "Failure") return null;
  // The server may have removed it before the connection went.
  if (action === "remove" && isAtomCommandOutcomeUnknown(result)) {
    return {
      title: m(msg("Could not confirm that the queued message was removed")),
      message: m(msg("Check the queue when you are connected again.")),
    };
  }
  if (isAtomCommandInterrupted(result)) return null;
  return {
    title: m(QUEUE_ACTION_FAILURE_TITLES[action]),
    message: errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
  };
}
