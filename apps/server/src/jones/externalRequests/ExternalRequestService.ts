import {
  AuthOrchestrationReadScope,
  ExternalRequestError,
  type ExternalRequest,
  type ExternalRequestArm,
  type ExternalRequestArmInput,
  type ExternalRequestDecideInput,
  type ExternalRequestLinkCreate,
  type ExternalRequestLinkCreated,
  type ExternalRequestLinkSummary,
  type ExternalRequestListInput,
  type ExternalRequestRoute,
  type ExternalRequestSetRouteInput,
  ExternalRequestSummary,
  type ExternalRequestTarget,
  type ThreadId,
} from "@t3tools/contracts";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ScheduledTaskWebhookOrigin } from "../../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../../serverActivation.ts";
import { DispatcherSlotService } from "../dispatcher/DispatcherSlotService.ts";
import {
  mayResolveDestructiveHold,
  type IngressPrincipal,
} from "../ingressProvenance/principal.ts";
import { computeExternalRequestBindingDigest, sha256 } from "./digest.ts";
import {
  ExternalRequestDelivery,
  ExternalRequestDeliveryError,
  externalDispatchIdentities,
} from "./ExternalRequestDelivery.ts";
import { externalLinkLabel } from "./framing.ts";
import {
  EXTERNAL_REQUEST_HOOK_PREFIX,
  receiveExternalRequest,
  type IntakeResult,
} from "./intake.ts";
import { resolveRoute } from "./routing.ts";
import * as Store from "./store.ts";

export interface ExternalRequestActor {
  readonly sessionId: string;
  readonly principal: IngressPrincipal;
}

export const mayReadExternalRequests = (principal: IngressPrincipal) =>
  principal.kind === "interactive_ui" && principal.scopes.has(AuthOrchestrationReadScope);

const error = (code: ExternalRequestError["code"]) => new ExternalRequestError({ code });
const isExternalError = Schema.is(ExternalRequestError);
const storageError = (cause: unknown) =>
  isExternalError(cause) ? cause : error("storage_unavailable");

type Result<A> = Effect.Effect<A, ExternalRequestError>;
type RequestStream = Stream.Stream<ReadonlyArray<ExternalRequestSummary>, ExternalRequestError>;
type IntakeInput = Parameters<typeof receiveExternalRequest>[0];

export class ExternalRequestService extends Context.Service<
  ExternalRequestService,
  {
    readonly receive: (input: IntakeInput) => Result<IntakeResult>;
    readonly list: (
      actor: ExternalRequestActor,
      input: ExternalRequestListInput,
    ) => Result<ReadonlyArray<ExternalRequestSummary>>;
    readonly get: (actor: ExternalRequestActor, requestId: string) => Result<ExternalRequest>;
    readonly subscribe: (
      actor: ExternalRequestActor,
      input: ExternalRequestListInput,
    ) => RequestStream;
    readonly setRoute: (
      actor: ExternalRequestActor,
      input: ExternalRequestSetRouteInput,
    ) => Result<ExternalRequest>;
    readonly arm: (
      actor: ExternalRequestActor,
      input: ExternalRequestArmInput,
    ) => Result<ExternalRequestArm>;
    readonly decide: (
      actor: ExternalRequestActor,
      input: ExternalRequestDecideInput,
    ) => Result<ExternalRequest>;
    readonly listLinks: (
      actor: ExternalRequestActor,
    ) => Result<ReadonlyArray<ExternalRequestLinkSummary>>;
    readonly createLink: (
      actor: ExternalRequestActor,
      input: ExternalRequestLinkCreate,
    ) => Result<ExternalRequestLinkCreated>;
    readonly revokeLink: (
      actor: ExternalRequestActor,
      linkId: string,
    ) => Result<ExternalRequestLinkSummary>;
    readonly changes: Stream.Stream<void>;
    readonly sweep: Result<void>;
  }
>()("t3/jones/externalRequests/ExternalRequestService") {}

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const nowIso = Effect.map(Clock.currentTimeMillis, iso);
const ARM_MIN_MS = 400;
const ARM_TTL_MS = 30_000;
const MAX_ARMS = 2048;
const PAGE_SIZE = 250;
const SWEEP_INTERVAL = Duration.seconds(5);

