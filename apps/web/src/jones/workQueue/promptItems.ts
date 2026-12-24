import type { WorkQueueMetadata } from "@t3tools/contracts/jones/workQueueMetadata";
import type {
  VoiceReviewDraft,
  VoiceReviewQueueDelivery,
  VoiceReviewRecentEntry,
} from "@t3tools/contracts/voiceReview";
import { classifySentPrompts } from "./classifySentPrompts";
import {
  matchesRememberedDelivery,
  promptStageSource,
  promptTextRetained,
  type PromptStageMemory,
  type RememberedDelivery,
} from "./promptStageMemory";
import type { ConfirmedSentPrompt } from "./SentPrompts";

/**
 * The Prompts item model: one prompt in one stage. Placement reuses `classifySentPrompts`, so
 * nothing reaches Sent on weaker evidence. Deleted and expired voice entries never enter
 * Queued, and a remembered pairing keeps a proved voice row in Sent when links are lost, or,
 * marked "remembered", when a trusted sample from the same source no longer lists its requests.
 */

export type PromptStage = "pending" | "queued" | "sent";
export type WorkQueueItem = WorkQueueMetadata["items"][number];

export type PromptTextState =
  | { readonly kind: "available"; readonly text: string }
  | { readonly kind: "deleted" | "expired" | "unavailable" | "not_carried" };

export interface PromptDestination {
  readonly key: string;
  readonly deliveryId: string | null;
  readonly queueRequestId: string | null;
  readonly threadId: string | null;
  /** The environment the queue says owns the thread; null when only the voice source named it. */
  readonly targetEnvironmentRef: string | null;
  readonly targetHostId: string | null;
  readonly backend: string | null;
  readonly instance: string | null;
  /** The queue request this delivery is proved to be, or the request itself for queue items. */
  readonly queueItem: WorkQueueItem | null;
  readonly handoff: ConfirmedSentPrompt | null;
  /** Remembered rows only: when an earlier sample confirmed this destination's handoff. */
  readonly rememberedSentAt?: number | null | undefined;
}

export interface PromptItem {
  readonly key: string;
  readonly stage: PromptStage;
  readonly origin: "voice" | "queue";
  readonly draft: VoiceReviewDraft | null;
  readonly entry: VoiceReviewRecentEntry | null;
  readonly text: PromptTextState;
  readonly destinations: readonly PromptDestination[];
  /** Deliveries the voice source reported without a queue link; null when it cannot say. */
  readonly unlinkedDeliveries: number | null;
  /** Milliseconds for ordering and display: capture, submission or handoff time. */
  readonly time: number | null;
  readonly timeKind: "captured" | "submitted" | "handoff" | null;
  /**
   * Sent only. "current": this sample confirms every destination. "remembered": an earlier
   * sample in this tab confirmed the handoff and this trusted sample no longer lists it; such
   * a row has no receipt and is never counted as confirmed.
   */
  readonly confirmation?: "current" | "remembered" | undefined;
}

export interface PromptItemsInput {
  readonly drafts: readonly VoiceReviewDraft[];
  readonly recent: readonly VoiceReviewRecentEntry[];
  readonly snapshot: WorkQueueMetadata | null;
  readonly nativeEnvironmentId: string | null;
  /** Pairings proved Sent by earlier samples in this session; see `promptStageMemory`. */
  readonly memory?: PromptStageMemory | undefined;
  /** The preceding queue observation already held by the view, for current pairing continuity. */
  readonly previousSnapshot?: WorkQueueMetadata | null;
  /**
   * The queue sample is fresh, complete and from a readable source, so a request it does not
   * list has left the queue. Required before a remembered pairing may stand without a receipt.
   */
  readonly queueSampleTrusted?: boolean | undefined;
}

export interface PromptItemsResult {
  readonly pending: readonly PromptItem[];
  readonly queued: readonly PromptItem[];
  readonly sent: readonly PromptItem[];
  /** Some confirmed entries were dropped because their receipt fields are incomplete. */
  readonly sentOmitted: boolean;
  readonly sourceBound: boolean;
  readonly confirmedRequests: ReadonlySet<string>;
}

const terminalDraftStates: ReadonlySet<string> = new Set(["released", "deleted", "expired"]);

export function voiceItemKey(draftId: string) {
  return `voice:${draftId}`;
}
export function queueItemKey(requestId: string) {
  return `queue:${requestId}`;
}

