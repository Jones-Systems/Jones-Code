import { AgentChatFileAttachment, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Keep screenshot provenance in app metadata; its recursive tree breaks model tool schemas.
// Picture numbers are what a person saw in the message box, so agents do not set them.
export const McpAttachmentInput = Schema.Union([
  ChatImageAttachment.mapFields(Struct.omit(["source", "pictureNumber"])),
  AgentChatFileAttachment,
]);
