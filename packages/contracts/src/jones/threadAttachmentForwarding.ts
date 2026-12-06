import * as Schema from "effect/Schema";
import { EnvironmentId, MessageId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ChatAttachmentId } from "../chatAttachment.ts";

export const THREAD_ATTACHMENT_FORWARDING_VERSION = "jones.thread-attachment-forwarding/v1";

const ForwardedAttachmentRef = Schema.Struct({
  sourceEnvironmentId: Schema.optionalKey(EnvironmentId),
  sourceThreadId: ThreadId,
  sourceMessageId: MessageId,
  attachmentId: ChatAttachmentId,
});

export const ForwardedThreadAttachments = Schema.Array(ForwardedAttachmentRef)
  .check(Schema.isMinLength(1), Schema.isMaxLength(8))
  .annotate({
    description:
      "Copy attachments named by t3_thread_read (use the item's sourceThreadId and messageId). The source must be on the calling environment. For safe retries supply clientRequestId.",
  });
export type ForwardedThreadAttachments = typeof ForwardedThreadAttachments.Type;

/** Binds an authenticated peer's pending upload to one SEND, without exposing upload IDs in SEND. */
export const ThreadAttachmentForwardingUpload = Schema.Struct({
  threadId: ThreadId,
  clientRequestId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  forwardedAttachments: ForwardedThreadAttachments,
});
export type ThreadAttachmentForwardingUpload = typeof ThreadAttachmentForwardingUpload.Type;
