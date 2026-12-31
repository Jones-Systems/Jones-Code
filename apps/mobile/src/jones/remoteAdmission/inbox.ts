import {
  bindingKey,
  createReviewController,
  type Item,
  type ReviewState,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import {
  createCanonicalReviewClient,
  type ReviewTransport,
} from "@t3tools/client-runtime/jones/remoteAdmission/adapter";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);
const label = (value: unknown) =>
  text(value)
    ?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .trim() || null;

// Advisory titles and message text never route a card or select its receiver.
export function requestDetails({ record }: Item) {
  const { payload, identity } = record.envelope;
  const data = object(payload);
  const invocation = new Map(Object.entries(object(data.invocation)));
  const client = object(invocation.get("client"));
  const origin = object(client.remoteOrigin);
  const thread = object(origin.thread);
  const bound =
    identity.linkId !== null &&
    client.sessionId === identity.linkId &&
    origin.linkSessionId === client.sessionId;
  const params = object(data.params);
  const context = object(object(data.advisory).requestContext);
  const reported = object(context.thread);
  return {
    sourceId: bound ? text(origin.environmentId) : null,
    threadId: bound ? text(thread.threadId) : null,
    source: label(client.label) ?? (bound ? label(origin.environmentId) : null),
    thread:
      (bound ? (label(thread.title) ?? label(thread.threadId)) : null) ??
      label(reported.title) ??
      label(reported.threadId),
    title: label(params.title),
    message:
      text(params.message) ??
      text(params.prompt) ??
      text(params.text) ??
      text(object(object(data.target).scheduled).prompt),
    parameters: data.params ?? payload,
  };
}

export function fromThread(item: Item, ref: ScopedThreadRef) {
  const details = requestDetails(item);
  return details.sourceId === ref.environmentId && details.threadId === ref.threadId;
}

export function phoneReview(transport: ReviewTransport) {
  const client = createCanonicalReviewClient({
    ...transport,
    async capabilities() {
      const response = await transport.capabilities();
      return {
        ...response,
        principal: {
          canDecide: response.features.reviewV2 && response.principal.canDecideOnce === true,
        },
        features: {
          ...response.features,
          grants: false,
          grantRestore: false,
          launchRetry: false,
          recoveredResult: false,
        },
      };
    },
  });
  return createReviewController(client);
}

export type PhoneReview = ReturnType<typeof phoneReview>;

export function requestState(state: ReviewState, item: Item) {
  const key = bindingKey(item.record);
  if (state.pending.has(key)) return "sending";
  if (state.uncertain.has(key)) return "unknown";
  if (item.record.status === "denied") return "denied";
  if (item.record.status === "cancelled") return "cancelled";
  if (item.record.status !== "held") {
    if (item.outcome === "created") {
      const stages = item.launchResult?.stages;
      if (stages?.preparation === "failed" || stages?.providerProgress === "failed")
        return "failed";
      if (stages?.initialMessage === "refused") return "messageRefused";
      if (stages?.initialMessage === "unconfirmed") return "messageUnknown";
    }
    return item.outcome ?? "unknown";
  }
  if (state.loadFailed || !state.capabilities?.canDecide) return "unavailable";
  if (!state.page?.records.some((entry) => bindingKey(entry.record) === key)) return "missing";
  return state.policyRevision !== item.record.envelope.receiverPolicy.revision ? "changed" : "held";
}

// A decision removes the row from Current. Keep only outcomes for holds seen on this phone,
// not every unrelated operation delivered by the receiver's change feed.
export function visibleRequests(previous: readonly Item[], state: ReviewState): readonly Item[] {
  if (!state.capabilities?.canDecide) return [];
  const live = state.page?.records ?? [];
  const keys = new Set(live.map(({ record }) => bindingKey(record)));
  const prior = previous.filter(({ record }) => !keys.has(bindingKey(record)));
  const retained = prior.map((item) => state.resolvedItems[bindingKey(item.record)] ?? item);
  return [
    ...live.map((item) => state.resolvedItems[bindingKey(item.record)] ?? item),
    ...retained.filter(
      (item) =>
        state.uncertain.has(bindingKey(item.record)) || state.pending.has(bindingKey(item.record)),
    ),
    ...retained
      .filter(
        (item) =>
          !state.uncertain.has(bindingKey(item.record)) &&
          !state.pending.has(bindingKey(item.record)),
      )
      .slice(0, 10),
  ];
}
