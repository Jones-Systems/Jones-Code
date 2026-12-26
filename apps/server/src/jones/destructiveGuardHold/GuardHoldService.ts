import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { GuardHoldListInput } from "@t3tools/contracts/jones/attentionInbox";
import {
  DESTRUCTIVE_GUARD_DEFAULT_TTL_SECONDS,
  DestructiveGuardHoldError,
  DestructiveGuardHoldId,
  type DestructiveGuardHold,
  type GuardApprovalListResult,
  type DestructiveGuardHoldOrigin,
  type DestructiveGuardHoldResolution,
  type DestructiveGuardHoldStatus,
  type DestructiveGuardProposal,
  type DestructiveGuardProposalReceipt,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import {
  type IngressPrincipal,
  mayResolveDestructiveHold,
} from "../ingressProvenance/principal.ts";
import { guardEffectDigest, guardProposalDigest } from "./digest.ts";
import { GuardHoldDelivery } from "./GuardHoldDelivery.ts";
import { planResolution } from "./resolution.ts";
import { guardResultMessageText } from "./resultMessage.ts";
import * as Store from "./store.ts";
import { bootWorkerStarted } from "../composition/BootWorkers.ts";

export interface GuardHoldCreateInput {
  readonly threadId: ThreadId;
  readonly proposal: DestructiveGuardProposal;
  readonly origin: DestructiveGuardHoldOrigin;
  /** Only for a voice origin, and only a short matched excerpt. */
  readonly transcriptExcerpt?: string | undefined;
}

export interface GuardHoldCreated {
  readonly hold: DestructiveGuardHold;
  readonly receipt: DestructiveGuardProposalReceipt;
  /** True when the same request ID and items named a hold that already existed. */
  readonly replayed: boolean;
}

export class GuardHoldService extends Context.Service<
  GuardHoldService,
  {
    readonly create: (
      input: GuardHoldCreateInput,
    ) => Effect.Effect<GuardHoldCreated, DestructiveGuardHoldError>;
    readonly get: (
      holdId: string,
    ) => Effect.Effect<DestructiveGuardHold, DestructiveGuardHoldError>;
    readonly pendingIds: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<DestructiveGuardHoldId>, DestructiveGuardHoldError>;
    readonly cancel: (
      threadId: ThreadId,
      holdId: DestructiveGuardHoldId,
    ) => Effect.Effect<DestructiveGuardHold, DestructiveGuardHoldError>;
    readonly listApprovals: (
      threadId: ThreadId,
      statuses?: ReadonlyArray<DestructiveGuardHoldStatus>,
    ) => Effect.Effect<typeof GuardApprovalListResult.Type, DestructiveGuardHoldError>;
    readonly list: (
      input: GuardHoldListInput,
    ) => Effect.Effect<ReadonlyArray<DestructiveGuardHold>, DestructiveGuardHoldError>;
    /**
     * Answers a hold once. Only an interactive owner session may; the check is here, not in a
     * transport, so no entry point can skip it.
     */
    readonly resolve: (
      principal: IngressPrincipal,
      resolution: DestructiveGuardHoldResolution,
    ) => Effect.Effect<DestructiveGuardHold, DestructiveGuardHoldError>;
    /** Ends pending holds past their time and retries unsent results. Returns the holds it ended. */
    readonly sweep: Effect.Effect<ReadonlyArray<string>, DestructiveGuardHoldError>;
    /** Fires after any change to a hold from the moment this returns, so a later read misses none. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
  }
>()("t3/jones/destructiveGuardHold/GuardHoldService") {}

const isHoldError = Schema.is(DestructiveGuardHoldError);
const storageError = (cause: unknown) =>
  isHoldError(cause) ? cause : new DestructiveGuardHoldError({ code: "storage_unavailable" });

const invalidProposal = (detail: string) =>
  new DestructiveGuardHoldError({ code: "invalid_proposal", detail });

const SWEEP_INTERVAL = Duration.seconds(30);

const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const make = Effect.fn("GuardHoldService.make")(function* (
  options: { readonly sweepInterval?: Duration.Duration | undefined } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
  const delivery = yield* GuardHoldDelivery;
  const changes = yield* PubSub.sliding<void>(1);
  const withSql = Effect.provideService(SqlClient.SqlClient, sql);
  const nowIso = Effect.map(Clock.currentTimeMillis, isoAt);
  const notify = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  const receiptOf = (hold: DestructiveGuardHold): DestructiveGuardProposalReceipt => ({
    holdId: hold.holdId,
    revision: hold.revision,
    status: hold.status,
    expiresAt: hold.expiresAt,
    items: hold.items.map((item) => ({
      itemId: item.itemId,
      effectDigest: item.effectDigest,
      ...(item.members === undefined
        ? {}
        : {
            members: item.members.map((member) => ({
              memberId: member.memberId,
              effectDigest: member.effectDigest,
            })),
          }),
    })),
  });

  const validateProposal = (proposal: DestructiveGuardProposal) => {
    const itemIds = new Set<string>();
    for (const item of proposal.items) {
      if (itemIds.has(item.itemId)) return invalidProposal(`Item ${item.itemId} appears twice.`);
      itemIds.add(item.itemId);
      if (item.members === undefined) continue;
      if (item.members.length === 0)
        return invalidProposal(`Item ${item.itemId} lists no members.`);
      const memberIds = new Set<string>();
      for (const member of item.members) {
        if (memberIds.has(member.memberId))
          return invalidProposal(`Member ${member.memberId} of ${item.itemId} appears twice.`);
        memberIds.add(member.memberId);
      }
    }
    return undefined;
  };

  /** Tell the thread how a hold ended. Safe to repeat: the message has one stable ID. */
  const deliverResult = Effect.fn("GuardHoldService.deliverResult")(function* (
    stored: Store.StoredHold,
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    if (stored.hold.status === "pending" || stored.deliveredAt !== null) return;
    const text = guardResultMessageText(stored.hold);
    const sent = yield* delivery.deliver({ hold: stored.hold, text, attachments }).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        // Files that cannot be claimed must not hold back the decision itself.
        attachments.length === 0
          ? Effect.logWarning("destructive guard result could not be delivered", {
              holdId: stored.hold.holdId,
              error,
            }).pipe(Effect.as(false))
          : delivery
              .deliver({
                hold: stored.hold,
                text: `${text}\n\n(Attachments could not be delivered.)`,
                attachments: [],
              })
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
      ),
    );
    if (sent) yield* Store.markDelivered(stored.hold.holdId, yield* nowIso).pipe(withSql);
  });

  const create = Effect.fn("GuardHoldService.create")(
    function* (input: GuardHoldCreateInput) {
      const invalid = validateProposal(input.proposal);
      if (invalid !== undefined) return yield* invalid;
      const proposalDigest = guardProposalDigest(input.threadId, {
        items: input.proposal.items,
        ttlSeconds: input.proposal.ttlSeconds ?? null,
      });
      const clientRequestId = input.proposal.clientRequestId;
      const holdId = DestructiveGuardHoldId.make(`hold-${yield* random.uuidV4()}`);
      const now = yield* Clock.currentTimeMillis;
      const ttlSeconds = input.proposal.ttlSeconds ?? DESTRUCTIVE_GUARD_DEFAULT_TTL_SECONDS;
      const items = input.proposal.items.map((item) => ({
        itemId: item.itemId,
        effectDigest: guardEffectDigest({
          threadId: input.threadId,
          itemId: item.itemId,
          effect: item.effect,
        }),
        title: item.title,
        shortExplanation: item.shortExplanation,
        ...(item.expandedExplanation === undefined
          ? {}
          : { expandedExplanation: item.expandedExplanation }),
        ...(item.bullets === undefined ? {} : { bullets: item.bullets }),
        reversibility: item.reversibility,
        ...(item.riskLabel === undefined ? {} : { riskLabel: item.riskLabel }),
        ...(item.expectedRemovedBytes === undefined
          ? {}
          : { expectedRemovedBytes: item.expectedRemovedBytes }),
        ...(item.expectedRemovedSummary === undefined
          ? {}
          : { expectedRemovedSummary: item.expectedRemovedSummary }),
        ...(item.members === undefined
          ? {}
          : {
              members: item.members.map((member) => ({
                memberId: member.memberId,
                effectDigest: guardEffectDigest({
                  threadId: input.threadId,
                  itemId: item.itemId,
                  memberId: member.memberId,
                  effect: member.effect,
                }),
                label: member.label,
                ...(member.meta === undefined ? {} : { meta: member.meta }),
                ...(member.expectedRemovedBytes === undefined
                  ? {}
                  : { expectedRemovedBytes: member.expectedRemovedBytes }),
                ...(member.defaultSelected === undefined
                  ? {}
                  : { defaultSelected: member.defaultSelected }),
              })),
            }),
      }));
      const inserted = yield* Store.insertHold({
        holdId,
        threadId: input.threadId,
        clientRequestId,
        requestDigest: proposalDigest,
        payload: {
          environmentId: yield* environment.getEnvironmentId,
          origin: input.origin,
          ...(input.transcriptExcerpt === undefined || !input.origin.isVoice
            ? {}
            : { transcriptExcerpt: input.transcriptExcerpt }),
          items,
        },
        createdAt: isoAt(now),
        expiresAt: isoAt(now + ttlSeconds * 1000),
      });
      // The unique index arbitrates concurrent attempts. Only its conflict takes this path.
      if (!inserted && clientRequestId !== undefined) {
        let existing = yield* Store.findHoldByRequest(input.threadId, clientRequestId);
        if (existing?.hold.status === "pending" && existing.hold.expiresAt <= (yield* nowIso)) {
          yield* sweep;
          existing = yield* Store.findHoldByRequest(input.threadId, clientRequestId);
        }
        if (existing === undefined)
          return yield* new DestructiveGuardHoldError({ code: "storage_unavailable" });
        if (existing.requestDigest !== proposalDigest)
          return yield* new DestructiveGuardHoldError({ code: "request_conflict" });
        return { hold: existing.hold, receipt: receiptOf(existing.hold), replayed: true };
      }
      const created = yield* Store.readHold(holdId);
      if (created === undefined)
        return yield* new DestructiveGuardHoldError({ code: "storage_unavailable" });
      yield* notify;
      return { hold: created.hold, receipt: receiptOf(created.hold), replayed: false };
    },
    withSql,
    Effect.mapError(storageError),
  );

  const get: GuardHoldService["Service"]["get"] = (holdId) =>
    Store.readHold(holdId).pipe(
      NodeSqliteClient.readOnly,
      withSql,
      Effect.mapError(storageError),
      Effect.flatMap((stored) =>
        stored === undefined
          ? Effect.fail(new DestructiveGuardHoldError({ code: "hold_not_found" }))
          : Effect.succeed(stored.hold),
      ),
    );

  const sweep: GuardHoldService["Service"]["sweep"] = Effect.gen(function* () {
    const expired = yield* Store.expireDueHolds(yield* nowIso);
    const undelivered = yield* Store.listUndelivered();
    for (const stored of undelivered) yield* deliverResult(stored, []);
    if (expired.length > 0) yield* notify;
    return expired;
  }).pipe(withSql, Effect.mapError(storageError));

  const pendingIds = Effect.fn("GuardHoldService.pendingIds")(
    function* (threadId: ThreadId) {
      return yield* Store.pendingIds(threadId, yield* nowIso).pipe(NodeSqliteClient.readOnly);
    },
    withSql,
    Effect.mapError(storageError),
  );

  const list = Effect.fn("GuardHoldService.list")(
    function* (input: GuardHoldListInput) {
      // A pending hold past its time must not be offered for an answer it can no longer take;
      // check read-only first so steady-state polls never take the SQLite writer lock.
      if (yield* Store.hasSweepWork(yield* nowIso).pipe(NodeSqliteClient.readOnly)) {
        yield* sweep;
      }
      const statuses: ReadonlyArray<DestructiveGuardHoldStatus> = input.statuses ?? ["pending"];
      const holds = yield* Store.listHolds({ statuses, threadId: input.threadId }).pipe(
        NodeSqliteClient.readOnly,
      );
      return holds.map((stored) => stored.hold);
    },
    withSql,
    Effect.mapError(storageError),
  );

  const listApprovals = Effect.fn("GuardHoldService.listApprovals")(
    function* (
      threadId: ThreadId,
      statuses: ReadonlyArray<DestructiveGuardHoldStatus> = ["pending"],
    ) {
      if (statuses.length === 0) return { holds: [] };
      // A read-only tool must never run the global delivery sweep. Until that worker
      // records expiry, report the effective status with the revision actually read.
      const now = yield* nowIso;
      const rows = yield* Store.listHolds({
        threadId,
        statuses:
          statuses.includes("expired") && !statuses.includes("pending")
            ? [...statuses, "pending"]
            : statuses,
      }).pipe(NodeSqliteClient.readOnly);
      return {
        holds: rows.flatMap(({ hold, clientRequestId }) => {
          const status =
            hold.status === "pending" && hold.expiresAt <= now ? "expired" : hold.status;
          if (!statuses.includes(status)) return [];
          return [
            {
              holdId: hold.holdId,
              revision: hold.revision,
              status,
              ...(clientRequestId === null ? {} : { clientRequestId }),
              createdAt: hold.createdAt,
              expiresAt: hold.expiresAt,
              items: hold.items,
              ...(hold.decision === undefined ? {} : { decision: hold.decision }),
            },
          ];
        }),
      };
    },
    withSql,
    Effect.mapError(storageError),
  );

  const cancel = Effect.fn("GuardHoldService.cancel")(
    function* (threadId: ThreadId, holdId: DestructiveGuardHoldId) {
      const won = yield* sql.withTransaction(
        Effect.flatMap(nowIso, (now) => Store.cancelHold(threadId, holdId, now)),
      );
      if (!won) {
        const current = yield* Store.readHold(holdId);
        if (current === undefined || current.hold.threadId !== threadId)
          return yield* new DestructiveGuardHoldError({ code: "hold_not_found" });
        if (current.hold.status === "pending") yield* sweep;
        return yield* new DestructiveGuardHoldError({
          code: "hold_not_pending",
          status: current.hold.status === "pending" ? "expired" : current.hold.status,
        });
      }
      const cancelled = yield* Store.readHold(holdId);
      if (cancelled === undefined)
        return yield* new DestructiveGuardHoldError({ code: "storage_unavailable" });
      yield* notify;
      yield* deliverResult(cancelled, []);
      return cancelled.hold;
    },
    withSql,
    Effect.uninterruptible,
    Effect.mapError(storageError),
  );

  const resolve = Effect.fn("GuardHoldService.resolve")(
    function* (principal: IngressPrincipal, resolution: DestructiveGuardHoldResolution) {
      if (!mayResolveDestructiveHold(principal))
        return yield* new DestructiveGuardHoldError({ code: "resolver_not_permitted" });
      yield* sweep;
      const outcome = yield* sql.withTransaction(
        Effect.gen(function* () {
          const stored = yield* Store.readHold(resolution.holdId);
          if (stored === undefined)
            return yield* new DestructiveGuardHoldError({ code: "hold_not_found" });
          if (stored.hold.status !== "pending")
            return yield* new DestructiveGuardHoldError({
              code: "hold_not_pending",
              status: stored.hold.status,
            });
          const now = yield* nowIso;
          if (stored.hold.expiresAt <= now) return null;
          const plan = planResolution(stored.hold, resolution, now);
          if (!plan.ok)
            return yield* new DestructiveGuardHoldError({
              code: plan.code,
              ...(plan.detail === undefined ? {} : { detail: plan.detail }),
            });
          const won = yield* Store.resolveHold({
            holdId: resolution.holdId,
            expectedRevision: resolution.revision,
            decision: plan.decision,
            now,
          });
          if (!won) return yield* new DestructiveGuardHoldError({ code: "stale_revision" });
          return yield* Store.readHold(resolution.holdId);
        }),
      );
      if (outcome === null) {
        // The writer wait crossed the deadline. Deliver expiry outside the transaction.
        yield* sweep;
        return yield* new DestructiveGuardHoldError({
          code: "hold_not_pending",
          status: "expired",
        });
      }
      if (outcome === undefined)
        return yield* new DestructiveGuardHoldError({ code: "storage_unavailable" });
      yield* notify;
      // The decision is durable before the thread hears of it; a failed send is retried by the sweep.
      yield* deliverResult(outcome, resolution.attachments ?? []);
      return outcome.hold;
    },
    withSql,
    Effect.uninterruptible,
    Effect.mapError(storageError),
  );

  const service = GuardHoldService.of({
    create,
    get,
    pendingIds,
    listApprovals,
    cancel,
    list,
    resolve,
    sweep,
    subscribeChanges: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
  });
  return { service, sweepInterval: options.sweepInterval ?? SWEEP_INTERVAL };
});

/** Without the background sweep: tests and fixtures call `sweep` themselves. */
export const layerWithoutSweep = Layer.effect(
  GuardHoldService,
  Effect.map(make(), ({ service }) => service),
);

export const layer = Layer.effect(
  GuardHoldService,
  Effect.gen(function* () {
    const { service, sweepInterval } = yield* make();
    yield* bootWorkerStarted("destructive-guard-sweep");
    yield* service.sweep.pipe(
      // Any cause: an interrupt inherited from a delivery must not end the sweep.
      Effect.catchCause((cause) => Effect.logWarning("destructive guard sweep failed", { cause })),
      Effect.repeat(Schedule.spaced(sweepInterval)),
      Effect.forkScoped,
    );
    return service;
  }),
);
