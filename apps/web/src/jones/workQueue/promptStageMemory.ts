import type { WorkQueueMetadata } from "@t3tools/contracts/jones/workQueueMetadata";
import type {
  VoiceReviewQueueDelivery,
  VoiceReviewRecentEntry,
} from "@t3tools/contracts/voiceReview";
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
  readonly projectId: string | null;
  /** When the handoff was confirmed, from the receipt that proved it. */
  readonly sentAt: number | null;
}

export interface RememberedPrompt {
  readonly deliveries: readonly RememberedDelivery[];
  /** When proved, nothing from this prompt remained under Queued. */
  readonly complete: boolean;
  readonly observedAt: number;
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
  const { queue_id, host_id, environment_ref, exporter_instance_id } = snapshot.source;
  return JSON.stringify([
    nativeEnvironmentId,
    queue_id,
    host_id,
    environment_ref,
    exporter_instance_id,
  ]);
}

export function matchesRememberedDelivery(
  delivery: VoiceReviewQueueDelivery,
  remembered: RememberedDelivery,
): boolean {
  const { destination } = delivery;
  return (
    delivery.delivery_id === remembered.deliveryId &&
    delivery.queue_request_id === remembered.queueRequestId &&
    destination.thread_id === remembered.threadId &&
    destination.backend === remembered.backend &&
    destination.instance === remembered.instance &&
    destination.project_id === remembered.projectId
  );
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
  const carried =
    source === null || source === previous.source
      ? previous.prompts
      : emptyPromptStageMemory.prompts;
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
  const listedRequests = new Set(input.snapshot?.items.map(({ request_id }) => request_id));
  const prompts = new Map<string, RememberedPrompt>();
  for (const entry of input.recent) {
    const id = entry.draft.id;
    if (!promptTextRetained(entry)) continue;
    const links = entry.queue_delivery_links;
    const sent = sentVoice.get(id);
    if (links?.status === "ready" && sent && result.sourceBound && input.snapshot) {
      const deliveries = sent.destinations.flatMap((destination) => {
        const delivery = links.deliveries.find(
          ({ delivery_id, queue_request_id }) =>
            delivery_id === destination.deliveryId &&
            queue_request_id === destination.queueRequestId,
        );
        return delivery
          ? [
              {
                deliveryId: delivery.delivery_id,
                queueRequestId: delivery.queue_request_id,
                threadId: delivery.destination.thread_id,
                backend: delivery.destination.backend,
                instance: delivery.destination.instance,
                projectId: delivery.destination.project_id,
                sentAt: destination.handoff?.sentAt ?? null,
              },
            ]
          : [];
      });
      if (deliveries.length > 0) {
        prompts.set(id, {
          deliveries,
          complete: !queuedVoice.has(id) && links.unlinked_delivery_count === 0,
          observedAt: input.snapshot.observed_at_ms,
        });
        continue;
      }
    }
    const remembered = carried.get(id);
    if (!remembered || links?.reason === "invalid_receipt") continue;
    if (
      links?.status === "ready" &&
      remembered.deliveries.some(
        (delivery) => !links.deliveries.some((link) => matchesRememberedDelivery(link, delivery)),
      )
    )
      continue;
    // A listed request the current evidence cannot pair breaks the chain. Keep absent
    // requests as historical evidence, which cannot reestablish a current pairing.
    const deliveries = remembered.deliveries.filter(
      (delivery) =>
        !listedRequests.has(delivery.queueRequestId) ||
        sent?.destinations.some(({ queueRequestId }) => queueRequestId === delivery.queueRequestId),
    );
    if (deliveries.length === 0) continue;
    prompts.set(
      id,
      deliveries.length === remembered.deliveries.length
        ? remembered
        : { ...remembered, deliveries, complete: false },
    );
  }
  return { source: source ?? previous.source, prompts };
}
