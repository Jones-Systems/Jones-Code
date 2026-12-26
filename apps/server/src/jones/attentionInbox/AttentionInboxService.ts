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
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as RcRef from "effect/RcRef";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { GuardHoldService } from "../destructiveGuardHold/GuardHoldService.ts";
import { IngressProvenanceService } from "../ingressProvenance/IngressProvenanceService.ts";
import { attentionInboxImpact } from "./changes.ts";
import { refreshDelayMillis } from "./guardedRead.ts";
import {
  type AttentionReads,
  type AttentionThreads,
  type OpenThread,
  readAttentionThreads,
  readOpenThreads,
  readRunOrigins,
  withVoiceOrigin,
} from "./threadReads.ts";
import { makeTrackedRead } from "./trackedRead.ts";

export class AttentionInbox extends Context.Service<
  AttentionInbox,
  {
    readonly snapshot: Effect.Effect<AttentionInboxSnapshot, AttentionInboxError>;
    /** A snapshot, then only what changed. A client that falls behind resubscribes for a snapshot. */
    readonly events: Stream.Stream<AttentionInboxEvent, AttentionInboxError>;
  }
>()("t3/jones/attentionInbox/AttentionInboxService/AttentionInbox") {}

/** A full read this often repairs anything an event did not report. */
const FULL_READ_INTERVAL_MILLIS = 60_000;
/** Spacing for the inputs without an event, and for resuming the event stream. */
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

/**
 * A subscription that cannot open yet keeps trying for about an hour. The web client does not
 * reopen one that failed until it reconnects.
 */