type ArmedRequest = {
  readonly sessionId: string;
  readonly bindingDigest: string;
  readonly issuedAtNanos: bigint;
};

export const make = Effect.fnUntraced(function* (options: { readonly worker?: boolean } = {}) {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStoreV2;
  const dispatcher = yield* DispatcherSlotService;
  const delivery = yield* ExternalRequestDelivery;
  const random = yield* SecureRandom.SecureRandom;
  const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
  const changes = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
  const notify = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  const randomHex = (bytes: number) => Effect.map(random.randomBytes(bytes), Hex.encode);
  const arms = new Map<string, ArmedRequest>();
  const sweepLock = yield* Semaphore.make(1);
  const intakeContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof receiveExternalRequest>>>();
  const withSql = Effect.provideService(SqlClient.SqlClient, sql);
  const requireReader = (actor: ExternalRequestActor) =>
    mayReadExternalRequests(actor.principal)
      ? Effect.void
      : Effect.fail(error("resolver_not_permitted"));
  const requireResolver = (actor: ExternalRequestActor) =>
    mayResolveDestructiveHold(actor.principal)
      ? Effect.void
      : Effect.fail(error("resolver_not_permitted"));

  const liveThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const shell = yield* projections.getThreadShell(threadId);
    if (
      shell === null ||
      shell.archivedAt !== null ||
      shell.deletedAt !== null ||
      shell.threadMessagesBlocked === true ||
      (shell.handoff != null && shell.handoff.state !== "failed")
    )
      return undefined;
    return {
      threadId,
      threadCreatedAt: DateTime.formatIso(shell.createdAt),
    } satisfies ExternalRequestTarget;
  });

  const targetFor = Effect.fnUntraced(function* (route: ExternalRequestRoute) {
    if (route.kind === "unrouted") return null;
    if (route.kind === "thread")
      return resolveRoute(route, { thread: yield* liveThread(route.threadId) });
    const slot = yield* dispatcher.get;
    const target = resolveRoute(route, { dispatcher: slot });
    if (target === null) return null;
    const live = yield* liveThread(target.threadId);
    return live?.threadCreatedAt === target.threadCreatedAt ? target : null;
  });

  const freezeThreadRoute = Effect.fnUntraced(function* (route: ExternalRequestRoute) {
    if (route.kind !== "thread") return route;
    const target = yield* targetFor(route);
    if (target === null) return yield* error("target_unavailable");
    return {
      kind: "thread",
      threadId: target.threadId,
      threadCreatedAt: target.threadCreatedAt,
    } as const;
  });

  const getRecord = Effect.fnUntraced(function* (id: string) {
    const record = yield* Store.getRequest(id);
    if (record === undefined) return yield* error("not_found");
    return record;
  });

  const detail = Effect.fnUntraced(function* (record: Store.StoredRequest) {
    const { deliveryId: _deliveryId, ...request } = record;
    const liveTarget =
      request.status === "pending" ? yield* targetFor(request.proposedRoute) : null;
    return {
      ...request,
      category: request.payload.category,
      noteExcerpt: Array.from(request.payload.note).slice(0, 200).join(""),
      liveTarget,
      bindingDigest: computeExternalRequestBindingDigest({ ...request, target: liveTarget }),
    } satisfies ExternalRequest;
  });

  const expire = nowIso.pipe(
    Effect.flatMap(Store.expire),
    Effect.flatMap((expired) => (expired ? notify : Effect.void)),
    withSql,
    Effect.mapError(storageError),
  );

  const validateRevision = Effect.fnUntraced(function* (input: {
    requestId: string;
    revision: number;
  }) {
    const current = yield* getRecord(input.requestId);
    if (
      current.status !== "pending" ||
      current.revision !== input.revision ||
      current.expiresAt <= (yield* nowIso)
    )
      return yield* error("stale_revision");
    return current;
  });

  const validateBinding = Effect.fnUntraced(function* (input: ExternalRequestArmInput) {
    const current = yield* detail(yield* validateRevision(input));
    if (current.bindingDigest !== input.bindingDigest) return yield* error("binding_changed");
    return current;
  });

  const list = (actor: ExternalRequestActor, input: ExternalRequestListInput) =>
    requireReader(actor).pipe(
      Effect.andThen(expire),
      Effect.andThen(Store.listRequests(input, PAGE_SIZE)),
      withSql,
      Effect.mapError(storageError),
    );
  const get = (actor: ExternalRequestActor, id: string) =>
    requireReader(actor).pipe(
      Effect.andThen(expire),
      Effect.andThen(sql.withTransaction(Effect.flatMap(getRecord(id), detail)).pipe(readOnly)),
      withSql,
      Effect.mapError(storageError),
    );

  const sweep = sweepLock.withPermits(1)(
    Effect.gen(function* () {
      yield* expire;
      const pending = yield* Store.pendingDispatchIds(32);
      for (const requestId of pending) {
        const row = yield* getRecord(requestId);
        const state = yield* delivery
          .deliver(row, (target) =>
            targetFor(row.proposedRoute).pipe(
              Effect.map(
                (live) =>
                  live !== null &&
                  live.threadId === target.threadId &&
                  live.threadCreatedAt === target.threadCreatedAt &&
                  live.dispatcherSlotRevision === target.dispatcherSlotRevision,
              ),
              Effect.mapError(() => new ExternalRequestDeliveryError()),
            ),
          )
          .pipe(Effect.orElseSucceed(() => "pending" as const));
        yield* Store.finishDispatch(requestId, state, yield* nowIso);
        if (state !== "pending") yield* notify;
      }
    }).pipe(withSql, Effect.mapError(storageError)),
  );

  if (options.worker !== false) {
    yield* forkParked(
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const safeSweep = sweep.pipe(
            Effect.catchCause(() =>
              Effect.logWarning("External request recovery could not complete"),
            ),
          );
          yield* safeSweep;
          yield* Stream.merge(
            Stream.fromSubscription(subscription),
            Stream.tick(SWEEP_INTERVAL),
          ).pipe(
            Stream.mapEffect(() => safeSweep),
            Stream.runDrain,
          );
        }),
      ),
    );
  }

  return ExternalRequestService.of({
    receive: Effect.fn("ExternalRequestService.receive")((input: IntakeInput) =>
      receiveExternalRequest(input, {
        dispatcher: dispatcher.get.pipe(Effect.orElseSucceed(() => undefined)),
        thread: (id) => liveThread(id).pipe(Effect.orElseSucceed(() => undefined)),
      }).pipe(
        Effect.provide(intakeContext),
        Effect.tap((result) =>
          result.kind === "accepted" && !result.duplicate ? notify : Effect.void,
        ),
        Effect.mapError(storageError),
      ),
    ),

    list,
    get,
    subscribe: (actor, input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* requireReader(actor);
          const subscription = yield* PubSub.subscribe(changes);
          return Stream.concat(
            Stream.succeed(undefined),
            Stream.fromSubscription(subscription),
          ).pipe(
            Stream.mapEffect(() => list(actor, input)),
            Stream.changesWith(Schema.toEquivalence(Schema.Array(ExternalRequestSummary))),
          );
        }),
      ),
    changes: Stream.fromPubSub(changes),
    sweep,
    setRoute: Effect.fn("ExternalRequestService.setRoute")(
      (actor: ExternalRequestActor, input: ExternalRequestSetRouteInput) =>
        requireResolver(actor).pipe(
          Effect.andThen(
            sql.withTransaction(
              Effect.gen(function* () {
                const current = yield* validateRevision(input);
                const route = yield* freezeThreadRoute(input.route);
                yield* Store.setRoute(current, route, yield* nowIso);
                return yield* detail(yield* getRecord(input.requestId));
              }),
            ),
          ),
          withSql,
          Effect.tap(() => notify),
          Effect.mapError(storageError),
        ),
    ),

    arm: Effect.fn("ExternalRequestService.arm")(
      (actor: ExternalRequestActor, input: ExternalRequestArmInput) =>
        requireResolver(actor).pipe(
          Effect.andThen(sql.withTransaction(validateBinding(input)).pipe(readOnly)),
          Effect.flatMap(() =>
            Effect.gen(function* () {
              const armToken = yield* randomHex(32);
              const at = yield* Clock.currentTimeMillis;
              const issuedAtNanos = yield* Clock.currentTimeNanos;
              for (const [key, arm] of arms)
                if (issuedAtNanos - arm.issuedAtNanos > BigInt(ARM_TTL_MS) * 1_000_000n)
                  arms.delete(key);
              if (arms.size >= MAX_ARMS) arms.delete(arms.keys().next().value!);
              arms.set(armToken, {
                sessionId: actor.sessionId,
                bindingDigest: input.bindingDigest,
                issuedAtNanos,
              });
              return { armToken, notBefore: iso(at + ARM_MIN_MS), expiresAt: iso(at + ARM_TTL_MS) };
            }),
          ),
          withSql,
          Effect.mapError(storageError),
        ),
    ),

    decide: Effect.fn("ExternalRequestService.decide")(
      (actor: ExternalRequestActor, input: ExternalRequestDecideInput) =>
        requireResolver(actor).pipe(
          Effect.andThen(
            sql.withTransaction(
              Effect.gen(function* () {
                const current = yield* validateBinding(input);
                const target = input.decision === "approve" ? current.liveTarget : null;
                if (input.decision === "approve" && target === null)
                  return yield* error("target_unavailable");
                if (current.risk === "destructive") {
                  const arm = input.armToken === undefined ? undefined : arms.get(input.armToken);
                  if (
                    arm === undefined ||
                    arm.sessionId !== actor.sessionId ||
                    arm.bindingDigest !== input.bindingDigest
                  )
                    return yield* error("confirmation_required");
                  const elapsed = (yield* Clock.currentTimeNanos) - arm.issuedAtNanos;
                  if (elapsed < BigInt(ARM_MIN_MS) * 1_000_000n)
                    return yield* error("confirmation_required");
                  arms.delete(input.armToken!);
                  if (elapsed > BigInt(ARM_TTL_MS) * 1_000_000n)
                    return yield* error("confirmation_expired");
                }
                yield* Store.decide(
                  current,
                  {
                    decision: input.decision,
                    decidedAt: yield* nowIso,
                    ...(target === null ? {} : { target }),
                    ...(input.ownerNote === undefined ? {} : { ownerNote: input.ownerNote }),
                  },
                  externalDispatchIdentities(current.requestId),
                );
                return yield* detail(yield* getRecord(input.requestId));
              }),
            ),
          ),
          withSql,
          Effect.tap(() => notify),
          Effect.mapError(storageError),
        ),
    ),

    listLinks: Effect.fn("ExternalRequestService.listLinks")((actor: ExternalRequestActor) =>
      requireReader(actor).pipe(
        Effect.andThen(Store.listLinks),
        withSql,
        Effect.mapError(storageError),
      ),
    ),

    createLink: Effect.fn("ExternalRequestService.createLink")(
      (actor: ExternalRequestActor, input: ExternalRequestLinkCreate) =>
        requireResolver(actor).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const token = yield* randomHex(32);
              const signingSecret = yield* randomHex(32);
              const link: ExternalRequestLinkSummary = {
                ...input,
                label: externalLinkLabel(input.label),
                route: yield* freezeThreadRoute(input.route),
                allowedOrigins: [...new Set(input.allowedOrigins)],
                linkId: EXTERNAL_REQUEST_HOOK_PREFIX + (yield* randomHex(8)),
                enabled: true,
                createdAt: yield* nowIso,
                revokedAt: null,
              };
              const { relayHookBaseUrl } = yield* readWebhookOrigin;
              yield* Store.createLink({ ...link, tokenHash: sha256(token), signingSecret });
              return {
                ...link,
                webhookUrl: `${relayHookBaseUrl ?? "/api/hooks"}/${link.linkId}/${token}`,
                signingSecret,
              };
            }),
          ),
          withSql,
          Effect.mapError(storageError),
        ),
    ),

    revokeLink: Effect.fn("ExternalRequestService.revokeLink")(
      (actor: ExternalRequestActor, linkId: string) =>
        requireResolver(actor).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const revoked = yield* Store.revokeLink(linkId, yield* nowIso);
              return revoked ?? (yield* error("not_found"));
            }),
          ),
          withSql,
          Effect.mapError(storageError),
        ),
    ),
  });
});

export const layer = Layer.effect(ExternalRequestService, make());
