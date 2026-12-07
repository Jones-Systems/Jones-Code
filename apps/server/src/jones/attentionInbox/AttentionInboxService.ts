import {
  type AttentionInboxEvent,
  AttentionInboxItem,
  type AttentionInboxItemKey,
  type AttentionInboxSnapshot,
  AttentionInboxError,
  attentionInboxItemKey,
  isVoiceIngressChannel,
  ProviderRequestKind,
  type OrchestrationV2ThreadShell,
  type RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { GuardHoldService } from "../destructiveGuardHold/GuardHoldService.ts";
import {
  ExternalRequestService,
  type ExternalRequestActor,
} from "../externalRequests/ExternalRequestService.ts";
import { IngressProvenanceService } from "../ingressProvenance/IngressProvenanceService.ts";

export class AttentionInbox extends Context.Service<
  AttentionInbox,
  {
    readonly snapshot: Effect.Effect<AttentionInboxSnapshot, AttentionInboxError>;
    /** A snapshot, then only what changed. A client that falls behind resubscribes for a snapshot. */
    readonly events: Stream.Stream<AttentionInboxEvent, AttentionInboxError>;
    readonly withExternalRequests?: (actor: ExternalRequestActor) => {
      readonly snapshot: Effect.Effect<AttentionInboxSnapshot, AttentionInboxError>;
      readonly events: Stream.Stream<AttentionInboxEvent, AttentionInboxError>;
    };
  }
>()("t3/jones/attentionInbox/AttentionInboxService/AttentionInbox") {}

const isProviderRequestKind = Schema.is(ProviderRequestKind);
const REFRESH_INTERVAL = Duration.seconds(2);
/** Thread shells are the costly part of a refresh; many subscribers share one read this often. */
const SHELL_READ_MIN_AGE_MILLIS = 1_500;

const sameItem = Schema.toEquivalence(AttentionInboxItem);
const sameItems = Schema.toEquivalence(Schema.Array(AttentionInboxItem));

const excerpt = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** Guard holds first, then the oldest waiting request first. Pure so the order is testable. */
export const compareAttentionInboxItems = (left: AttentionInboxItem, right: AttentionInboxItem) => {
  const byKind = Number(right.kind === "guard_hold") - Number(left.kind === "guard_hold");
  if (byKind !== 0) return byKind;
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
  return left.itemId < right.itemId ? -1 : left.itemId > right.itemId ? 1 : 0;
};

/** What changed between two ordered lists, as the events a subscriber applies in order. */
export const diffAttentionInbox = (
  previous: ReadonlyArray<AttentionInboxItem>,
  next: ReadonlyArray<AttentionInboxItem>,
  revision: number,
): ReadonlyArray<AttentionInboxEvent> => {
  const before = new Map(previous.map((item) => [attentionInboxItemKey(item), item] as const));
  const after = new Map(next.map((item) => [attentionInboxItemKey(item), item] as const));
  const events: Array<AttentionInboxEvent> = [];
  for (const [key, item] of before) {
    if (after.has(key)) continue;
    const itemKey: AttentionInboxItemKey = {
      environmentId: item.environmentId,
      kind: item.kind,
      itemId: item.itemId,
    };
    events.push({ type: "remove", revision, key: itemKey });
  }
  for (const [key, item] of after) {
    const earlier = before.get(key);
    if (earlier === undefined || !sameItem(earlier, item))
      events.push({ type: "upsert", revision, item });
  }
  return events;
};

const active = (thread: Pick<OrchestrationV2ThreadShell, "archivedAt" | "deletedAt">) =>
  thread.archivedAt === null && thread.deletedAt === null;

const make = Effect.gen(function* () {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const projections = yield* ProjectionStoreV2;
  const holds = yield* GuardHoldService;
  const provenance = yield* Effect.serviceOption(IngressProvenanceService);
  const external = Option.getOrUndefined(yield* Effect.serviceOption(ExternalRequestService));
  const environmentId = yield* environment.getEnvironmentId;
  const storageError = () => new AttentionInboxError({ code: "storage_unavailable" });

  // Each negotiated view compares only the items it can emit.
  const initialRevision = yield* Clock.currentTimeMillis;
  const newState = () =>
    Ref.make<{
      readonly revision: number;
      readonly items: ReadonlyArray<AttentionInboxItem>;
    }>({ revision: initialRevision, items: [] });
  const state = yield* newState();
  const externalState = yield* newState();
  const shellItems = yield* Ref.make<{
    readonly readAt: number;
    readonly items: ReadonlyArray<AttentionInboxItem>;
  }>({ readAt: Number.NEGATIVE_INFINITY, items: [] });

  const requestTaint = Effect.fn("AttentionInbox.requestTaint")(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    if (Option.isNone(provenance)) return {};
    return yield* provenance.value.lineageForRequest(threadId, requestId).pipe(
      Effect.map((lineage) => ({
        voiceTainted: lineage !== undefined && isVoiceIngressChannel(lineage.channel),
        ...(lineage?.externalRequestId === undefined ? {} : { externalTainted: true }),
      })),
      Effect.orElseSucceed(() => ({})),
    );
  });

  const pendingRequestItem = Effect.fn("AttentionInbox.pendingRequestItem")(function* (
    thread: OrchestrationV2ThreadShell,
  ) {
    const request = thread.pendingRuntimeRequest;
    if (request === null) return undefined;
    const base = {
      environmentId,
      threadId: thread.id,
      threadTitle: thread.title,
      projectId: thread.projectId,
      createdAt: DateTime.formatIso(request.createdAt),
      itemId: request.id as string,
    };
    const context = yield* projections.getRuntimeResponseContext(thread.id, request.id);
    if (context.request !== undefined) {
      const kind = context.request.kind;
      if (kind === "user_input") {
        const item = context.item;
        const questions = item?.type === "user_input_request" ? item.questions : [];
        const first = questions[0];
        return {
          ...base,
          kind: "user_input",
          requestId: request.id,
          questionCount: questions.length,
          ...(first === undefined ? {} : { contextExcerpt: excerpt(first.question, 400) }),
        } satisfies AttentionInboxItem;
      }
      // Dynamic tool calls and auth refreshes are not approvals the owner gives here.
      if (!isProviderRequestKind(kind)) return undefined;
      const prompt = context.item?.type === "approval_request" ? context.item.prompt : undefined;
      const taint = yield* requestTaint(thread.id, request.id);
      return {
        ...base,
        kind: "tool_approval",
        requestId: request.id,
        requestKind: kind,
        summary: excerpt(prompt ?? `Approve ${kind}`, 400),
        ...taint,
      } satisfies AttentionInboxItem;
    }
    // A card, not a runtime request: only a secret card is offered, and never as a question.
    const turnItem = yield* projections.getTurnItem({
      threadId: thread.id,
      itemId: TurnItemId.make(request.id),
    });
    if (turnItem?.type !== "secret_request" || turnItem.secretStatus !== "pending")
      return undefined;
    return {
      ...base,
      kind: "secret_request",
      turnItemId: turnItem.id,
      label: excerpt(turnItem.label, 240),
    } satisfies AttentionInboxItem;
  });

  const readShellItems = Effect.gen(function* () {
    const shells = yield* yield* projections.readShellSnapshot({ location: "active" });
    const items: Array<AttentionInboxItem> = [];
    for (const thread of shells.threads) {
      if (!active(thread)) continue;
      const item = yield* pendingRequestItem(thread);
      if (item !== undefined) items.push(item);
    }
    return items;
  });

  const cachedShellItems = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(shellItems);
    if (now - cached.readAt < SHELL_READ_MIN_AGE_MILLIS) return cached.items;
    const items = yield* readShellItems;
    yield* Ref.set(shellItems, { readAt: now, items });
    return items;
  });

  const collect = Effect.gen(function* () {
    const items: Array<AttentionInboxItem> = [...(yield* cachedShellItems)];
    const pendingHolds = yield* holds.list({ statuses: ["pending"] });
    for (const hold of pendingHolds) {
      const thread = yield* projections.getThreadShell(hold.threadId);
      if (thread === null || !active(thread)) continue;
      items.push({
        environmentId,
        kind: "guard_hold",
        itemId: hold.holdId,
        threadId: thread.id,
        threadTitle: thread.title,
        projectId: thread.projectId,
        createdAt: hold.createdAt,
        hold,
      });
    }
    return items;
  }).pipe(Effect.mapError(storageError));

  const view = (actor?: ExternalRequestActor) => {
    const snapshot: AttentionInbox["Service"]["snapshot"] = Effect.gen(function* () {
      const items = yield* collect;
      if (actor !== undefined && external !== undefined) {
        const requests = yield* external.list(actor, { statuses: ["pending"] });
        for (const request of requests)
          items.push({
            environmentId,
            kind: "external_request",
            itemId: request.requestId,
            createdAt: request.receivedAt,
            request,
          });
      }
      items.sort(compareAttentionInboxItems);
      const generatedAt = DateTime.formatIso(yield* DateTime.now);
      const next = yield* Ref.modify(actor === undefined ? state : externalState, (current) => {
        const revision = sameItems(current.items, items) ? current.revision : current.revision + 1;
        const updated = { revision, items };
        return [updated, updated] as const;
      });
      return { environmentId, revision: next.revision, generatedAt, items };
    }).pipe(Effect.mapError(storageError));

    const events: AttentionInbox["Service"]["events"] = Stream.unwrap(
      Effect.gen(function* () {
        const first = yield* snapshot;
        const last = yield* Ref.make(first);
        const opening: AttentionInboxEvent = { type: "snapshot", snapshot: first };
        const inboxTriggers = Stream.merge(holds.changes, Stream.tick(REFRESH_INTERVAL));
        const triggers =
          actor !== undefined && external !== undefined
            ? Stream.merge(inboxTriggers, external.changes)
            : inboxTriggers;
        const deltas = triggers.pipe(
          Stream.mapEffect(() =>
            Effect.gen(function* () {
              const next = yield* snapshot;
              const previous = yield* Ref.getAndSet(last, next);
              return next.revision === previous.revision
                ? []
                : diffAttentionInbox(previous.items, next.items, next.revision);
            }),
          ),
          Stream.flattenIterable,
        );
        return Stream.concat(Stream.make(opening), deltas);
      }),
    );
    return { snapshot, events };
  };

  return AttentionInbox.of({
    ...view(),
    withExternalRequests: view,
  });
});

export const layer = Layer.effect(AttentionInbox, make);
