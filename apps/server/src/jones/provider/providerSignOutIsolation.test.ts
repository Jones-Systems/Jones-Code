import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type OrchestrationV2ProviderSession,
  type ProviderAuthState,
} from "@t3tools/contracts";
import { AcpProviderCapabilitiesV2 } from "@t3tools/provider-acp/server/adapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderAuthService from "../../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import { makeProviderSessionClosures } from "./providerSessionClosures.ts";

const providerA = ProviderInstanceId.make("provider-a");
const providerB = ProviderInstanceId.make("provider-b");
const sharedPeer = ProviderInstanceId.make("shared-peer");
const owner = "test-client";
type Controller = ProviderAuthService.ProviderAuthController;

const threadId = ThreadId.make("sign-out-thread");

const driverKind = ProviderDriverKind.make("test");
const makeInstance = (instanceId: ProviderInstanceId, auth: Controller): ProviderInstance => ({
  instanceId,
  auth,
  driverKind,
  enabled: true,
  displayName: undefined,
  continuationIdentity: { driverKind, continuationKey: instanceId },
  get snapshot(): never {
    throw new Error("Credential changes do not need provider snapshots");
  },
  get orchestrationAdapter(): never {
    throw new Error("No provider adapter is required");
  },
  get textGeneration(): never {
    throw new Error("No provider text generation is required");
  },
});

function makeService(
  controllers: ReadonlyArray<readonly [ProviderInstanceId, Controller]>,
  session?: {
    record: OrchestrationV2ProviderSession;
    release: ProviderSessionManager.ProviderSessionManagerV2["Service"]["release"];
    closeInstance: ProviderSessionManager.ProviderSessionManagerV2["Service"]["closeInstance"];
  },
) {
  const instances = controllers.map(([instanceId, auth]) => makeInstance(instanceId, auth));
  const lookup = (id: ProviderInstanceId) => instances.find(({ instanceId }) => instanceId === id);
  const service = ProviderAuthService.makeProviderAuthService.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getCatalogSource: lookup,
          getInstance: (instanceId) => Effect.succeed(lookup(instanceId)),
          listInstances: Effect.succeed(instances),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed(session ? [threadId] : []),
          getThreadRecords: () =>
            Effect.succeed({ providerSessions: session ? [session.record] : [] } as never),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)(
          session
            ? { release: session.release, closeInstance: session.closeInstance }
            : { closeInstance: () => Effect.void },
        ),
      ),
    ),
  );
  return service.pipe(
    Effect.map((service) => ({
      service,
      replaceAuth: (instanceId: ProviderInstanceId, auth: Controller) => {
        const index = instances.findIndex((instance) => instance.instanceId === instanceId);
        instances[index] = makeInstance(instanceId, auth);
      },
    })),
  );
}

function stubController(
  instanceId: ProviderInstanceId,
  binding: NonNullable<Controller["credentialBinding"]>,
) {
  const state: ProviderAuthState = {
    instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
  };
  return {
    credentialBinding: binding,
    start: () => Effect.succeed({ ...state, phase: "starting" as const }),
    logout: () => Effect.succeed(state),
    cancel: () => Effect.die("No cancellation expected"),
    complete: () => Effect.die("No completion expected"),
    subscribe: () => Stream.succeed(state),
  } satisfies Controller;
}

