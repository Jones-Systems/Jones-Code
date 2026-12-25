// oxlint-disable effecttsgo/node-builtin-import -- a synchronous, non-secret digest keeps the bounded item ID a pure function of the request ID.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ATTENTION_INBOX_ITEM_ID_MAX_LENGTH,
  type AttentionInboxEvent,
  AttentionInboxItem,
  type AttentionInboxItemKey,
  type AttentionInboxSnapshot,
  AttentionInboxError,
  attentionInboxItemKey,
} from "@t3tools/contracts/jones/attentionInbox";
import type { DestructiveGuardHold } from "@t3tools/contracts/jones/destructiveGuardHold";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as RcRef from "effect/RcRef";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { GuardHoldService } from "../destructiveGuardHold/GuardHoldService.ts";
import { IngressProvenanceService } from "../ingressProvenance/IngressProvenanceService.ts";
import { backgroundRead } from "../serverParallelism/readClassification.ts";
import { attentionInboxImpact } from "./changes.ts";
import {
  type AttentionReads,
  type AttentionThreads,
  type OpenThread,
  readAttentionThreads,
  readOpenThreads,
  readRunOrigins,
  withVoiceOrigin,
} from "./threadReads.ts";

export class AttentionInbox extends Context.Service<
  AttentionInbox,
  {
    readonly snapshot: Effect.Effect<AttentionInboxSnapshot, AttentionInboxError>;
    /** A snapshot, then only what changed. A client that falls behind resubscribes for a snapshot. */
    readonly events: Stream.Stream<AttentionInboxEvent, AttentionInboxError>;
  }
>()("t3/jones/attentionInbox/AttentionInboxService/AttentionInbox") {}

/** Events this close together become one refresh. An answer must be gone within two seconds. */
const EVENT_BATCH_WINDOW = Duration.millis(500);
/** A full read this often repairs anything an event did not report. */
const FULL_READ_INTERVAL_MILLIS = 60_000;
/** Spacing for the inputs without an event, and for retrying a failed refresh. */
const CHECK_INTERVAL_MILLIS = 2_000;
/** Threads are the costly part of a full read; callers this close together share one. */
const THREAD_READ_MIN_AGE_MILLIS = 1_500;

const sameItem = Schema.toEquivalence(AttentionInboxItem);
const sameItems = Schema.toEquivalence(Schema.Array(AttentionInboxItem));
const encodeItem = Schema.encodeUnknownExit(AttentionInboxItem);
/** An item the RPC cannot encode is warned about once per key; this caps the keys remembered. */
const MAX_WARNED_ITEM_KEYS = 1_024;

const ITEM_ID_DIGEST_PREFIX = "~sha256:";
const ITEM_ID_DIGEST_LENGTH = ITEM_ID_DIGEST_PREFIX.length + 64;

/**
 * An `itemId` within the published bound for any source identifier. One that fits is used as
 * it is; a longer one keeps a readable prefix and ends in the SHA-256 digest of the whole
 * identifier, so the same request always gets the same `itemId` and two requests do not share one.
 * The full identifier still travels in `requestId` or `turnItemId`, which a client answers with.
 */
export const boundedAttentionInboxItemId = (id: string): string => {
  if (id.length <= ATTENTION_INBOX_ITEM_ID_MAX_LENGTH) return id;
  const digest = NodeCrypto.createHash("sha256").update(id, "utf8").digest("hex");
  const prefix = id.slice(0, ATTENTION_INBOX_ITEM_ID_MAX_LENGTH - ITEM_ID_DIGEST_LENGTH);
  return `${prefix}${ITEM_ID_DIGEST_PREFIX}${digest}`;
};

/**
 * Splits items into those the RPC can encode and those it cannot. One item that breaks the
 * published contract must cost only that item, never the whole list or subscription.
 */