export function hasConfirmedHandoff(entry: ConfirmedSentPrompt) {
  return (
    entry.confirmation?.status === "confirmed" &&
    entry.confirmation.kind === "handoff-receipt" &&
    typeof entry.confirmation.receiptId === "string" &&
    entry.confirmation.receiptId.trim().length > 0 &&
    typeof entry.confirmation.source === "string" &&
    entry.confirmation.source.trim().length > 0 &&
    Number.isFinite(new Date(entry.sentAt).getTime())
  );
}

function parseTime(iso: string | null | undefined) {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
}

function draftText(draft: VoiceReviewDraft): PromptTextState {
  return draft.text === null ? { kind: "unavailable" } : { kind: "available", text: draft.text };
}

function entryText(entry: VoiceReviewRecentEntry): PromptTextState {
  if (entry.text_state === "available")
    return entry.text === null ? { kind: "unavailable" } : { kind: "available", text: entry.text };
  return { kind: entry.text_state };
}

function payloadDigest(item: WorkQueueItem) {
  return "payload_sha256" in item ? item.payload_sha256 : null;
}

/** Two samples describe the same trusted queue request and native receipt. */
function continuesQueueReceipt(
  previous: WorkQueueItem | undefined,
  current: WorkQueueItem | undefined,
) {
  if (!previous || !current || payloadDigest(previous) !== payloadDigest(current)) return false;
  const before = "native_handoff" in previous ? previous.native_handoff : null;
  const after = "native_handoff" in current ? current.native_handoff : null;
  return (
    before &&
    after &&
    before.command_id === after.command_id &&
    before.message_id === after.message_id &&
    previous.target?.host_id === current.target?.host_id &&
    previous.target?.environment_ref === current.target?.environment_ref &&
    previous.target?.thread_id === current.target?.thread_id
  );
}

type LinkedDelivery = Pick<
  VoiceReviewQueueDelivery,
  "delivery_id" | "queue_request_id" | "destination"
>;

function rememberedDelivery(remembered: RememberedDelivery): LinkedDelivery {
  return {
    delivery_id: remembered.deliveryId,
    queue_request_id: remembered.queueRequestId,
    destination: {
      backend: remembered.backend ?? "",
      instance: remembered.instance ?? "",
      thread_id: remembered.threadId,
      project_id: remembered.projectId,
    },
  };
}

function deliveryDestination(
  delivery: LinkedDelivery,
  queueItem: WorkQueueItem | null,
  handoff: ConfirmedSentPrompt | null,
  rememberedSentAt?: number | null,
): PromptDestination {
  return {
    key: delivery.delivery_id,
    deliveryId: delivery.delivery_id,
    queueRequestId: delivery.queue_request_id,
    threadId: delivery.destination.thread_id,
    targetEnvironmentRef: queueItem?.target?.environment_ref ?? null,
    targetHostId: queueItem?.target?.host_id ?? null,
    backend: delivery.destination.backend || null,
    instance: delivery.destination.instance || null,
    queueItem,
    handoff,
    ...(rememberedSentAt === undefined ? {} : { rememberedSentAt }),
  };
}

function requestDestination(
  item: WorkQueueItem,
  handoff: ConfirmedSentPrompt | null,
): PromptDestination {
  return {
    key: item.request_id,
    deliveryId: null,
    queueRequestId: item.request_id,
    threadId: item.target?.thread_id ?? handoff?.target.threadId ?? null,
    targetEnvironmentRef: item.target?.environment_ref ?? null,
    targetHostId: item.target?.host_id ?? null,
    backend: null,
    instance: null,
    queueItem: item,
    handoff,
  };
}

function unlinkedCount(entry: VoiceReviewRecentEntry) {
  const links = entry.queue_delivery_links;
  return links?.status === "ready" ? (links.unlinked_delivery_count ?? null) : null;
}

/**
 * Pairs each unconfirmed queue request with at most one voice delivery, under the same rule
 * `classifySentPrompts` applies before attaching voice text to a Sent row: the queue source is
 * bound to this native environment, the request targets that environment on the source host,
 * and exactly one delivery shares the request ID, payload digest and destination thread.
 */
