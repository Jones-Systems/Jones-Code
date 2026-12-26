/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FleetDesktopState, FleetHostStatus } from "@t3tools/contracts/jones/fleet-updates";
import type {
  ConnectionCatalogEntry,
  NetworkStatus,
  PreparedConnection,
} from "@t3tools/client-runtime/connection";
import type { FleetHostRequest } from "@t3tools/client-runtime/jones/fleet-updates";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { fleetDisablements, fleetHost, reconcileFleetDisablement } from "./runtime";

const harness = vi.hoisted(() => ({
  calls: [] as string[],
  connected: false,
  received: [] as Array<PreparedConnection | null | undefined>,
  respond: vi.fn<(request: FleetHostRequest) => Promise<FleetHostStatus>>(),
}));
const host = EnvironmentId.make("fleet-before-send-test");
vi.mock("../../connection/runtime", async () => {
  const {
    AVAILABLE_CONNECTION_STATE,
    EnvironmentRegistry,
    EnvironmentSupervisor,
    PrimaryConnectionTarget,
  } = await import("@t3tools/client-runtime/connection");
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Option = await import("effect/Option");
  const SubscriptionRef = await import("effect/SubscriptionRef");
  const { Atom } = await import("effect/reactivity");
  const entry = {
    target: new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("fleet-before-send-test"),
      label: "Synthetic host",
      httpBaseUrl: "https://fleet.example.test",
      wsBaseUrl: "wss://fleet.example.test",
    }),
    profile: Option.none(),
    enabled: true,
  };
  const registry = Layer.unwrap(
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(new Map([[entry.target.environmentId, entry]]));
      const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
      const { target } = entry;
      const state = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const session = yield* SubscriptionRef.make(Option.none<RpcSession>());
      const connected = yield* SubscriptionRef.make(
        Option.some<PreparedConnection>({
          target,
          environmentId: target.environmentId,
          label: target.label,
          httpBaseUrl: target.httpBaseUrl,
          socketUrl: target.wsBaseUrl,
          httpAuthorization: null,
        }),
      );
      const disconnected = yield* SubscriptionRef.make(Option.none<PreparedConnection>());
      return Layer.mock(EnvironmentRegistry.EnvironmentRegistry)({
        entries,
        networkStatus,
        run: (environmentId, effect) =>
          environmentId === target.environmentId
            ? Effect.provide(
                effect,
                Layer.mock(EnvironmentSupervisor.EnvironmentSupervisor)({
                  target,
                  state,
                  session,
                  prepared: harness.connected ? connected : disconnected,
                }),
              )
            : Effect.fail(new EnvironmentRegistry.EnvironmentNotRegisteredError({ environmentId })),
      });
    }),
  );
  return { connectionAtomRuntime: Atom.runtime(registry) };
});
vi.mock("@t3tools/client-runtime/jones/fleet-updates", async () => {
  const Effect = await import("effect/Effect");
  return {
    requestFleetHost: (
      _entry: unknown,
      command: FleetHostRequest,
      options?: { readonly prepared?: PreparedConnection | null },
    ) =>
      Effect.promise(async () => {
        harness.calls.push(command.action);
        harness.received.push(options?.prepared);
        if ("beforeSend" in command && command.beforeSend !== undefined) {
          if (!(await command.beforeSend())) throw new Error("Local authority changed.");
        }
        return harness.respond(command);
      }),
  };
});

const enrollment = {
  environmentId: host,
  enrollmentId: "11111111-1111-4111-8111-111111111111",
  enabled: false,
  continueRunningThreads: false,
};
const hostStatus = (current: FleetHostStatus["enrollment"]): FleetHostStatus => ({
  environmentId: host,
  enrollment: current,
  operationProtocol: 1,
  operation: null,
  update: null,
});

beforeEach(() => {
  harness.calls.length = 0;
  harness.connected = false;
  harness.received.length = 0;
  harness.respond.mockReset().mockResolvedValue(hostStatus(null));
  appAtomRegistry.set(fleetDisablements, new Map());
});
afterEach(() => vi.unstubAllGlobals());

