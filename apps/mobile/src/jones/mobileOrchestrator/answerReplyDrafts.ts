import {
  restoreComposerDraftSnapshotState,
  updateComposerDrafts,
  type ComposerDraft,
} from "../../state/use-composer-drafts";
import { answerReplyDraftKey, type AnswerReply } from "./draft";

export function selectedAnswerReplyDraftKey(drafts: Readonly<Record<string, ComposerDraft>>) {
  return Object.keys(drafts).find((key) => {
    const reply = drafts[key]?.orchestratorAnswerReply;
    return reply?.selected === true && answerReplyDraftKey(reply.binding) === key;
  });
}

export function existingAnswerReplyDraftBinding(
  drafts: Readonly<Record<string, ComposerDraft>>,
  binding: AnswerReply,
): AnswerReply {
  if (drafts[answerReplyDraftKey(binding)]) return binding;
  const reviewKey = answerReplyDraftKey({ ...binding, matchingVariant: "tabs" });
  return drafts[reviewKey]?.orchestratorAnswerReply?.binding ?? binding;
}

/** Switch editor ownership without moving text or attachments between drafts. */
export function selectAnswerReplyDraft(
  binding: AnswerReply | null,
  removeEmptySelection = false,
): void {
  const key = binding ? answerReplyDraftKey(binding) : undefined;
  updateComposerDrafts((current) => {
    let next = current;
    for (const [previousKey, draft] of Object.entries(current)) {
      const reply = draft.orchestratorAnswerReply;
      if (!reply?.selected || previousKey === key) continue;
      const empty = !draft.text && draft.attachments.length === 0 && !draft.orchestratorSubmission;
      next = restoreComposerDraftSnapshotState(next, previousKey, {
        ...draft,
        orchestratorAnswerReply:
          removeEmptySelection && empty ? undefined : { binding: reply.binding },
      });
    }
    if (!binding || !key) return next;
    const existing = next[key];
    if (existing?.orchestratorAnswerReply?.selected) return next;
    return restoreComposerDraftSnapshotState(next, key, {
      text: "",
      attachments: [],
      ...existing,
      orchestratorAnswerReply: {
        binding: existing?.orchestratorAnswerReply?.binding ?? binding,
        selected: true,
      },
    });
  });
}