function linkQueuedDeliveries(
  snapshot: WorkQueueMetadata | null,
  entries: readonly VoiceReviewRecentEntry[],
  nativeEnvironmentId: string | null,
  sourceBound: boolean,
  confirmed: ReadonlySet<string>,
) {
  const linked = new Map<string, WorkQueueItem>();
  if (!snapshot || !sourceBound || nativeEnvironmentId === null) return linked;
  const linksByRequest = new Map<
    string,
    { entry: VoiceReviewRecentEntry; delivery: VoiceReviewQueueDelivery }[]
  >();
  for (const entry of entries) {
    if (entry.queue_delivery_links?.status !== "ready") continue;
    for (const delivery of entry.queue_delivery_links.deliveries) {
      const links = linksByRequest.get(delivery.queue_request_id) ?? [];
      links.push({ entry, delivery });
      linksByRequest.set(delivery.queue_request_id, links);
    }
  }
  for (const item of snapshot.items) {
    if (confirmed.has(item.request_id)) continue;
    const digest = payloadDigest(item);
    if (
      !item.target ||
      !digest ||
      item.target.environment_ref !== nativeEnvironmentId ||
      item.target.host_id !== snapshot.source.host_id
    )
      continue;
    const candidates = (linksByRequest.get(item.request_id) ?? []).filter(
      ({ delivery }) =>
        delivery.payload_sha256 === digest &&
        delivery.destination.thread_id === item.target?.thread_id,
    );
    const match = candidates.length === 1 ? candidates[0] : undefined;
    if (match) linked.set(`${match.entry.draft.id}\0${match.delivery.delivery_id}`, item);
  }
  return linked;
}

export function pendingPromptItem(draft: VoiceReviewDraft): PromptItem {
  return {
    key: voiceItemKey(draft.id),
    stage: "pending",
    origin: "voice",
    draft,
    entry: null,
    text: draftText(draft),
    destinations: [],
    unlinkedDeliveries: null,
    time: parseTime(draft.created_at),
    timeKind: "captured",
  };
}

