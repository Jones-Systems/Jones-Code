import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import {
  convertPastedImagesToAttachments,
  removePersistedComposerAttachmentFile,
} from "../../lib/composerImages";
import { startComposerDraftOperation } from "../../state/composerDraftOperations";
import { appendComposerDraftAttachments } from "../../state/use-composer-drafts";

/**
 * Adds images pasted or dropped into the editor to an Orchestrator draft. Ordinary chats also
 * insert a reference token into the prompt; a routing request stays plain text, so the images
 * travel beside it as attachments of the dispatcher message. Resolves true once every image joined.
 */
export async function attachOrchestratorPastedImages(
  draftKey: string,
  uris: ReadonlyArray<string>,
): Promise<boolean> {
  if (uris.length === 0) return false;
  const operation = startComposerDraftOperation(draftKey);
  try {
    const result = await convertPastedImagesToAttachments({ uris });
    if (operation.signal.aborted) {
      await Promise.all(
        result.attachments.flatMap((attachment) =>
          attachment.fileUri ? [removePersistedComposerAttachmentFile(attachment.fileUri)] : [],
        ),
      );
      return false;
    }
    const rejected = appendComposerDraftAttachments(draftKey, result.attachments);
    const problems = [
      ...(result.error ? [result.error] : []),
      ...(rejected > 0
        ? [
            m(
              msg("You can attach up to {max} attachments per message.", {
                max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
              }),
            ),
          ]
        : []),
    ];
    if (problems.length > 0) Dialog.alert(m(msg("Could not paste images")), problems.join("\n\n"));
    return problems.length === 0 && result.attachments.length > 0;
  } catch (error) {
    Dialog.alert(
      m(msg("Could not paste images")),
      errorDisplayMessage(error, m) ?? m(msg("Try again.")),
    );
    return false;
  } finally {
    operation.finish();
  }
}
