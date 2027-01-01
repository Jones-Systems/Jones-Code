import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { pendingSends } from "../pendingSends/store";

/**
 * Notices the owner sending the draft themselves while a delivery is still being prepared. The
 * transcript is already visible in the draft by then, so their send takes it along.
 */
export function watchHandSend(ref: ScopedThreadRef, ownMessageId: MessageId, transcript: string) {
  const earlier = new Set(pendingSends.getSnapshot().map((entry) => entry.key));
  // An entry leaves the store once the thread shows its message, which can be before we look.
  const sends = new Map<string, { readonly messageId: MessageId; readonly text: string }>();
  const expected = transcript.trim();
  const stop = pendingSends.subscribe(() => {
    for (const { key, environmentId, threadId, message } of pendingSends.getSnapshot()) {
      if (
        !earlier.has(key) &&
        environmentId === ref.environmentId &&
        threadId === ref.threadId &&
        message.id !== ownMessageId
      ) {
        sends.set(key, { messageId: message.id, text: message.text });
      }
    }
  });
  return {
    stop,
    /** An edited transcript no longer matches, but it did leave the draft with the message. */
    tookTranscript: (draftNow: string) =>
      [...sends.values()].some(
        ({ messageId, text }) =>
          pendingSends.get(ref.environmentId, ref.threadId, messageId)?.delivery !== "failed" &&
          (text.includes(expected) || !draftNow.includes(expected)),
      ),
  };
}