it.effect(
  "a blocked sign-out serializes its instance and shared credential peer while unrelated auth proceeds",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const binding = { owner: "provider", key: "shared" } as const;
      const a = stubController(providerA, binding);
      const { service } = yield* makeService([
        [
          providerA,
          {
            ...a,
            logout: () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(a.logout()),
              ),
          },
        ],
        [providerB, stubController(providerB, { owner: "t3", key: binding.key })],
        [sharedPeer, stubController(sharedPeer, binding)],
      ]);
      const signingOut = yield* service.logout({ instanceId: providerA }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const signInSame = yield* service
        .start({ instanceId: providerA }, owner)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const signOutShared = yield* service
        .logout({ instanceId: sharedPeer })
        .pipe(Effect.forkChild({ startImmediately: true }));

      yield* Effect.gen(function* () {
        const unrelated = yield* Effect.gen(function* () {
          assert.equal((yield* service.start({ instanceId: providerB }, owner)).phase, "starting");
          assert.equal((yield* service.logout({ instanceId: providerB })).phase, "idle");
        }).pipe(Effect.forkChild({ startImmediately: true }));
        assert.isDefined(unrelated.pollUnsafe());
        yield* Fiber.join(unrelated);
        assert.isUndefined(signInSame.pollUnsafe());
        assert.isUndefined(signOutShared.pollUnsafe());
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(signingOut);
      assert.equal((yield* Fiber.join(signInSame)).phase, "starting");
      assert.equal((yield* Fiber.join(signOutShared)).phase, "idle");
    }),
);