export const partitionEncodableAttentionInboxItems = (
  items: ReadonlyArray<AttentionInboxItem>,
): {
  readonly encodable: ReadonlyArray<AttentionInboxItem>;
  readonly rejected: ReadonlyArray<{ readonly item: AttentionInboxItem; readonly reason: string }>;
} => {
  const encodable: Array<AttentionInboxItem> = [];
  const rejected: Array<{ readonly item: AttentionInboxItem; readonly reason: string }> = [];
  for (const item of items) {
    const exit = encodeItem(item);
    if (Exit.isSuccess(exit)) encodable.push(item);
    else {
      const error = Cause.squash(exit.cause);
      rejected.push({ item, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { encodable, rejected };
};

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

interface InboxList {
  readonly revision: number;
  readonly items: ReadonlyArray<AttentionInboxItem>;
}

/** What the list is built from, as last read. */
interface KnownInputs {
  /** When every thread was last read together; negative infinity when that read cannot be trusted. */
  readonly readAt: number;
  readonly threads: AttentionThreads;
  readonly holds: ReadonlyArray<DestructiveGuardHold>;
  readonly holdThreads: ReadonlyMap<ThreadId, OpenThread>;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const projections = yield* ProjectionStoreV2;
  const sink = yield* EventSinkV2;
  const holds = yield* GuardHoldService;
  const provenance = Option.getOrUndefined(yield* Effect.serviceOption(IngressProvenanceService));
  const environmentId = yield* environment.getEnvironmentId;
  const storageError = () => new AttentionInboxError({ code: "storage_unavailable" });
  const reads: AttentionReads = {
    sql,
    environmentId,
    projections,
    provenance,
    itemIdOf: boundedAttentionInboxItemId,
  };

  // One read at a time, so `known` and `list` always describe the newest completed read.
  const reading = Semaphore.makeUnsafe(1);
  let known: KnownInputs = {
    readAt: Number.NEGATIVE_INFINITY,
    threads: new Map(),
    holds: [],
    holdThreads: new Map(),
  };
  // The revision rises only when the list does; it starts at the clock so a restart never goes back.
  let list: InboxList = { revision: yield* Clock.currentTimeMillis, items: [] };
  // Only the newest list matters to a subscriber: it compares that with what it last sent.
  const updates = yield* PubSub.sliding<Exit.Exit<InboxList, AttentionInboxError>>(1);
  const wake = yield* Queue.sliding<void>(1);

  const warnedItemKeys = new Set<string>();
  const warnUnencodable = (item: AttentionInboxItem, reason: string) =>
    Effect.suspend(() => {
      const key = attentionInboxItemKey(item);
      if (warnedItemKeys.has(key)) return Effect.void;
      if (warnedItemKeys.size >= MAX_WARNED_ITEM_KEYS) warnedItemKeys.clear();
      warnedItemKeys.add(key);
      return Effect.logWarning(
        "Attention inbox left out an item that does not fit the published contract",
      ).pipe(
        Effect.annotateLogs({
          kind: item.kind,
          threadIdLength: item.threadId.length,
          itemIdLength: item.itemId.length,
          reason,
        }),
      );
    });

  const readHolds = Effect.gen(function* () {
    const pending = yield* holds.list({ statuses: ["pending"] });
    const holdThreads = yield* readOpenThreads(sql, [
      ...new Set(pending.map((hold) => hold.threadId)),
    ]);
    return { holds: pending, holdThreads };
  });
  const readThreads = Effect.gen(function* () {
    const threads = yield* readAttentionThreads(reads);
    return { threads, readAt: yield* Clock.currentTimeMillis };
  });

  const settle = Effect.fnUntraced(function* (next: KnownInputs) {
    known = next;
    const all = [...next.threads.values()].flatMap((thread) => thread.items);
    for (const hold of next.holds) {
      const thread = next.holdThreads.get(hold.threadId);
      if (thread === undefined) continue;
      all.push({
        environmentId,
        kind: "guard_hold",
        itemId: boundedAttentionInboxItemId(hold.holdId),
        threadId: hold.threadId,
        threadTitle: thread.title,
        projectId: thread.projectId,
        createdAt: hold.createdAt,
        hold,
      });
    }
    const { encodable, rejected } = partitionEncodableAttentionInboxItems(all);
    for (const { item, reason } of rejected) yield* warnUnencodable(item, reason);
    const items = encodable.toSorted(compareAttentionInboxItems);
    if (!sameItems(list.items, items)) {
      list = { revision: list.revision + 1, items };
      yield* PubSub.publish(updates, Exit.succeed(list));
    }
    return list;
  }, Effect.uninterruptible);

  const snapshot: AttentionInbox["Service"]["snapshot"] = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const threads = now - known.readAt < THREAD_READ_MIN_AGE_MILLIS ? known : yield* readThreads;
    const current = yield* settle({
      readAt: threads.readAt,
      threads: threads.threads,
      ...(yield* readHolds),
    });
    // The live refresh may now have a hold's time or an approval's origin to watch.
    yield* Queue.offer(wake, undefined);
    return {
      environmentId,
      revision: current.revision,
      generatedAt: DateTime.formatIso(yield* DateTime.now),
      items: current.items,
    };
  }).pipe(reading.withPermit, Effect.mapError(storageError));

  /**
   * Keeps the list current while anyone is subscribed. It listens before the first read it trusts,
   * so nothing committed between the two is missed.
   */
  const live = yield* RcRef.make({
    acquire: Effect.gen(function* () {
      const holdChanges = yield* holds.subscribeChanges;
      let cursor = yield* sink.latestSequence();
      /** Threads to read again; `false` when that matters only to a thread already listed. */
      const changed = new Map<ThreadId, boolean>();
      let holdsChanged = false;
      yield* Stream.suspend(() =>
        sink.stream({ afterSequence: cursor, reactor: "withTurnItems" }),
      ).pipe(
        Stream.runForEachArray((batch) =>
          Effect.suspend(() => {
            let relevant = false;
            for (const { sequence, event } of batch) {
              cursor = sequence;
              const impact = attentionInboxImpact(event);
              if (impact === "none") continue;
              relevant = true;
              changed.set(event.threadId, impact === "any" || changed.get(event.threadId) === true);
            }
            return relevant ? Queue.offer(wake, undefined) : Effect.void;
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Attention inbox events stopped and will resume", { cause }),
        ),
        // The cursor makes a resumed stream replay what it missed.
        Effect.repeat(Schedule.spaced(Duration.millis(CHECK_INTERVAL_MILLIS))),
        Effect.forkScoped,
      );
      yield* holdChanges.pipe(
        Stream.runForEach(() =>
          Effect.suspend(() => {
            holdsChanged = true;
            return Queue.offer(wake, undefined);
          }),
        ),
        Effect.forkScoped,
      );
      // A read that began before the lines above cannot vouch for what they now report.
      yield* reading.withPermit(
        Effect.sync(() => {
          known = { ...known, readAt: Number.NEGATIVE_INFINITY };
        }),
      );

      const startedAt = yield* Clock.currentTimeMillis;
      let fullReadFrom = startedAt;
      let holdsCheckedAt = startedAt;
      let originsCheckedAt = startedAt;
      const fullReadAt = () => Math.max(known.readAt, fullReadFrom) + FULL_READ_INTERVAL_MILLIS;
      const holdExpiryAt = () =>
        known.holds.length === 0
          ? Number.POSITIVE_INFINITY
          : Math.max(
              Math.min(...known.holds.map((hold) => Date.parse(hold.expiresAt))),
              holdsCheckedAt + CHECK_INTERVAL_MILLIS,
            );
      const originCheckAt = () =>
        provenance !== undefined &&
        [...known.threads.values()].some((thread) => thread.approvalRunId !== undefined)
          ? originsCheckedAt + CHECK_INTERVAL_MILLIS
          : Number.POSITIVE_INFINITY;

      const refresh = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const batch = [...changed];
        const holdsReported = holdsChanged;
        changed.clear();
        holdsChanged = false;
        if (known.readAt === Number.NEGATIVE_INFINITY || now >= fullReadAt()) {
          yield* settle({ ...(yield* readThreads), ...(yield* readHolds) });
          return;
        }
        let { threads } = known;
        const threadIds = batch.flatMap(([id, unlistedToo]) =>
          unlistedToo || threads.has(id) ? [id] : [],
        );
        if (threadIds.length > 0) {
          const read = yield* readAttentionThreads(reads, threadIds);
          const next = new Map(threads);
          for (const id of threadIds) next.delete(id);
          for (const [id, thread] of read) next.set(id, thread);
          threads = next;
        }
        if (now >= originCheckAt()) {
          originsCheckedAt = now;
          const origins = yield* readRunOrigins(
            reads,
            [...threads.values()].flatMap(({ approvalRunId }) => approvalRunId ?? []),
          );
          threads = new Map(
            [...threads].map(([id, thread]) => [
              id,
              {
                ...thread,
                items: thread.items.map((item) =>
                  withVoiceOrigin(item, thread.approvalRunId, origins),
                ),
              },
            ]),
          );
        }
        const holdThreadIds = new Set(known.holds.map((hold) => hold.threadId));
        const readHoldsAgain =
          holdsReported ||
          now >= holdExpiryAt() ||
          batch.some(([id, unlistedToo]) => unlistedToo && holdThreadIds.has(id));
        if (readHoldsAgain) holdsCheckedAt = now;
        else if (threads === known.threads) return;
        yield* settle({ ...known, threads, ...(readHoldsAgain ? yield* readHolds : {}) });
      }).pipe(reading.withPermit, backgroundRead);

      yield* Effect.gen(function* () {
        const due = Math.min(fullReadAt(), holdExpiryAt(), originCheckAt());
        const wait = Math.max(0, due - (yield* Clock.currentTimeMillis));
        const woken = yield* Queue.take(wake).pipe(Effect.timeoutOption(Duration.millis(wait)));
        if (Option.isSome(woken)) yield* Effect.sleep(EVENT_BATCH_WINDOW);
        yield* refresh;
      }).pipe(
        // Subscribers end with the error and open again; the next read is a full one.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Attention inbox refresh failed", { cause });
            known = { ...known, readAt: Number.NEGATIVE_INFINITY };
            fullReadFrom =
              (yield* Clock.currentTimeMillis) + CHECK_INTERVAL_MILLIS - FULL_READ_INTERVAL_MILLIS;
            yield* PubSub.publish(updates, Exit.fail(storageError()));
          }),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
    }).pipe(Effect.mapError(storageError)),
  });

  const events: AttentionInbox["Service"]["events"] = Stream.unwrap(
    Effect.gen(function* () {
      yield* RcRef.get(live);
      const subscription = yield* PubSub.subscribe(updates);
      const first = yield* snapshot;
      let last: InboxList = first;
      const opening: AttentionInboxEvent = { type: "snapshot", snapshot: first };
      const deltas = Stream.fromSubscription(subscription).pipe(
        Stream.mapEffect((update) =>
          Effect.map(update, (next) => {
            if (next.revision <= last.revision) return [];
            const previous = last;
            last = next;
            return diffAttentionInbox(previous.items, next.items, next.revision);
          }),
        ),
        Stream.flattenIterable,
      );
      return Stream.concat(Stream.make(opening), deltas);
    }),
  );

  return AttentionInbox.of({ snapshot, events });
});

export const layer = Layer.effect(AttentionInbox, make);