const OPENING_RETRY = {
  times: 240,
  schedule: Schedule.forever.pipe(
    Schedule.modifyDelay(({ attempt }) => Effect.succeed(refreshDelayMillis(attempt))),
  ),
};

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

  // What the list is built from, as last read. Each guarded read below replaces only its own part.
  let threads: AttentionThreads = new Map();
  let pendingHolds: ReadonlyArray<DestructiveGuardHold> = [];
  let holdThreads: ReadonlyMap<ThreadId, OpenThread> = new Map();
  // The revision rises only when the list does; it starts at the clock so a restart never goes back.
  let list: InboxList = { revision: yield* Clock.currentTimeMillis, items: [] };
  // Only the newest list matters to a subscriber: it compares that with what it last sent.
  const updates = yield* PubSub.sliding<InboxList>(1);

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

  /** Builds the list again from what was last read, and tells subscribers when it changed. */
  const rebuild = Effect.suspend(() => {
    const all = [...threads.values()].flatMap((thread) => thread.items);
    for (const hold of pendingHolds) {
      const thread = holdThreads.get(hold.threadId);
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
    const items = encodable.toSorted(compareAttentionInboxItems);
    if (!sameItems(list.items, items)) {
      list = { revision: list.revision + 1, items };
      PubSub.publishUnsafe(updates, list);
    }
    return Effect.forEach(rejected, ({ item, reason }) => warnUnencodable(item, reason), {
      discard: true,
    });
  });

  /** What the next read of the threads must cover, beside every thread once that is due. */
  let everyThread = false;
  const changedThreads = new Set<ThreadId>();
  /** What the read now running covers, if one is. */
  let readingThreads: { readonly every: boolean } | undefined;
  let everyThreadReadAt = Number.NEGATIVE_INFINITY;
  let everyThreadDueAt = Number.NEGATIVE_INFINITY;
  let everyThreadFailures = 0;
  let originsReadAt = Number.NEGATIVE_INFINITY;
  const originsDueAt = () =>
    provenance !== undefined &&
    [...threads.values()].some((thread) => thread.approvalRunId !== undefined)
      ? originsReadAt + CHECK_INTERVAL_MILLIS
      : Number.POSITIVE_INFINITY;

  /** `threads` with `ids` read again and, when asked, the origin of each approval's run. */
  const readChangedThreads = Effect.fnUntraced(function* (
    ids: ReadonlyArray<ThreadId>,
    withOrigins: boolean,
  ) {
    const next = new Map(threads);
    if (ids.length > 0) {
      const read = yield* readAttentionThreads(reads, ids);
      for (const id of ids) next.delete(id);
      for (const [id, thread] of read) next.set(id, thread);
    }
    if (withOrigins) {
      const origins = yield* readRunOrigins(
        reads,
        [...next.values()].flatMap(({ approvalRunId }) => approvalRunId ?? []),
      );
      for (const [id, thread] of next)
        next.set(id, {
          ...thread,
          items: thread.items.map((item) => withVoiceOrigin(item, thread.approvalRunId, origins)),
        });
    }
    return next;
  });

  const requests = yield* makeTrackedRead({
    name: "requests",
    read: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const every = everyThread || now >= everyThreadDueAt;
      const origins = every || now >= originsDueAt();
      const ids = [...changedThreads];
      readingThreads = { every };
      everyThread = false;
      changedThreads.clear();
      yield* (every ? readAttentionThreads(reads) : readChangedThreads(ids, origins)).pipe(
        Effect.flatMap((next) =>
          Effect.map(Clock.currentTimeMillis, (readAt) => {
            threads = next;
            if (every) {
              everyThreadReadAt = readAt;
              everyThreadDueAt = readAt + FULL_READ_INTERVAL_MILLIS;
              everyThreadFailures = 0;
            }
            if (origins) originsReadAt = readAt;
          }),
        ),
        Effect.onExit((exit) =>
          Effect.map(Clock.currentTimeMillis, (endedAt) => {
            readingThreads = undefined;
            if (Exit.isSuccess(exit)) return;
            for (const id of ids) changedThreads.add(id);
            if (!every) return;
            // Whoever joined an interrupted read starts another, which must cover as much.
            if (Cause.hasInterruptsOnly(exit.cause)) everyThread = true;
            // Until then a change still gets its own small read, not this large one again.
            else everyThreadDueAt = endedAt + refreshDelayMillis((everyThreadFailures += 1));
          }),
        ),
      );
      yield* rebuild;
    }).pipe(Effect.mapError(storageError)),
  });

  let readingHolds = false;
  let holdsReadAt = Number.NEGATIVE_INFINITY;
  const guardHolds = yield* makeTrackedRead({
    name: "guard holds",
    read: Effect.gen(function* () {
      readingHolds = true;
      const pending = yield* holds.list({ statuses: ["pending"] });
      const open = yield* readOpenThreads(sql, [...new Set(pending.map((hold) => hold.threadId))]);
      holdsReadAt = yield* Clock.currentTimeMillis;
      pendingHolds = pending;
      holdThreads = open;
      yield* rebuild;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          readingHolds = false;
        }),
      ),
      Effect.mapError(storageError),
    ),
  });
  /** The minute's read, or when the earliest hold ends; no event reports a hold reaching its time. */
  const holdsDueAt = () =>
    Math.min(
      holdsReadAt + FULL_READ_INTERVAL_MILLIS,
      Math.max(
        Math.min(...pendingHolds.map((hold) => Date.parse(hold.expiresAt))),
        holdsReadAt + CHECK_INTERVAL_MILLIS,
      ),
    );

  /** Done once both parts have been read; until then only a request reads. */
  const opened = yield* Deferred.make<void>();

  const snapshot: AttentionInbox["Service"]["snapshot"] = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - everyThreadReadAt >= THREAD_READ_MIN_AGE_MILLIS) {
      if (readingThreads?.every !== true) everyThread = true;
      yield* requests.request;
    }
    yield* guardHolds.request;
    yield* Deferred.succeed(opened, undefined);
    const { revision, items } = list;
    return {
      environmentId,
      revision,
      generatedAt: DateTime.formatIso(yield* DateTime.now),
      items,
    };
  });

  /**
   * Keeps the list current while anyone is subscribed. It listens before the first read it trusts,
   * so nothing committed between the two is missed.
   */
  const live = yield* RcRef.make({
    acquire: Effect.gen(function* () {
      const holdChanges = yield* holds.subscribeChanges;
      let cursor = yield* sink.latestSequence().pipe(
        // The reader pool interrupts a statement that hangs.
        Effect.catchCause(() => Effect.fail(storageError())),
        Effect.retry(OPENING_RETRY),
      );
      yield* Stream.suspend(() =>
        sink.stream({ afterSequence: cursor, reactor: "withTurnItems" }),
      ).pipe(
        Stream.runForEachArray((batch) =>
          Effect.sync(() => {
            for (const { sequence, event } of batch) {
              cursor = sequence;
              const { threadId } = event;
              const impact = attentionInboxImpact(event);
              if (impact === "none") continue;
              // A read still running may be about to list the thread.
              if (impact === "any" || threads.has(threadId) || readingThreads !== undefined) {
                changedThreads.add(threadId);
                requests.changed();
              }
              if (
                impact === "any" &&
                (readingHolds || pendingHolds.some((hold) => hold.threadId === threadId))
              )
                guardHolds.changed();
            }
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
        Stream.runForEach(() => Effect.sync(guardHolds.changed)),
        Effect.forkScoped,
      );
      // A read that began before the lines above cannot vouch for what they now report.
      everyThread = true;
      requests.changed();
      guardHolds.changed();
      // Apart, so one that is slow or failing does not hold up the other.
      for (const follow of [
        requests.follow(() => Math.min(everyThreadDueAt, originsDueAt())),
        guardHolds.follow(holdsDueAt),
      ])
        yield* Deferred.await(opened).pipe(Effect.andThen(follow), Effect.forkScoped);
    }),
  });

  const events: AttentionInbox["Service"]["events"] = Stream.unwrap(
    Effect.gen(function* () {
      yield* RcRef.get(live);
      const subscription = yield* PubSub.subscribe(updates);
      const first = yield* snapshot.pipe(Effect.retry(OPENING_RETRY));
      let last: InboxList = first;
      const opening: AttentionInboxEvent = { type: "snapshot", snapshot: first };
      const deltas = Stream.fromSubscription(subscription).pipe(
        Stream.map((next) => {
          if (next.revision <= last.revision) return [];
          const previous = last;
          last = next;
          return diffAttentionInbox(previous.items, next.items, next.revision);
        }),
        Stream.flattenIterable,
      );
      return Stream.concat(Stream.make(opening), deltas);
    }),
  );

  return AttentionInbox.of({ snapshot, events });
});

export const layer = Layer.effect(AttentionInbox, make);
