// Launcher-client cases dropped when the upstream test file replaced Jones's. They pin the
// capability gates that keep a strict recovery policy, settlement, retirement, outcome and
// handoff request from reaching an older native launcher. The helpers are local so the upstream
// test stays upstream.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServiceLauncherClient from "../../cloud/serviceLauncherClient.ts";
import * as ProcessRunner from "../../processRunner.ts";
import {
  decodeServiceLauncherChildMessage,
  decodeServiceLauncherContext,
  decodeServiceLauncherParentMessage,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  type ServiceLauncherChildMessage,
  type ServiceLauncherParentMessage,
} from "../../cloud/serviceProtocol.ts";
import * as UpdateAdmission from "../updates/UpdateAdmissionFence.ts";

class FakeLauncherProcess {
  readonly connected = true;
  readonly env: Record<string, string | undefined>;
  readonly sent: ServiceLauncherChildMessage[] = [];
  readonly #listeners = new Map<string, Set<(...args: ReadonlyArray<unknown>) => void>>();

  constructor(context: unknown) {
    this.env = { [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context) };
  }

  send = (message: ServiceLauncherChildMessage, callback?: (error: Error | null) => void) => {
    this.sent.push(message);
    callback?.(null);
    return true;
  };

  on = (event: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
    const listeners = this.#listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(event, listeners);
  };

  off = (event: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
    this.#listeners.get(event)?.delete(listener);
  };