it.effect.each(["auth fiber", "owned scope"] as const)(
  "sign-out times out draining a stuck %s and releases its service permit",
  (stuck) =>
    Effect.gen(function* () {
      const admitted = yield* Deferred.make<void>();
      const cleaningUp = yield* Deferred.make<void>();
      const finishCleanup = yield* Deferred.make<void>();
      const reopened = yield* Deferred.make<void>();
      const cleanup = Deferred.succeed(cleaningUp, undefined).pipe(
        Effect.andThen(Deferred.await(finishCleanup)),
      );
      let nativeLogoutCalls = 0;
      const controller = yield* ProviderAuthFlow.make({
        instanceId: providerA,
        credentialBinding: { owner: "provider", key: "test-binding" },
        methods: Effect.succeed([{ id: "test", name: "Test", description: null, type: "agent" }]),
        authenticate: () =>
          Effect.addFinalizer(() => cleanup).pipe(
            Effect.andThen(Deferred.succeed(admitted, undefined)),
            Effect.andThen(Effect.never),
          ),
        logout: Effect.sync(() => {
          nativeLogoutCalls++;
        }),
        onCredentialChange: (pending) => {
          if (!pending) Deferred.doneUnsafe(reopened, Effect.void);
        },
      });
      const { service } = yield* makeService([[providerA, controller]]);
      if (stuck === "auth fiber") {
        yield* service.start({ instanceId: providerA }, owner);
        yield* Deferred.await(admitted);
      } else {
        yield* controller.withAccess!(Effect.addFinalizer(() => cleanup));
      }

      const signOut = yield* service
        .logout({ instanceId: providerA })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.gen(function* () {
        yield* Deferred.await(cleaningUp);
        yield* TestClock.adjust("74 seconds");
        assert.isUndefined(signOut.pollUnsafe());
        yield* TestClock.adjust("1 second");
        assert.isDefined(signOut.pollUnsafe());
        const failure = yield* Fiber.join(signOut);
        assert.equal(failure.operation, "logout");
        assert.include(failure.detail, "Sign-out timed out");
        const status = yield* controller
          .subscribe(owner)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        assert.equal(status.phase, "failed");
        assert.equal(status.message, failure.detail);
        assert.equal(nativeLogoutCalls, 0);
        const blocked = yield* Effect.flip(service.start({ instanceId: providerA }, owner));
        assert.include(blocked.detail, "in progress");
        const blockedRetry = yield* Effect.flip(service.logout({ instanceId: providerA }));
        assert.include(blockedRetry.detail, "already stopping");
      }).pipe(Effect.ensuring(Deferred.succeed(finishCleanup, undefined)));

      yield* Deferred.await(reopened);
      assert.equal(nativeLogoutCalls, 0);
      assert.equal((yield* service.logout({ instanceId: providerA })).phase, "idle");
      assert.equal(nativeLogoutCalls, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("sign-out waits past the session manager's 30-second close budget", () =>
  Effect.gen(function* () {
    const sessionScope = yield* Scope.make();
    const closing = yield* Deferred.make<void>();
    const finishClose = yield* Deferred.make<void>();
    const closures = yield* makeProviderSessionClosures(Effect.void);
    yield* closures.register(sessionScope, providerA);
    yield* closures.beginStartup(sessionScope);
    yield* closures.markLive(sessionScope);
    const now = yield* DateTime.now;
    const id = ProviderSessionId.make("closing-session");
    let nativeLogoutCalls = 0;
    const controller = yield* ProviderAuthFlow.make({
      instanceId: providerA,
      credentialBinding: { owner: "provider", key: "acp:test-agent" },
      methods: Effect.succeed([]),
      authenticate: () => Effect.void,
      logout: Effect.sync(() => {
        nativeLogoutCalls++;
      }),
    });
    yield* controller.withAccess!(
      Effect.addFinalizer(() =>
        Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(finishClose))),
      ),
    ).pipe(Effect.provideService(Scope.Scope, sessionScope));
    const { service } = yield* makeService([[providerA, controller]], {
      record: {
        id,
        driver: ProviderDriverKind.make("test"),
        providerInstanceId: providerA,
        status: "ready",
        cwd: "/workspace",
        model: null,
        capabilities: AcpProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
      release: ({ providerSessionId, reason }) =>
        closures
          .closeWithin(sessionScope, Scope.close(sessionScope, Exit.void), {
            providerSessionId,
            reason,
          })
          .pipe(Effect.asVoid),
      closeInstance: (instanceId, options) =>
        options?.awaitRetirement
          ? closures.retire({ instanceId }, Effect.void, () => Effect.succeed(false))
          : Effect.void,
    });

    const signOut = yield* service.logout({ instanceId: providerA }).pipe(Effect.forkChild);
    yield* Effect.gen(function* () {
      yield* Deferred.await(closing);
      yield* TestClock.adjust("30 seconds");
      assert.isUndefined(signOut.pollUnsafe());
      assert.equal(nativeLogoutCalls, 0);
    }).pipe(Effect.ensuring(Deferred.succeed(finishClose, undefined)));
    assert.equal((yield* Fiber.join(signOut)).phase, "idle");
    assert.equal(nativeLogoutCalls, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("timed-out native sign-out fences the original binding across controller rebuilds", () =>
  Effect.gen(function* () {
    const controllerScope = yield* Scope.make();
    const enteredLogout = yield* Deferred.make<void>();
    const finishLogout = yield* Deferred.make<void>();
    const binding = { owner: "provider", key: "acp:test-agent" } as const;
    const controller = yield* ProviderAuthFlow.make({
      instanceId: providerA,
      credentialBinding: binding,
      methods: Effect.succeed([]),
      authenticate: () => Effect.void,
      logout: Deferred.succeed(enteredLogout, undefined).pipe(
        Effect.andThen(Deferred.await(finishLogout)),
      ),
    }).pipe(Effect.provideService(Scope.Scope, controllerScope));
    const { service, replaceAuth } = yield* makeService([
      [providerA, controller],
      [sharedPeer, stubController(sharedPeer, binding)],
    ]);
    const signOut = yield* service
      .logout({ instanceId: providerA })
      .pipe(Effect.flip, Effect.forkChild);
    yield* Effect.gen(function* () {
      yield* Deferred.await(enteredLogout);
      yield* TestClock.adjust("75 seconds");
      assert.include((yield* Fiber.join(signOut)).detail, "Sign-out timed out");

      const startPeer = service.start({ instanceId: sharedPeer }, owner);
      assert.include((yield* Effect.flip(startPeer)).detail, "shared sign-in");
      replaceAuth(providerA, stubController(providerA, { ...binding, key: "acp:replacement" }));
      yield* Scope.close(controllerScope, Exit.void);
      assert.include((yield* Effect.flip(startPeer)).detail, "shared sign-in");
      const sameInstance = yield* Effect.flip(service.start({ instanceId: providerA }, owner));
      assert.include(sameInstance.detail, "cleanup is still in progress");
    }).pipe(Effect.ensuring(Deferred.succeed(finishLogout, undefined)));

    yield* TestClock.adjust(0);
    assert.equal((yield* service.start({ instanceId: sharedPeer }, owner)).phase, "starting");
    assert.equal((yield* service.start({ instanceId: providerA }, owner)).phase, "starting");
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("a second close of a registered scope joins the finalizers already running", () =>
  Effect.gen(function* () {
    const finishTeardown = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const closures = yield* makeProviderSessionClosures(Effect.void);
      const parent = yield* Scope.make();
      const sessionScope = yield* Scope.fork(parent);
      const teardownStarted = yield* Deferred.make<void>();
      yield* closures.register(sessionScope, providerA);
      yield* Scope.addFinalizer(
        sessionScope,
        Deferred.succeed(teardownStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishTeardown)),
        ),
      );

      // The parent's close is the first closer, as at server shutdown.
      const parentClose = yield* Scope.close(parent, Exit.void).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(teardownStarted);
      const completion = yield* closures.start(sessionScope, Scope.close(sessionScope, Exit.void));
      yield* Effect.yieldNow;
      assert.isFalse(yield* Deferred.isDone(completion));

      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(parentClose);
      assert.isTrue(Exit.isSuccess(yield* Deferred.await(completion)));
    }).pipe(Effect.ensuring(Deferred.succeed(finishTeardown, undefined)));
  }),
);

it.effect("an unmanaged close settles a registered startup that sign-out is waiting on", () =>
  Effect.gen(function* () {
    const finishTeardown = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const closures = yield* makeProviderSessionClosures(Effect.void);
      const parent = yield* Scope.make();
      const sessionScope = yield* Scope.fork(parent);
      let nativeClosed = false;
      yield* closures.register(sessionScope, providerA);
      yield* closures.beginStartup(sessionScope);
      yield* Scope.addFinalizer(
        sessionScope,
        Deferred.await(finishTeardown).pipe(
          Effect.andThen(
            Effect.sync(() => {
              nativeClosed = true;
            }),
          ),
        ),
      );

      const retired = yield* closures
        .retire({ instanceId: providerA }, Effect.void, () => Effect.succeed(false))
        .pipe(Effect.forkChild({ startImmediately: true }));
      const parentClose = yield* Scope.close(parent, Exit.void).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.yieldNow;
      assert.isUndefined(retired.pollUnsafe());

      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(parentClose);
      yield* Fiber.join(retired);
      assert.isTrue(nativeClosed);
      // A finished closure leaves nothing for a later sign-out to wait on.
      yield* closures.retire({ instanceId: providerA }, Effect.void, () => Effect.succeed(false));
    }).pipe(Effect.ensuring(Deferred.succeed(finishTeardown, undefined)));
  }),
);

it.effect("sign-out matches the credential binding captured when the session opened", () =>
  Effect.gen(function* () {
    const finishTeardown = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const binding = { owner: "provider", key: "acp:test-agent" } as const;
      const instances = new Map([
        [sharedPeer, makeInstance(sharedPeer, stubController(sharedPeer, binding))],
      ]);
      const closures = yield* makeProviderSessionClosures(Effect.void).pipe(
        Effect.provide(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getCatalogSource: (instanceId) => instances.get(instanceId),
            getInstance: (instanceId) => Effect.sync(() => instances.get(instanceId)),
          }),
        ),
      );
      const sessionScope = yield* Scope.make();
      yield* closures.register(sessionScope, sharedPeer);
      yield* closures.beginStartup(sessionScope);
      yield* closures.markLive(sessionScope);
      yield* Scope.addFinalizer(sessionScope, Deferred.await(finishTeardown));
      yield* closures.start(sessionScope, Scope.close(sessionScope, Exit.void));

      // The peer is removed after its release began; its captured binding still matches.
      instances.delete(sharedPeer);
      const retired = yield* closures
        .retire({ instanceId: providerA, credentialBinding: binding }, Effect.void, () =>
          Effect.succeed(false),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;
      assert.isUndefined(retired.pollUnsafe());
      yield* closures.retire(
        { instanceId: providerA, credentialBinding: { ...binding, key: "acp:other-agent" } },
        Effect.void,
        () => Effect.succeed(false),
      );

      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(retired);
    }).pipe(Effect.ensuring(Deferred.succeed(finishTeardown, undefined)));
  }),
);
