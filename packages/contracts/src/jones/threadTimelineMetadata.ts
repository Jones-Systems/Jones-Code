import * as Schema from "effect/Schema";
import { IsoDateTime, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ChatUnknownAttachment } from "../chatAttachment.ts";

export const ThreadTimelineAttachment = Schema.Struct({
  id: ChatUnknownAttachment.fields.id,
  type: TrimmedNonEmptyString.check(Schema.isMaxLength(50)),
  name: ChatUnknownAttachment.fields.name,
  mimeType: ChatUnknownAttachment.fields.mimeType,
  sizeBytes: ChatUnknownAttachment.fields.sizeBytes,
});
export type ThreadTimelineAttachment = typeof ThreadTimelineAttachment.Type;

export const UserResponseRequestCancellation = Schema.Struct({
  actorCategory: Schema.Literals(["user", "system", "unknown"]),
  reason: Schema.Literals([
    "user_dismissed",
    "delegated_completion_cleanup",
    "thread_settled",
    "cancelled",
  ]),
  recordedAt: IsoDateTime,
});
export type UserResponseRequestCancellation = typeof UserResponseRequestCancellation.Type;
