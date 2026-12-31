import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "../../connection/catalog.ts";
import * as ConnectionDriver from "../../connection/driver.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../../connection/model.ts";
import * as EnvironmentRegistry from "../../connection/registry.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../../rpc/protocol.ts";
import type * as RpcSession from "../../rpc/session.ts";
import { createEnvironmentCatalogAtoms } from "../../state/connections.ts";
import {
  createEnvironmentQueryAtomFamily,
  environmentConnectionAtom,
} from "../../state/runtime.ts";
import { makeFakePlatform } from "../../../testkit/FakePlatform.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-live-fast-path");
const CONNECTION_ID = "bearer:live-fast-path";

const CONFIG_WITHOUT_CAPABILITIES = {
  environment: { capabilities: {} },
} as unknown as ServerConfig;

describe("live supervisor acquisition and shared connection state", () => {
  it.effect(
    "does not block registry.run behind a pending followServerLabel persistence write",
    () =>
      Effect.gen(function* () {
        const platform = yield* makeFakePlatform();
        const driver = Layer.succeed(
          ConnectionDriver.ConnectionDriver,
          ConnectionDriver.ConnectionDriver.of({
            connect: (entry) =>
              Effect.succeed({
                prepared: {
                  environmentId: entry.target.environmentId,
                  label: entry.target.label,
                  httpBaseUrl: "https://live.example.test",
                  socketUrl: "wss://live.example.test/ws",
                  httpAuthorization: null,
                  target: entry.target,
                },
                session: {
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.succeed(CONFIG_WITHOUT_CAPABILITIES),
                  subscribeServerConfig: () => Stream.never,
                  ready: Effect.void,
                  probe: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
                refusedRouteIds: [],
              }),
            preflight: () => Effect.succeed("silent"),
            checkHost: () => Effect.succeed("unchecked"),
          }),
        );

        const registry = yield* EnvironmentRegistry.make.pipe(
          Effect.provide(Layer.mergeAll(platform.makeLayer(), driver)),
        );

        const target = new BearerConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "Initial label",
          connectionId: CONNECTION_ID,
        });
        yield* registry.register(
          new BearerConnectionRegistration({
            target,
            profile: new BearerConnectionProfile({
              connectionId: CONNECTION_ID,
              environmentId: ENVIRONMENT_ID,
              label: "Initial label",
              httpBaseUrl: "https://live.example.test",
              wsBaseUrl: "wss://live.example.test",
            }),
            credential: new BearerConnectionCredential({ token: "token" }),
          }),
        );

        // Acquire once so the supervisor is live in `serviceScopes`.
        const liveSupervisor = yield* registry.run(
          ENVIRONMENT_ID,
          EnvironmentSupervisor.EnvironmentSupervisor,
        );

        const setRoutesStarted = yield* Deferred.make<void>();
        const releaseSetRoutes = yield* Deferred.make<void>();
        platform.storage.beforeSetRoutes = () =>
          Deferred.succeed(setRoutesStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSetRoutes)),
          );

        const labelUpdateFiber = yield* registry
          .followServerLabel(ENVIRONMENT_ID, "Server reported label")
          .pipe(Effect.forkScoped);
        yield* Deferred.await(setRoutesStarted);

        // Must return the already-live supervisor without blocking behind `setRoutes`.
        const acquiredDuringLabelSave = yield* registry.run(
          ENVIRONMENT_ID,
          EnvironmentSupervisor.EnvironmentSupervisor,
        );
        expect(acquiredDuringLabelSave).toBe(liveSupervisor);

        yield* Deferred.succeed(releaseSetRoutes, undefined);
        const updated = yield* Fiber.join(labelUpdateFiber);
        expect(Option.isSome(updated)).toBe(true);
        expect(Option.getOrThrow(updated).target.label).toBe("Server reported label");

        const acquiredAfterLabelSave = yield* registry.run(
          ENVIRONMENT_ID,
          EnvironmentSupervisor.EnvironmentSupervisor,
        );
        expect(acquiredAfterLabelSave).toBe(liveSupervisor);
      }),
  );

  it.effect(
    "keeps environmentConnectionAtom warm when catalog stateAtom is mounted and preserves stateAtom identity on session-only changes",
    () =>
      Effect.gen(function* () {
        const connectedState: SupervisorConnectionState = {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        };
        const firstSession = {
          initialConfig: Effect.succeed(CONFIG_WITHOUT_CAPABILITIES),
        } as unknown as RpcSession.RpcSession;
        const secondSession = {
          initialConfig: Effect.succeed(CONFIG_WITHOUT_CAPABILITIES),
        } as unknown as RpcSession.RpcSession;

        const stateRef = yield* SubscriptionRef.make(connectedState);
        const sessionRef = yield* SubscriptionRef.make(Option.some(firstSession));
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new BearerConnectionTarget({
            environmentId: ENVIRONMENT_ID,
            label: "Warm environment",
            connectionId: CONNECTION_ID,
          }),
          state: stateRef,
          session: sessionRef,
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });

        let followStreamCalls = 0;
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          _environmentId,
          effect,
        ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          _environmentId,
          stream,
        ) =>
          Stream.suspend(() => {
            followStreamCalls += 1;
            return Stream.provideService(
              stream,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisor,
            );
          });
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
        );
        const catalog = createEnvironmentCatalogAtoms(runtime);
        const atoms = AtomRegistry.make();
        const stateAtom = catalog.stateAtom(ENVIRONMENT_ID);
        const unmountState = atoms.mount(stateAtom);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unmountState();
            atoms.dispose();
          }),
        );
        yield* Effect.yieldNow;

        const initialStateResult = atoms.get(stateAtom);
        expect(AsyncResult.isSuccess(initialStateResult)).toBe(true);
        if (AsyncResult.isSuccess(initialStateResult)) {
          expect(initialStateResult.value).toBe(connectedState);
        }

        // Mounting `stateAtom` already warmed the shared `environmentConnectionAtom`.
        const connectionResult = atoms.get(environmentConnectionAtom(runtime, ENVIRONMENT_ID));
        expect(AsyncResult.isSuccess(connectionResult)).toBe(true);
        if (AsyncResult.isSuccess(connectionResult)) {
          expect(connectionResult.value?.[0]).toBe(connectedState);
          expect(Option.getOrUndefined(connectionResult.value?.[1] ?? Option.none())).toBe(
            firstSession,
          );
        }

        // A newly mounted query reuses the warm connection stream without starting another one.
        let queryExecutions = 0;
        const queryFamily = createEnvironmentQueryAtomFamily(runtime, {
          label: "test.warm-connection-query",
          staleTimeMs: 60_000,
          execute: () =>
            Effect.sync(() => {
              queryExecutions += 1;
              return "ready";
            }),
        });
        const queryAtom = queryFamily({ environmentId: ENVIRONMENT_ID, input: undefined });
        const unmountQuery = atoms.mount(queryAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmountQuery));
        const queryValue = yield* AtomRegistry.getResult(atoms, queryAtom, {
          suspendOnWaiting: true,
        });
        expect(queryValue).toBe("ready");
        expect(queryExecutions).toBe(1);
        expect(followStreamCalls).toBe(1);

        // A session-only change updates the shared connection atom without republishing `stateAtom`.
        yield* SubscriptionRef.set(sessionRef, Option.some(secondSession));
        yield* Effect.yieldNow;
        expect(atoms.get(stateAtom)).toBe(initialStateResult);
      }),
  );
});