export function buildPromptItems(input: PromptItemsInput): PromptItemsResult {
  const {
    drafts,
    recent,
    snapshot,
    nativeEnvironmentId,
    memory,
    previousSnapshot,
    queueSampleTrusted,
  } = input;
  const pending = drafts
    .filter((draft) => !terminalDraftStates.has(draft.state))
    .map(pendingPromptItem);

  const classified = classifySentPrompts(snapshot, recent, nativeEnvironmentId);
  const requests = new Map((snapshot?.items ?? []).map((item) => [item.request_id, item]));

  const duplicateIds = new Set<string>();
  const seenIds = new Set<string>();
  for (const entry of recent) {
    if (seenIds.has(entry.draft.id)) duplicateIds.add(entry.draft.id);
    seenIds.add(entry.draft.id);
  }
  const voiceForRequest = new Map<
    string,
    { entry: VoiceReviewRecentEntry; delivery: LinkedDelivery }
  >();
  for (const [request, match] of classified.matchedVoice) {
    if (!duplicateIds.has(match.entry.draft.id)) voiceForRequest.set(request, match);
  }

  const confirmedEntries = classified.sent.filter(hasConfirmedHandoff);
  const sentOmitted = confirmedEntries.length !== classified.sent.length;

  // A prompt whose links went missing while its text is still retained keeps the pairing an
  // earlier sample proved, but only for requests this sample still confirms on the same
  // thread, environment and host. Memory alone never makes a row currently confirmed.
  const heldInSent = new Set<string>();
  if (
    memory &&
    snapshot &&
    classified.sourceBound &&
    memory.source !== null &&
    memory.source === promptStageSource(snapshot, nativeEnvironmentId) &&
    previousSnapshot &&
    memory.source === promptStageSource(previousSnapshot, nativeEnvironmentId) &&
    snapshot.observed_at_ms >= previousSnapshot.observed_at_ms
  ) {
    const priorRequests = new Map(previousSnapshot.items.map((item) => [item.request_id, item]));
    const confirmedIds = new Set(confirmedEntries.map((handoff) => handoff.id));
    for (const entry of classified.remainingVoice) {
      const remembered = memory.prompts.get(entry.draft.id);
      if (
        !remembered ||
        duplicateIds.has(entry.draft.id) ||
        entry.queue_delivery_links?.status === "ready" ||
        entry.queue_delivery_links?.reason === "invalid_receipt" ||
        !promptTextRetained(entry)
      )
        continue;
      const confirmed = remembered.deliveries.filter((delivery) => {
        const item = requests.get(delivery.queueRequestId);
        return (
          confirmedIds.has(delivery.queueRequestId) &&
          !voiceForRequest.has(delivery.queueRequestId) &&
          continuesQueueReceipt(priorRequests.get(delivery.queueRequestId), item) &&
          item?.target?.thread_id === delivery.threadId &&
          item.target.environment_ref === nativeEnvironmentId &&
          item.target.host_id === snapshot.source.host_id
        );
      });
      for (const delivery of confirmed)
        voiceForRequest.set(delivery.queueRequestId, {
          entry,
          delivery: rememberedDelivery(delivery),
        });
      if (remembered.complete && confirmed.length === remembered.deliveries.length)
        heldInSent.add(entry.draft.id);
    }
  }
  // A complete remembered pairing whose requests a trusted sample from the same source no
  // longer lists at all stays in Sent as "confirmed earlier". A listed request, present but
  // unconfirmed or on another thread, contradicts nothing remembered yet, so the row stays
  // under Queued; so do untrusted samples, other sources and text past retention.
  const rememberedSent = new Map<
    string,
    { entry: VoiceReviewRecentEntry; deliveries: readonly RememberedDelivery[] }
  >();
  if (
    memory &&
    snapshot &&
    queueSampleTrusted === true &&
    classified.sourceBound &&
    memory.source !== null &&
    memory.source === promptStageSource(snapshot, nativeEnvironmentId)
  ) {
    const listed = new Set(snapshot.items.map((item) => item.request_id));
    const recentById = new Map(recent.map((entry) => [entry.draft.id, entry]));
    for (const entry of classified.remainingVoice) {
      const id = entry.draft.id;
      const remembered = memory.prompts.get(id);
      if (
        !remembered?.complete ||
        remembered.deliveries.length === 0 ||
        snapshot.observed_at_ms <= remembered.observedAt ||
        entry.queue_delivery_links?.reason === "invalid_receipt" ||
        heldInSent.has(id) ||
        duplicateIds.has(id) ||
        !promptTextRetained(entry) ||
        remembered.deliveries.some(
          (delivery) =>
            listed.has(delivery.queueRequestId) || voiceForRequest.has(delivery.queueRequestId),
        )
      )
        continue;
      const links = recentById.get(id)?.queue_delivery_links;
      if (links?.status === "ready") {
        if (
          links.unlinked_delivery_count !== 0 ||
          links.deliveries.length !== remembered.deliveries.length ||
          !remembered.deliveries.every((delivery) =>
            links.deliveries.some((link) => matchesRememberedDelivery(link, delivery)),
          )
        )
          continue;
      }
      rememberedSent.set(id, { entry, deliveries: remembered.deliveries });
    }
  }
  const sentByVoice = new Map<
    string,
    { entry: VoiceReviewRecentEntry; destinations: PromptDestination[] }
  >();
  const sent: PromptItem[] = [];
  for (const handoff of confirmedEntries) {
    const queueItem = requests.get(handoff.id) ?? null;
    const voice = voiceForRequest.get(handoff.id);
    if (voice) {
      const destination = deliveryDestination(voice.delivery, queueItem, handoff);
      const group = sentByVoice.get(voice.entry.draft.id);
      if (group) group.destinations.push(destination);
      else
        sentByVoice.set(voice.entry.draft.id, { entry: voice.entry, destinations: [destination] });
      continue;
    }
    sent.push({
      key: queueItemKey(handoff.id),
      stage: "sent",
      origin: "queue",
      draft: null,
      entry: null,
      text: { kind: "not_carried" },
      destinations: queueItem
        ? [requestDestination(queueItem, handoff)]
        : [
            {
              key: handoff.id,
              deliveryId: null,
              queueRequestId: handoff.id,
              threadId: handoff.target.threadId,
              targetEnvironmentRef: null,
              targetHostId: null,
              backend: null,
              instance: null,
              queueItem: null,
              handoff,
            },
          ],
      unlinkedDeliveries: null,
      time: handoff.sentAt,
      timeKind: "handoff",
      confirmation: "current",
    });
  }
  for (const { entry, destinations } of sentByVoice.values()) {
    sent.push({
      key: voiceItemKey(entry.draft.id),
      stage: "sent",
      origin: "voice",
      draft: entry.draft,
      entry,
      text: entryText(entry),
      destinations,
      unlinkedDeliveries: unlinkedCount(entry),
      time: Math.max(...destinations.map((destination) => destination.handoff?.sentAt ?? 0)),
      timeKind: "handoff",
      confirmation: "current",
    });
  }
  for (const { entry, deliveries } of rememberedSent.values()) {
    const times = deliveries.flatMap((delivery) =>
      delivery.sentAt === null ? [] : [delivery.sentAt],
    );
    const time = times.length > 0 ? Math.max(...times) : null;
    sent.push({
      key: voiceItemKey(entry.draft.id),
      stage: "sent",
      origin: "voice",
      draft: entry.draft,
      entry,
      text: entryText(entry),
      // No queue item and no receipt: nothing in this sample proves the handoff.
      destinations: deliveries.map((delivery) =>
        deliveryDestination(rememberedDelivery(delivery), null, null, delivery.sentAt),
      ),
      unlinkedDeliveries: unlinkedCount(entry),
      time,
      timeKind: time === null ? null : "handoff",
      confirmation: "remembered",
    });
  }

  const linked = linkQueuedDeliveries(
    snapshot,
    classified.remainingVoice,
    nativeEnvironmentId,
    classified.sourceBound,
    classified.confirmedRequests,
  );
  const absorbed = new Set<string>();
  const queued: PromptItem[] = [];
  const listedDeliveries = new Map(
    recent.map((entry) => [
      entry.draft.id,
      entry.queue_delivery_links?.status === "ready"
        ? entry.queue_delivery_links.deliveries.length
        : 0,
    ]),
  );
  for (const entry of classified.remainingVoice) {
    if (entry.draft.state !== "released" && entry.command_id === null) continue;
    // Deleted and expired prompts are not waiting. Any queue request they produced is shown
    // once below, in the stage its sample proves.
    if (
      entry.draft.state === "deleted" ||
      entry.draft.state === "expired" ||
      entry.text_state === "deleted" ||
      entry.text_state === "expired"
    )
      continue;
    if (heldInSent.has(entry.draft.id) || rememberedSent.has(entry.draft.id)) continue;
    const links = entry.queue_delivery_links;
    const direct = entry.direct_delivery_receipts ?? [];
    if (
      direct.length > 0 &&
      direct.every((receipt) => receipt.failureCategory == null) &&
      (links === null ||
        (links?.status === "ready" &&
          links.deliveries.length === 0 &&
          links.unlinked_delivery_count === 0))
    ) {
      if (!sentByVoice.has(entry.draft.id)) {
        sent.push({
          key: voiceItemKey(entry.draft.id),
          stage: "sent",
          origin: "voice",
          draft: entry.draft,
          entry,
          text: entryText(entry),
          destinations: [],
          unlinkedDeliveries: 0,
          time: parseTime(entry.draft.created_at),
          timeKind: "captured",
          confirmation: "current",
        });
      }
      continue;
    }
    // An older voice source omits the unlinked count. When every delivery it listed was
    // proved Sent, nothing is left to wait in Queued.
    if (
      links?.status === "ready" &&
      links.deliveries.length === 0 &&
      links.unlinked_delivery_count === undefined &&
      (listedDeliveries.get(entry.draft.id) ?? 0) > 0
    )
      continue;
    const deliveries = links?.status === "ready" ? links.deliveries : [];
    const destinations = deliveries.map((delivery) => {
      const queueItem = linked.get(`${entry.draft.id}\0${delivery.delivery_id}`) ?? null;
      if (queueItem) absorbed.add(queueItem.request_id);
      return deliveryDestination(delivery, queueItem, null);
    });
    const submitted = destinations.reduce<number | null>((latest, destination) => {
      const timestamp = destination.queueItem?.submitted_at_ms;
      return timestamp == null ? latest : latest === null ? timestamp : Math.max(latest, timestamp);
    }, null);
    queued.push({
      key: voiceItemKey(entry.draft.id),
      stage: "queued",
      origin: "voice",
      draft: entry.draft,
      entry,
      text: entryText(entry),
      destinations,
      unlinkedDeliveries: unlinkedCount(entry),
      time: submitted ?? parseTime(entry.draft.created_at),
      timeKind: submitted === null ? "captured" : "submitted",
    });
  }
  for (const item of snapshot?.items ?? []) {
    if (classified.confirmedRequests.has(item.request_id) || absorbed.has(item.request_id))
      continue;
    queued.push({
      key: queueItemKey(item.request_id),
      stage: "queued",
      origin: "queue",
      draft: null,
      entry: null,
      text: { kind: "not_carried" },
      destinations: [requestDestination(item, null)],
      unlinkedDeliveries: null,
      time: item.submitted_at_ms,
      timeKind: item.submitted_at_ms === null ? null : "submitted",
    });
  }

  return {
    pending,
    queued,
    sent,
    sentOmitted,
    sourceBound: classified.sourceBound,
    confirmedRequests: classified.confirmedRequests,
  };
}

/** Search across every stage for an item key, used by deep links. */
export function findPromptItem(result: PromptItemsResult, key: string) {
  for (const stage of ["pending", "queued", "sent"] as const) {
    const item = result[stage].find((candidate) => candidate.key === key);
    if (item) return item;
  }
  return null;
}
