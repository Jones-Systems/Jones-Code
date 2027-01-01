import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderSetupError,
  type ProviderAuthInteraction,
  type ProviderAuthMethod,
  type ProviderAuthResponse,
  type ProviderAuthState,
} from "@t3tools/contracts/providerSetup";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type * as ProviderAuth from "./auth.ts";
import {
  makeCredentialAccessScope,
  type CredentialAccessScope,
} from "./jones/credentialAccessScope.ts";
import { runProviderSignOut } from "./jones/providerSignOutDeadline.ts";

export interface ProviderAuthFlowContext {
  readonly flowId: string;
  readonly expiresAt: number;
  readonly returnUrl?: string;
  readonly callbackMode?: "server" | "client";
  readonly setInteraction: (
    interaction: ProviderAuthInteraction,
    respond?: (response: ProviderAuthResponse) => Effect.Effect<void, ProviderSetupError>,
    complete?: (callbackUrl: string) => Effect.Effect<void, ProviderSetupError>,
  ) => Effect.Effect<void>;
  readonly verifying: Effect.Effect<void>;
}

const isSetupError = Schema.is(ProviderSetupError);

interface Flow {
  readonly id: string;
  readonly owner: string;
  readonly expiresAt: number;
  complete?: ((callbackUrl: string) => Effect.Effect<void, ProviderSetupError>) | undefined;
  fiber?: Fiber.Fiber<void>;
  responseFiber?: Fiber.Fiber<void, ProviderSetupError>;
  respond:
    | ((response: ProviderAuthResponse) => Effect.Effect<void, ProviderSetupError>)
    | undefined;
}

