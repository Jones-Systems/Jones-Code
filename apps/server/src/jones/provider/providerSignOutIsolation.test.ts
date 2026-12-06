import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ProviderAuthState } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderAuthService from "../../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";

const providerA = ProviderInstanceId.make("provider-a");
const providerB = ProviderInstanceId.make("provider-b");
const sharedPeer = ProviderInstanceId.make("shared-peer");
const owner = "test-client";
type Controller = ProviderAuthService.ProviderAuthController;

function makeService(controllers: ReadonlyArray<readonly [ProviderInstanceId, Controller]>) {
  const driverKind = ProviderDriverKind.make("test");
  const instances = controllers.map(([instanceId, auth]): ProviderInstance => ({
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
  }));
  const lookup = (id: ProviderInstanceId) => instances.find(({ instanceId }) => instanceId === id);
  return ProviderAuthService.makeProviderAuthService.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getCatalogSource: lookup,
          getInstance: (instanceId) => Effect.succeed(lookup(instanceId)),
          listInstances: Effect.succeed(instances),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([]),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
      ),
    ),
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
      const service = yield* makeService([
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
      const service = yield* makeService([[providerA, controller]]);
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
