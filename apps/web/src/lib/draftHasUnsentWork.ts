import { hasSuperwhisperCapture } from "../jones/superwhisper/superwhisperStore";
import { pendingSends } from "../jones/pendingSends/store";
import { pendingDraftWork } from "../components/chat/pendingDraftWork";
import { hasPendingKeys } from "../components/chat/pendingKeys";
import { countPreparingComposerImages } from "../components/chat/preparingComposerImages";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../composerDraftStore";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";

/** Includes work still bound to this draft after its composer unmounts. */
export function draftHasUnsentWork(target: ComposerThreadTarget): boolean {
  const key = composerTargetKey(target);
  return (
    composerDraftHasUserContent(useComposerDraftStore.getState().getComposerDraft(target)) ||
    countPreparingComposerImages(key) > 0 ||
    hasPendingKeys(key) ||
    pendingDraftWork.has(key) ||
    hasActiveVoiceInput(key) ||
    hasSuperwhisperCapture(target) ||
    (typeof target !== "string" &&
      pendingSends
        .getSnapshot()
        .some(
          (entry) =>
            entry.environmentId === target.environmentId &&
            entry.threadId === target.threadId &&
            entry.delivery !== "accepted",
        ))
  );
}