export const make = Effect.fn("ProviderAuthFlow.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding: NonNullable<ProviderAuth.ProviderAuthController["credentialBinding"]>;
  readonly methods: Effect.Effect<ReadonlyArray<ProviderAuthMethod>, ProviderSetupError>;
  readonly defaultMethodId?: string;
  readonly refreshMethodsAfterAuth?: boolean;
  /** Fail with ProviderSetupError containing safe text for the user, never native token data. */
  readonly authenticate: (
    methodId: string,
    context: ProviderAuthFlowContext,
  ) => Effect.Effect<void, ProviderSetupError, Scope.Scope>;
  readonly logout: Effect.Effect<void | string, ProviderSetupError>;
  /** Synchronous notification at admission and release, before any credential teardown. */
  readonly onCredentialChange?: (pending: boolean) => void;
  readonly removeMethod?: (methodId: string) => Effect.Effect<void, ProviderSetupError>;
  /**
   * Text for the failed state when it needs more than the error's fixed detail, such as a bounded
   * diagnostic read from its cause. Same safety rule as `authenticate`.
   */
  readonly describeFailure?: (error: ProviderSetupError) => string;
  readonly timeoutMs?: number;
}) {
  const failureMessage = (
    cause: Cause.Cause<ProviderSetupError>,
    fallback = "Sign-in failed. Start again.",
  ) => {
    const error = Cause.findErrorOption(cause);
    return Option.isSome(error) && isSetupError(error.value)
      ? (options.describeFailure?.(error.value) ?? error.value.detail)
      : fallback;
  };
  const scope = yield* Scope.Scope;
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);
  const timeoutMs = options.timeoutMs ?? 300_000;
  const empty: ProviderAuthState = {
    instanceId: options.instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    interaction: null,
    credentialOwner: options.credentialBinding.owner,
  };
  const snapshot = yield* SubscriptionRef.make({ owner: null as string | null, state: empty });
  let active: Flow | undefined;
  let operation: "idle" | "auth" | "stopping" | "closed" = "idle";
  let closed = false;
  const setOperation = (next: typeof operation) => {
    if (operation === "closed") return;
    const pending = operation === "auth" || operation === "stopping";
    const nextPending = next === "auth" || next === "stopping";
    operation = next;
    if (pending !== nextPending) options.onCredentialChange?.(nextPending);
  };
  const setIdleIfStopping = () => {
    if (!closed && operation === "stopping") setOperation("idle");
  };
  const sessions = new Set<CredentialAccessScope>();
  const stopOwnedSessions = Effect.suspend(() =>
    Effect.forEach(Array.from(sessions), (session) => session.close, {
      discard: true,
      concurrency: "unbounded",
    }),
  );
  const publish = (flow: Flow, patch: Partial<ProviderAuthState>) =>
    Effect.suspend(() =>
      active === flow
        ? SubscriptionRef.update(snapshot, (current) => ({
            owner: flow.owner,
            state: { ...current.state, ...patch },
          }))
        : Effect.void,
    );

  const requireFlow = Effect.fnUntraced(function* (owner: string, id: string) {
    if (
      operation !== "auth" ||
      !active ||
      active.owner !== owner ||
      active.id !== id ||
      (yield* Clock.currentTimeMillis) >= active.expiresAt
    ) {
      return yield* new ProviderSetupError({
        instanceId: options.instanceId,
        operation: "respond",
        detail: "This sign-in is no longer active in this client.",
      });
    }
    return active;
  });

  const refreshMethods = options.methods.pipe(
    Effect.flatMap((methods) =>
      SubscriptionRef.update(snapshot, (current) => ({
        ...current,
        state: { ...current.state, methods },
      })),
    ),
    Effect.catch((error) =>
      SubscriptionRef.update(snapshot, (current) => ({
        ...current,
        state: { ...current.state, methods: current.state.methods ?? [], message: error.detail },
      })),
    ),
  );
  yield* refreshMethods.pipe(Effect.forkIn(scope));

  const controller: ProviderAuth.ProviderAuthController = {
    credentialBinding: options.credentialBinding,
    adoptCredentials: Effect.fn("providerAuthFlow.adoptCredentials")(function* (
      update,
      stopSessions,
    ) {
      yield* lock.withPermit(
        Effect.gen(function* () {
          if (closed || operation !== "idle")
            return yield* new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "import",
              detail: "Finish or cancel the existing sign-in first.",
            });
          setOperation("stopping");
        }),
      );
      const result = yield* Effect.gen(function* () {
        yield* stopOwnedSessions;
        yield* stopSessions;
        yield* update;
        yield* refreshMethods;
      }).pipe(Effect.exit);
      const state: ProviderAuthState = {
        ...empty,
        methods: snapshot.value.state.methods ?? [],
        phase: Exit.isSuccess(result) ? "succeeded" : "failed",
        message: Exit.isSuccess(result) ? null : failureMessage(result.cause),
      };
      yield* lock.withPermit(
        Effect.gen(function* () {
          if (closed || operation !== "stopping") return;
          yield* SubscriptionRef.set(snapshot, { owner: null, state });
          setIdleIfStopping();
        }),
      );
      if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      return state;
    }, Effect.uninterruptible),
    refreshMethods,
    ...(options.removeMethod
      ? {
          removeMethod: Effect.fn("providerAuthFlow.removeMethod")(function* (methodId: string) {
            return yield* lock.withPermit(
              Effect.gen(function* () {
                if (operation !== "idle")
                  return yield* new ProviderSetupError({
                    instanceId: options.instanceId,
                    operation: "removeMethod",
                    detail: "Finish or cancel the existing sign-in first.",
                  });
                yield* options.removeMethod!(methodId);
                const methods = yield* options.methods;
                const state = { ...empty, methods };
                yield* SubscriptionRef.set(snapshot, { owner: null, state });
                return state;
              }),
            );
          }, Effect.uninterruptible),
        }
      : {}),
    invalidate: lock.withPermit(
      Effect.gen(function* () {
        if (operation !== "idle") return;
        yield* stopOwnedSessions;
        yield* SubscriptionRef.set(snapshot, {
          owner: null,
          state: {
            ...empty,
            methods: snapshot.value.state.methods ?? [],
            message: "This provider's shared sign-in changed.",
          },
        });
      }),
    ),
    isChangingCredentials: Effect.sync(() => operation !== "idle"),
    withAccess: (task) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const parent = yield* Scope.Scope;
          const child = yield* lock.withPermit(
            Effect.gen(function* () {
              if (operation !== "idle")
                return yield* new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "session",
                  detail: "Provider sign-in is changing. Try again after it finishes.",
                });
              // Jones: the parent joins this close, so a failed startup teardown stays failed.
              const child = yield* makeCredentialAccessScope(parent);
              sessions.add(child);
              yield* Scope.addFinalizer(
                child.scope,
                Effect.sync(() => {
                  sessions.delete(child);
                }),
              );
              return child;
            }),
          );
          const fiber = yield* restore(task).pipe(
            Effect.provideService(Scope.Scope, child.scope),
            Effect.forkIn(child.scope),
          );
          return yield* restore(Fiber.await(fiber)).pipe(
            Effect.flatten,
            Effect.onError(() => child.close),
          );
        }),
      ),
    start: (owner, stopSessions = Effect.void, selectedMethodId, returnUrl, callbackMode) =>
      lock.withPermit(
        Effect.gen(function* () {
          if (!closed && operation === "auth" && active?.owner === owner)
            return snapshot.value.state;
          if (closed || operation !== "idle")
            return yield* new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "start",
              detail: "Provider setup is already in progress.",
            });
          const id = yield* random.uuidV4().pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "start",
                  detail: "Could not start sign-in. Try again.",
                  cause,
                }),
            ),
          );
          const expiresAt = (yield* Clock.currentTimeMillis) + timeoutMs;
          if (closed || operation !== "idle")
            return yield* new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "start",
              detail: "Provider setup is already in progress.",
            });
          const flow: Flow = {
            id,
            owner,
            expiresAt,
            respond: undefined,
          };
          active = flow;
          setOperation("auth");
          const state: ProviderAuthState = {
            ...empty,
            methods: snapshot.value.state.methods ?? [],
            phase: "starting",
            flowId: id,
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(flow.expiresAt)),
            message: "Starting sign-in.",
          };
          yield* SubscriptionRef.set(snapshot, { owner, state });
          if (closed) {
            active = undefined;
            return yield* new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "start",
              detail: "Provider setup is already in progress.",
            });
          }
          flow.fiber = yield* Effect.gen(function* () {
            const methods = yield* options.methods;
            yield* publish(flow, { methods });
            const methodId = selectedMethodId ?? options.defaultMethodId ?? methods[0]?.id;
            if (!methodId || !methods.some((method) => method.id === methodId))
              return yield* new ProviderSetupError({
                instanceId: options.instanceId,
                operation: "start",
                detail: "The provider did not advertise this sign-in method.",
              });
            yield* stopSessions.pipe(Effect.ensuring(stopOwnedSessions));
            yield* options.authenticate(methodId, {
              flowId: id,
              expiresAt: flow.expiresAt,
              ...(returnUrl ? { returnUrl } : {}),
              ...(callbackMode ? { callbackMode } : {}),
              // Terminal sign-in updates this for every output chunk within the auth operation.
              setInteraction: Effect.fnUntraced(function* (interaction, respond, complete) {
                if (active !== flow) return;
                flow.respond = respond;
                flow.complete = complete;
                yield* publish(flow, {
                  phase: "waiting",
                  interaction,
                  authorizationUrl:
                    interaction.type === "browser" || interaction.type === "deviceCode"
                      ? interaction.url
                      : null,
                  message: "Complete sign-in to continue.",
                });
              }),
              verifying: Effect.gen(function* () {
                flow.respond = undefined;
                flow.complete = undefined;
                yield* publish(flow, {
                  phase: "verifying",
                  interaction: null,
                  authorizationUrl: null,
                  message: "Checking provider sign-in.",
                });
              }),
            });
          }).pipe(
            Effect.scoped,
            Effect.timeoutOrElse({
              duration: timeoutMs,
              orElse: () =>
                Effect.fail(
                  new ProviderSetupError({
                    instanceId: options.instanceId,
                    operation: "start",
                    detail: "Sign-in expired. Start again.",
                  }),
                ),
            }),
            Effect.exit,
            Effect.flatMap((result) =>
              Effect.gen(function* () {
                const finishing = yield* lock.withPermit(
                  Effect.sync(() => {
                    if (closed || active !== flow) return false;
                    setOperation("stopping");
                    return true;
                  }),
                );
                if (!finishing) return;
                if (flow.responseFiber) yield* Fiber.interrupt(flow.responseFiber);
                yield* lock.withPermit(
                  Effect.gen(function* () {
                    if (closed || active !== flow) return;
                    if (options.refreshMethodsAfterAuth) yield* refreshMethods;
                    if (closed || active !== flow) return;
                    yield* publish(flow, {
                      phase: Exit.isSuccess(result) ? "succeeded" : "failed",
                      interaction: null,
                      authorizationUrl: null,
                      expiresAt: null,
                      message: Exit.isSuccess(result)
                        ? "Sign-in complete."
                        : failureMessage(result.cause),
                    });
                    if (closed || active !== flow) return;
                    active = undefined;
                    setIdleIfStopping();
                  }),
                );
              }),
            ),
            Effect.interruptible,
            Effect.forkIn(scope),
          );
          return state;
        }).pipe(Effect.uninterruptible),
      ),
    respond: (owner, input) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { flow, fiber, ready } = yield* lock.withPermit(
            Effect.gen(function* () {
              const flow = yield* requireFlow(owner, input.flowId);
              const interaction = snapshot.value.state.interaction;
              if (
                !interaction ||
                interaction.id !== input.interactionId ||
                interaction.type !== input.response.type ||
                !flow.respond
              )
                return yield* new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "respond",
                  detail: "This sign-in interaction is no longer available.",
                });
              if (flow.responseFiber)
                return yield* new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "respond",
                  detail: "A sign-in response is already in progress.",
                });
              const ready = yield* Deferred.make<void>();
              const callback = flow.respond;
              const fiber = yield* Deferred.await(ready).pipe(
                Effect.andThen(Effect.suspend(() => callback(input.response))),
                Effect.interruptible,
                Effect.forkIn(scope),
              );
              flow.responseFiber = fiber;
              return { flow, fiber, ready };
            }),
          );
          yield* Deferred.succeed(ready, undefined);
          yield* restore(Fiber.join(fiber)).pipe(
            Effect.onInterrupt(() => Fiber.interrupt(fiber).pipe(Effect.asVoid)),
            Effect.ensuring(
              lock.withPermit(
                Effect.sync(() => {
                  if (flow.responseFiber === fiber) delete flow.responseFiber;
                }),
              ),
            ),
          );
          return snapshot.value.state;
        }),
      ),
    complete: (owner, input) =>
      lock.withPermit(
        Effect.gen(function* () {
          const flow = yield* requireFlow(owner, input.flowId);
          const interaction = snapshot.value.state.interaction;
          if (
            snapshot.value.state.phase !== "waiting" ||
            interaction?.type !== "browser" ||
            !interaction.acceptsCallback ||
            !flow.complete
          )
            return yield* new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "complete",
              detail: "This sign-in does not accept a redirect URL.",
            });
          yield* flow.complete(input.callbackUrl);
          return snapshot.value.state;
        }),
      ),
    cancel: Effect.fn("providerAuthFlow.cancel")(function* (owner, id) {
      const flow = yield* lock.withPermit(
        Effect.gen(function* () {
          const flow = yield* requireFlow(owner, id);
          yield* publish(flow, {
            phase: "cancelled",
            interaction: null,
            authorizationUrl: null,
            expiresAt: null,
            message: "Sign-in cancelled.",
          });
          active = undefined;
          if (!closed) setOperation("stopping");
          return flow;
        }),
      );
      if (flow.responseFiber) yield* Fiber.interrupt(flow.responseFiber);
      if (flow.fiber) yield* Fiber.interrupt(flow.fiber);
      yield* lock.withPermit(Effect.sync(setIdleIfStopping));
      return snapshot.value.state;
    }, Effect.uninterruptible),
    logout: Effect.fn("providerAuthFlow.logout")(function* (stopSessions, cleanup) {
      let admitted = false;
      const { result, worker } = yield* runProviderSignOut(options.instanceId, (checkDeadline) =>
        Effect.gen(function* () {
          const flow = yield* lock.withPermit(
            Effect.gen(function* () {
              yield* checkDeadline;
              if (closed || (operation !== "idle" && operation !== "auth"))
                return yield* new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "logout",
                  detail: "Provider setup is already stopping.",
                });
              admitted = true;
              setOperation("stopping");
              const flow = active;
              active = undefined;
              return flow;
            }),
          );
          if (flow?.responseFiber) yield* Fiber.interrupt(flow.responseFiber);
          if (flow?.fiber) yield* Fiber.interrupt(flow.fiber);
          yield* checkDeadline.pipe(
            Effect.andThen(stopSessions),
            Effect.ensuring(stopOwnedSessions),
          );
          // Owned startups stop first, so this joins their native teardown instead of waiting it out.
          if (cleanup) yield* checkDeadline.pipe(Effect.andThen(cleanup.awaitRetirement));
          yield* checkDeadline;
          const message = yield* options.logout;
          if (options.refreshMethodsAfterAuth) {
            yield* checkDeadline.pipe(Effect.andThen(refreshMethods));
          }
          return message;
        }),
      );
      if (!admitted && Exit.isFailure(result)) {
        worker.interruptUnsafe();
        return yield* Effect.failCause(result.cause);
      }
      const state: ProviderAuthState = {
        ...empty,
        methods: snapshot.value.state.methods ?? [],
        phase: Exit.isSuccess(result) ? "idle" : "failed",
        message: Exit.isSuccess(result)
          ? (result.value ?? "Signed out.")
          : failureMessage(result.cause, "Could not sign out. Try again."),
      };
      if (!closed) yield* SubscriptionRef.set(snapshot, { owner: null, state });
      // A timed-out worker still owns cleanup. Release credential admission only when it settles.
      worker.addObserver(setIdleIfStopping);
      if (worker.pollUnsafe() === undefined) cleanup?.trackCleanup(worker);
      if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      return state;
    }, Effect.uninterruptible),
    subscribe: (owner) =>
      SubscriptionRef.changes(snapshot).pipe(
        Stream.map((current) =>
          current.owner === null || current.owner === owner
            ? current.state
            : {
                ...current.state,
                flowId: null,
                authorizationUrl: null,
                interaction: null,
                expiresAt: null,
                message: ["starting", "waiting", "verifying"].includes(current.state.phase)
                  ? "Sign-in is in progress in another client."
                  : current.state.message,
              },
        ),
      ),
  };
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      setOperation("closed");
      const flow = active;
      active = undefined;
      if (flow?.responseFiber) yield* Fiber.interrupt(flow.responseFiber);
      if (flow?.fiber) yield* Fiber.interrupt(flow.fiber);
      // Settings rebuild instances; admitted sessions sharing this binding retain their own scopes.
    }),
  );
  return controller;
});
