import { MessageId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import * as Schema from "effect/Schema";

import { DraftComposerAttachmentSchema } from "../../lib/composer-image-schema";

/**
 * What a send took out of a composer draft. Saved with the draft until the outbox file holds the
 * message, because the two files cannot be written together.
 */
export const SubmittedDraft = Schema.Struct({
  messageId: MessageId,
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(DraftComposerAttachmentSchema),
  freshContext: Schema.optional(Schema.Boolean),
});
export type SubmittedDraft = typeof SubmittedDraft.Type;

interface DraftWithSubmissions {
  readonly submissions?: ReadonlyArray<SubmittedDraft> | undefined;
}

/** Every submission still held by a draft. They own their files like the drafts themselves. */
export function submittedDrafts(
  drafts: Readonly<Record<string, DraftWithSubmissions>>,
): ReadonlyArray<SubmittedDraft> {
  return Object.values(drafts).flatMap(({ submissions }) => submissions ?? []);
}

export function findSubmittedDraftKey(
  drafts: Readonly<Record<string, DraftWithSubmissions>>,
  messageId: MessageId,
): string | undefined {
  return Object.keys(drafts).find((key) =>
    drafts[key]?.submissions?.some((submission) => submission.messageId === messageId),
  );
}

export function withoutSubmission<D extends DraftWithSubmissions>(
  draft: D,
  messageId: MessageId,
): D {
  const submissions = draft.submissions?.filter((entry) => entry.messageId !== messageId);
  return { ...draft, submissions: submissions?.length ? submissions : undefined };
}
