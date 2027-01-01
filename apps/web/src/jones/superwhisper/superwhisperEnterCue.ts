import type { SuperwhisperTarget } from "@t3tools/contracts/jones/superwhisper";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-react";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { m } from "../i18n/messages";

/** Why an Enter with nothing typed could not attach the running recording. */
export type SuperwhisperEnterBlock =
  | "approval"
  | "attached"
  | "control"
  | "draft"
  | "layer"
  | "minimized"
  | "unavailable"
  | "unknown";

function blockDescription(block: SuperwhisperEnterBlock) {
  switch (block) {
    case "approval":
      return m(msg("This thread is waiting for your approval. Answer it, then press Enter again."));
    case "attached":
      return m(
        msg(
          "This thread already has a recording. It can take another once that one's transcript arrives.",
        ),
      );
    case "control":
      return m(
        msg(
          "A button had focus, so Enter did nothing. Click the messages, then press Enter again.",
        ),
      );
    case "draft":
      return m(
        msg("The message box isn't empty. Send or clear the message, then press Enter again."),
      );
    case "layer":
      return m(msg("A menu or dialog is open. Close it, then press Enter again."));
    case "minimized":
      return m(msg("The question is minimized. Open it, then press Enter again."));
    case "unavailable":
      return m(msg("This thread can't take a new message right now."));
    case "unknown":
      return m(msg("Nothing was sent. Press Enter to try again, or click the waveform button."));
  }
}

export function superwhisperEnterCueContent(block: SuperwhisperEnterBlock, questionOnly = false) {
  return {
    title:
      block === "unknown"
        ? m(msg("Couldn't check for a Superwhisper recording"))
        : m(msg("Superwhisper recording not attached")),
    description:
      questionOnly && block === "unavailable"
        ? m(msg("No message was sent. The recording is still available in Superwhisper."))
        : blockDescription(block),
  };
}

/** One short notice. A repeated press replaces it instead of stacking another. */
export function showSuperwhisperEnterCue(
  block: SuperwhisperEnterBlock,
  target: SuperwhisperTarget,
) {
  toastManager.add({
    ...stackedThreadToast({
      type: "warning",
      ...superwhisperEnterCueContent(block),
      data: {
        threadRef:
          target.kind === "draft"
            ? null
            : { environmentId: target.environmentId, threadId: ThreadId.make(target.threadId) },
      },
    }),
    id: "superwhisper-enter",
  });
}