it("reads the current supervisor connection for each fleet command across disconnects", async () => {
  harness.connected = true;
  await fleetHost(host, { action: "status" });
  await fleetHost(host, {
    action: "enroll",
    input: { expectedEnrollmentId: enrollment.enrollmentId, enrollment },
  });
  harness.connected = false;
  await fleetHost(host, { action: "status" });
  const live = expect.objectContaining({
    environmentId: host,
    httpBaseUrl: "https://fleet.example.test",
  });
  expect(harness.received).toEqual([live, live, null]);
});

function disablementFixture() {
  let desktop: FleetDesktopState = { schema: 1, enrollments: [enrollment], campaigns: [] };
  const readDesktop = vi.fn(async () => desktop);
  vi.stubGlobal("window", { desktopBridge: { fleetUpdates: readDesktop } });
  return {
    replaceLocal: () => {
      desktop = { ...desktop, enrollments: [] };
    },
  };
}

it("finishes a saved shutoff after reconnecting and reads back a lost reply without resending", async () => {
  disablementFixture();
  const enabled = { ...enrollment, enabled: true };
  let remote = enabled;
  harness.respond.mockRejectedValueOnce(new Error("offline"));
  await expect(reconcileFleetDisablement(enrollment)).rejects.toThrow();
  expect(appAtomRegistry.get(fleetDisablements).get(host)).toBeUndefined();

  harness.respond.mockImplementation(async (request) => {
    if (request.action === "enroll") {
      expect(request.input).toEqual({ expectedEnrollmentId: enrollment.enrollmentId, enrollment });
      remote = request.input.enrollment;
      throw new Error("reply lost");
    }
    return hostStatus(remote);
  });
  const background = reconcileFleetDisablement(enrollment);
  const refresh = reconcileFleetDisablement(enrollment);
  const overlapping = await Promise.allSettled([background, refresh]);
  expect(overlapping.map((attempt) => attempt.status)).toEqual(["rejected", "rejected"]);
  await expect(reconcileFleetDisablement(enrollment)).resolves.toEqual(hostStatus(enrollment));
  expect(harness.calls).toEqual(["status", "status", "enroll", "status"]);
  expect(appAtomRegistry.get(fleetDisablements).get(host)?.status.enrollment).toEqual(enrollment);
});

it("leaves a replacement remote enrollment in place", async () => {
  disablementFixture();
  const replacement = {
    ...enrollment,
    enabled: true,
    enrollmentId: "22222222-2222-4222-8222-222222222222",
  };
  harness.respond.mockResolvedValue(hostStatus(replacement));
  await expect(reconcileFleetDisablement(enrollment)).resolves.toEqual(hostStatus(replacement));
  expect(harness.calls).toEqual(["status"]);
});

it("checks the saved shutoff again before dispatch if the local enrollment changed", async () => {
  const f = disablementFixture();
  harness.respond.mockImplementation(async (request) => {
    expect(request.action).toBe("status");
    f.replaceLocal();
    return hostStatus({ ...enrollment, enabled: true });
  });
  await expect(reconcileFleetDisablement(enrollment)).rejects.toThrow();
  expect(harness.respond.mock.calls.map(([request]) => request.action)).toEqual(["status"]);
  expect(appAtomRegistry.get(fleetDisablements).get(host)).toBeUndefined();
});

it("reads fresh authority from a queued write while keeping host mutations serial", async () => {
  const input: Extract<FleetHostRequest, { action: "fenceDirective" }>["input"] = {
    directiveId: "22222222-2222-4222-8222-222222222222",
    enrollmentId: "11111111-1111-4111-8111-111111111111",
    expectedDirectiveId: null,
    environmentId: host,
    repository: "Jones-Systems/Jones-Code",
    targetSource: "a".repeat(40),
    targetTree: "b".repeat(40),
  };
  const fresh = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const first = fleetHost(host, {
    action: "fenceDirective",
    input,
    beforeSend: async () => {
      await fleetHost(host, { action: "status" });
      fresh.resolve();
      await finish.promise;
      return true;
    },
  });
  const second = fleetHost(host, { action: "planDirective", input });
  const writes = Promise.all([first, second]);
  await Promise.race([fresh.promise, writes]);
  try {
    expect(harness.calls).toEqual(["fenceDirective", "status"]);
  } finally {
    finish.resolve();
    await writes;
  }
  expect(harness.calls).toEqual(["fenceDirective", "status", "planDirective"]);
});
