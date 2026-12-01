import type { VoiceReviewRecentEntry, WorkQueueMetadata } from "@t3tools/contracts";
import type { PromptItemsInput, PromptItemsResult } from "./promptItems";

/**
 * Session-only IDs of voice deliveries proved Sent; no text or digest. Forgotten when the prompt
 * leaves recent, its text is no longer retained, or the queue source changes. Alone it places a
 * row in Sent only as "confirmed earlier", without a receipt; records are rebuilt only from
 * currently confirmed Sent items, so a remembered row never upgrades itself.
 */

export interface RememberedDelivery {
  readonly deliveryId: string;
  readonly queueRequestId: string;
  readonly threadId: string | null;
  readonly backend: string | null;
  readonly instance: string | null;
  /** When the handoff was confirmed, from the receipt that proved it. */
  readonly sentAt: number | null;
}

export interface RememberedPrompt {
  readonly deliveries: readonly RememberedDelivery[];
  /** When proved, nothing from this prompt remained under Queued. */
  readonly complete: boolean;
}

export interface PromptStageMemory {
  /** The queue source and native environment the pairings were proved against. */
  readonly source: string | null;
  readonly prompts: ReadonlyMap<string, RememberedPrompt>;
}

export const emptyPromptStageMemory: PromptStageMemory = { source: null, prompts: new Map() };

export function promptStageSource(
  snapshot: WorkQueueMetadata | null,
  nativeEnvironmentId: string | null,
) {
  if (snapshot === null || nativeEnvironmentId === null) return null;
  const { queue_id, host_id, environment_ref } = snapshot.source;
  return [nativeEnvironmentId, queue_id, host_id, environment_ref].join("\0");
}

/** The prompt text is still retained, so a remembered pairing may stand in for lost links. */
export function promptTextRetained(entry: VoiceReviewRecentEntry) {
  return (
    entry.text_state === "available" &&
    entry.text !== null &&
    entry.draft.state !== "deleted" &&
    entry.draft.state !== "expired"
  );
}

/**
 * Returns the memory after one built sample. Pairings proved by this sample replace the
 * remembered ones for that prompt; prompts whose links are missing keep what was remembered.
 */
export function rememberPromptStages(
  previous: PromptStageMemory,
  input: PromptItemsInput,
  result: PromptItemsResult,
): PromptStageMemory {
  const source = promptStageSource(input.snapshot, input.nativeEnvironmentId);
  // A missing sample is not a source change; nothing can be confirmed until one returns.
  const carried = source === null || source === previous.source ? previous.prompts : new Map();
  const sentVoice = new Map(
    result.sent.flatMap((item) =>
      // A remembered row is carried forward unchanged below, so it never re-proves itself.
      item.origin === "voice" && item.draft && item.confirmation !== "remembered"
        ? [[item.draft.id, item] as const]
        : [],
    ),
  );
  const queuedVoice = new Set(
    result.queued.flatMap((item) => (item.origin === "voice" && item.draft ? [item.draft.id] : [])),
  );
  const prompts = new Map<string, RememberedPrompt>();
  for (const entry of input.recent) {
    const id = entry.draft.id;
    if (!promptTextRetained(entry)) continue;
    const links = entry.queue_delivery_links;
    const sent = sentVoice.get(id);
    if (links?.status === "ready" && sent && result.sourceBound) {
      const deliveries = sent.destinations.flatMap((destination) =>
        destination.deliveryId !== null && destination.queueRequestId !== null
          ? [
              {
                deliveryId: destination.deliveryId,
                queueRequestId: destination.queueRequestId,
                threadId: destination.threadId,
                backend: destination.backend,
                instance: destination.instance,
                sentAt: destination.handoff?.sentAt ?? null,
              },
            ]
          : [],
      );
      if (deliveries.length > 0) {
        prompts.set(id, {
          deliveries,
          complete: !queuedVoice.has(id) && (links.unlinked_delivery_count ?? 0) === 0,
        });
        continue;
      }
    }
    const remembered = carried.get(id);
    if (remembered) prompts.set(id, remembered);
  }
  return { source: source ?? previous.source, prompts };
}