  listenerCount() {
    return [...this.#listeners.values()].reduce((count, listeners) => count + listeners.size, 0);
  }

  emit(message: ServiceLauncherParentMessage) {
    for (const listener of this.#listeners.get("message") ?? []) listener(message);
  }
}

// Each request under test sends its IPC synchronously, before its first asynchronous
// boundary, so one scheduler turn lets a forked request reach the launcher. A missing
// message fails at once instead of waiting for a reply that never comes; the test then
// ends, interrupting the forked request.
const expectSent = (host: FakeLauncherProcess, count: number) =>
  Effect.gen(function* () {
    yield* Effect.yieldNow;
    expect(
      host.sent.length,
      `the client should have sent ${count} launcher message(s) without waiting`,
    ).toBeGreaterThanOrEqual(count);
  });

const makeClient = (host: FakeLauncherProcess, currentVersion: string) =>
  Effect.gen(function* () {
    const fence = yield* UpdateAdmission.make;
    return yield* ServiceLauncherClient.make({ currentVersion }).pipe(
      Effect.provideService(UpdateAdmission.UpdateAdmissionFence, fence),
      Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
      Effect.provideService(HostProcess.Environment, host.env),
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    );
  });

const operationId = "12345678-1234-4234-8234-123456789abc";
const stagedHandle = "22345678-1234-4234-8234-123456789abc";

const qualifiedContext = {
  protocol: SERVICE_LAUNCHER_PROTOCOL,
  childVersion: "1.0.0",
  qualifiedUpdatesProtocol: 1,
  startupGateProtocol: 1,
  updateOperationsProtocol: 1,
} as const;

it.effect("gates both settlement requests without sending IPC to an older launcher", () =>
  Effect.gen(function* () {
    for (const capability of [undefined, 2]) {
      const host = new FakeLauncherProcess({
        protocol: 4,
        childVersion: "1.0.0",
        updateSettlementProtocol: capability,
      });
      const client = yield* makeClient(host, "1.0.0");
      expect(client.qualifiedSettlement).toBe(false);
      const input = { operationId, requestId: "22345678-1234-4234-8234-123456789abc" };
      expect(yield* client.reconcileFailedUpdate!(input)).toEqual({
        result: "refused",
        reason: "capability-unsupported",
      });
      expect(
        yield* client.recordRetiredOperation!({ ...input, retiredLocation: "retired/operation" }),
      ).toEqual({ result: "refused", reason: "capability-unsupported" });
      expect(host.sent).toEqual([]);
      expect(host.listenerCount()).toBe(0);
    }
  }),
);

it.effect(
  "requires retirement capability and correlates a retirement after the install caller times out",
  () =>
    Effect.gen(function* () {
      const input = {
        operationId,
        stagedHandle,
        environmentId: "synthetic",
        currentVersion: "1.0.0",
        expectedInstalledSource: "a".repeat(40),
        targetSource: "b".repeat(40),
      };
      const oldHost = new FakeLauncherProcess(qualifiedContext);
      const old = yield* makeClient(oldHost, "1.0.0");
      expect(old.qualifiedRetirement).toBe(false);
      expect((yield* old.retireUpdate!(input)).retired).toBe(false);
      expect(oldHost.sent).toEqual([]);

      const host = new FakeLauncherProcess({ ...qualifiedContext, updateRetirementProtocol: 1 });
      const client = yield* makeClient(host, "1.0.0");
      const install = yield* Effect.forkChild(
        client
          .requestUpdate({
            operationId: input.operationId,
            stagedHandle: input.stagedHandle,
            targetVersion: "1.1.0",
            dbPath: "/synthetic/statev2.sqlite",
          })
          .pipe(Effect.result),
        { startImmediately: true },
      );
      yield* expectSent(host, 1);
      yield* TestClock.adjust(Duration.seconds(30));
      expect((yield* Fiber.join(install))._tag).toBe("Failure");
      const retire = yield* Effect.forkChild(client.retireUpdate!(input), {
        startImmediately: true,
      });
      yield* Effect.yieldNow;
      host.emit({ type: "update-accepted", updateId: input.operationId });
      host.emit({
        type: "update-retired",
        operationId: input.operationId,
        stagedHandle: "different",
        retired: true,
      });
      expect(host.listenerCount()).toBe(2);
      host.emit({
        type: "update-retired",
        operationId: input.operationId,
        stagedHandle: input.stagedHandle,
        retired: false,
        reason: "The operation was accepted before retirement.",
      });
      expect(yield* Fiber.join(retire)).toEqual({
        retired: false,
        reason: "The operation was accepted before retirement.",
      });
      expect(host.listenerCount()).toBe(0);
      expect(
        decodeServiceLauncherChildMessage({ type: "request-retire-update", ...input }),
      ).toEqual({ type: "request-retire-update", ...input });
    }),
);

it.effect(
  "refuses strict state policy on old launchers before running install work, and scopes policy to the exact operation",
  () =>
    Effect.gen(function* () {
      const input = {
        targetVersion: "1.1.0",
        dbPath: "/synthetic/statev2.sqlite",
        stagedHandle,
        operationId,
      };
      const oldHost = new FakeLauncherProcess(qualifiedContext);
      const old = yield* makeClient(oldHost, "1.0.0");
      let entered = false;
      const refusal = yield* old.withStateRecoveryPolicy!(
        input.operationId,
        "clone-required",
        Effect.sync(() => {
          entered = true;
        }),
      ).pipe(Effect.flip);
      expect(refusal).toMatchObject({
        _tag: "ServiceLauncherRejectedError",
        reason: expect.stringMatching(/^recovery-policy-unsupported:/),
      });
      // The direct request must be refused before anything reaches the launcher. Fork it so a
      // regression that sends IPC fails here instead of waiting for a reply that never comes.
      const direct = yield* Effect.forkChild(
        old.requestUpdate({ ...input, stateRecovery: "clone-required" }).pipe(Effect.flip),
        { startImmediately: true },
      );
      yield* Effect.yieldNow;
      const settled = direct.pollUnsafe();
      if (settled === undefined) yield* Fiber.interrupt(direct);
      expect(oldHost.sent).toEqual([]);
      expect(settled, "the strict-policy request should be refused without waiting").toBeDefined();
      const directRefusal = yield* Fiber.join(direct);
      expect(directRefusal).toMatchObject({
        _tag: "ServiceLauncherRejectedError",
        reason: expect.stringMatching(/^recovery-policy-unsupported:/),
      });
      expect(entered).toBe(false);
      expect(oldHost.sent).toEqual([]);

      const host = new FakeLauncherProcess({ ...qualifiedContext, stateRecoveryPolicyProtocol: 1 });
      const client = yield* makeClient(host, "1.0.0");
      expect(client.stateRecoveryPolicy).toBe(true);
      const request = yield* Effect.forkChild(
        client.withStateRecoveryPolicy!(
          input.operationId,
          "clone-required",
          client.requestUpdate(input),
        ),
        { startImmediately: true },
      );
      yield* expectSent(host, 1);
      expect(host.sent).toEqual([
        { type: "request-update", ...input, stateRecovery: "clone-required" },
      ]);
      host.emit({ type: "update-accepted", updateId: input.operationId });
      expect(yield* Fiber.join(request)).toBe(input.operationId);

      // A conflicting policy for the same operation is refused while the scope is open,
      // before anything reaches the launcher.
      const conflictHost = new FakeLauncherProcess({
        ...qualifiedContext,
        stateRecoveryPolicyProtocol: 1,
      });
      const conflictClient = yield* makeClient(conflictHost, "1.0.0");
      const conflict = yield* conflictClient.withStateRecoveryPolicy!(
        input.operationId,
        "clone-required",
        conflictClient.requestUpdate({ ...input, stateRecovery: "clone-or-copy" }),
      ).pipe(Effect.flip);
      expect(conflict).toMatchObject({
        _tag: "ServiceLauncherRejectedError",
        reason: expect.stringMatching(/^recovery-policy-conflict:/),
      });
      expect(conflictHost.sent).toEqual([]);

      // The policy scope closes, while this accepted instance stays fenced until exit.
      yield* client.withStateRecoveryPolicy!(input.operationId, "clone-or-copy", Effect.void);
      const legacyHost = new FakeLauncherProcess({
        ...qualifiedContext,
        stateRecoveryPolicyProtocol: 1,
      });
      const legacyClient = yield* makeClient(legacyHost, "1.0.0");
      const legacy = yield* Effect.forkChild(legacyClient.requestUpdate(input), {
        startImmediately: true,
      });
      yield* expectSent(legacyHost, 1);
      expect(legacyHost.sent.at(-1)).toEqual({ type: "request-update", ...input });
      legacyHost.emit({ type: "update-accepted", updateId: input.operationId });
      yield* Fiber.join(legacy);
      yield* client.withStateRecoveryPolicy!(
        input.operationId,
        "clone-required",
        Effect.fail("synthetic failure"),
      ).pipe(Effect.flip);
      // Failure releases the scope too, allowing a subsequent explicit policy.
      yield* client.withStateRecoveryPolicy!(input.operationId, "clone-or-copy", Effect.void);
    }),
);

it("decodes optional state policy capability and refuses malformed policy without weakening old requests", () => {
  const context = { protocol: SERVICE_LAUNCHER_PROTOCOL, childVersion: "1.0.0" };
  expect(decodeServiceLauncherContext(JSON.stringify(context))).toEqual(context);
  expect(
    decodeServiceLauncherContext(JSON.stringify({ ...context, stateRecoveryPolicyProtocol: 1 })),
  ).toEqual({ ...context, stateRecoveryPolicyProtocol: 1 });
  for (const flag of [0, 2, null, "1", true])
    expect(
      decodeServiceLauncherContext(
        JSON.stringify({ ...context, stateRecoveryPolicyProtocol: flag }),
      ),
    ).toBeUndefined();
  const request = {
    type: "request-update",
    targetVersion: "1.1.0",
    dbPath: "/synthetic/state.sqlite",
    stagedHandle: "stage",
  };
  expect(decodeServiceLauncherChildMessage(request)).toEqual(request);
  for (const stateRecovery of ["clone-required", "clone-or-copy"])
    expect(decodeServiceLauncherChildMessage({ ...request, stateRecovery })).toEqual({
      ...request,
      stateRecovery,
    });
  for (const stateRecovery of [null, "copy", "", 1, true])
    expect(decodeServiceLauncherChildMessage({ ...request, stateRecovery })).toBeUndefined();
  expect(
    decodeServiceLauncherChildMessage({
      ...request,
      stagedHandle: undefined,
      stateRecovery: "clone-required",
    }),
  ).toBeUndefined();
});

it.effect(
  "preserves the legacy default wire request for clone-or-copy on a launcher without the policy flag",
  () =>
    Effect.gen(function* () {
      const host = new FakeLauncherProcess(qualifiedContext);
      const client = yield* makeClient(host, "1.0.0");
      const input = {
        targetVersion: "1.1.0",
        dbPath: "/synthetic/statev2.sqlite",
        stagedHandle,
        operationId,
      };
      const request = yield* Effect.forkChild(
        client.requestUpdate({ ...input, stateRecovery: "clone-or-copy" }),
        { startImmediately: true },
      );
      yield* expectSent(host, 1);
      expect(host.sent).toEqual([{ type: "request-update", ...input }]);
      host.emit({ type: "update-accepted", updateId: input.operationId });
      expect(yield* Fiber.join(request)).toBe(input.operationId);
    }),
);

it.effect(
  "exposes handoff only with explicit launcher support and correlates actual-ready and handoff replies",
  () =>
    Effect.gen(function* () {
      const context = {
        protocol: 4,
        childVersion: "1.0.0",
        launcherVersion: "0.9.0",
        startupGateProtocol: 1,
        launcherHandoffProtocol: 1,
      };
      const older = yield* makeClient(
        new FakeLauncherProcess({ protocol: 4, childVersion: "1.0.0", startupGateProtocol: 1 }),
        "1.0.0",
      );
      expect(older.markRuntimeReady).toBeUndefined();
      expect(older.requestLauncherHandoff).toBeUndefined();
      const host = new FakeLauncherProcess(context);
      const client = yield* makeClient(host, "1.0.0");
      const ready = yield* client.markRuntimeReady!.pipe(Effect.forkChild);
      yield* expectSent(host, 1);
      const sent = host.sent[0];
      expect(sent?.type).toBe("runtime-ready");
      if (sent?.type !== "runtime-ready") return yield* Effect.die("Missing ready message");
      host.emit({ type: "runtime-ready-accepted", queryId: sent.queryId + 1 });
      expect(ready.pollUnsafe()).toBeUndefined();
      host.emit({ type: "runtime-ready-accepted", queryId: sent.queryId });
      yield* Fiber.join(ready);
      const sentHandoff = Promise.withResolvers<ServiceLauncherChildMessage>();
      const send = host.send;
      host.send = (message, callback) => {
        const result = send(message, callback);
        if (message.type === "request-launcher-handoff") sentHandoff.resolve(message);
        return result;
      };
      const handoff = yield* client.requestLauncherHandoff!.pipe(Effect.forkChild);
      const request = yield* Effect.promise(() => sentHandoff.promise);
      expect(request?.type).toBe("request-launcher-handoff");
      if (request?.type !== "request-launcher-handoff")
        return yield* Effect.die("Missing handoff request");
      host.emit({
        type: "launcher-handoff-outcome",
        queryId: request.queryId,
        outcome: "deferred",
      });
      expect(yield* Fiber.join(handoff)).toBe("deferred");
      expect(host.listenerCount()).toBe(0);
    }),
);

it("strictly decodes additive handoff capabilities and bounded IPC while retaining protocol 4", () => {
  const context = {
    protocol: 4,
    childVersion: "1.0.0",
    startupGateProtocol: 1,
    launcherHandoffProtocol: 1,
  };
  expect(decodeServiceLauncherContext(JSON.stringify(context))?.launcherHandoffProtocol).toBe(1);
  for (const outcome of ["accepted", "deferred", "unavailable"]) {
    const message = { type: "launcher-handoff-outcome", queryId: 1, outcome };
    expect(decodeServiceLauncherParentMessage(message)).toEqual(message);
  }
  expect(
    decodeServiceLauncherParentMessage({
      type: "launcher-handoff-outcome",
      queryId: 1,
      outcome: "unknown",
    }),
  ).toBeUndefined();
});
