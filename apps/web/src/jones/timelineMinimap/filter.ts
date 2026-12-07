import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { ChatMessage } from "~/types";

const LEGACY_T3M_HEADER_PREFIX = /^\*\*T3M\*\* · From /;

/**
 * Whether a timeline message belongs on the left-side message jump rail.
 * Keeps only the owner's own messages so agent-to-agent (T3M), server,
 * automation, guest, and idle-compaction turns do not clutter navigation.
 */
export function isOwnerTimelineMinimapMessage(message: ChatMessage): boolean {
  if (message.role !== "user") {
    return false;
  }
  if (message.createdBy !== undefined && message.createdBy !== "user") {
    return false;
  }
  if (
    message.senderThreadId !== undefined ||
    message.linkedSender !== undefined ||
    message.idleCompaction !== undefined
  ) {
    return false;
  }
  if (resolveUserMessagePresentation(message).attribution !== null) {
    return false;
  }
  if (message.createdBy === undefined && LEGACY_T3M_HEADER_PREFIX.test(message.text)) {
    return false;
  }
  return true;
}
