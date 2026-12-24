import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  FleetDesktopRequest,
  FleetDesktopState,
  FleetEnrollment,
  FleetHostStatus,
} from "@t3tools/contracts/jones/fleet-updates";
import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import {
  requestFleetHost,
  type FleetHostRequest,
} from "@t3tools/client-runtime/jones/fleet-updates";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";

export const fleetDesktopState = Atom.make<FleetDesktopState | null>(null);
export const fleetStatusError = Atom.make<string | null>(null);
interface FleetDisablementObservation {
  readonly enrollmentId: string;
  readonly observedAt: string;
  readonly status: FleetHostStatus;
}
export const fleetDisablements = Atom.make<ReadonlyMap<EnvironmentId, FleetDisablementObservation>>(
  new Map(),
);
let desktopRequestVersion = 0;

export async function fleetDesktop(request: FleetDesktopRequest, cancelled = () => false) {
  const bridge = window.desktopBridge?.fleetUpdates;
  if (bridge === undefined) throw new Error("Fleet desktop bridge is unavailable.");
  const version = ++desktopRequestVersion;
  const state = await bridge(request);
  if (!cancelled() && version === desktopRequestVersion)
    appAtomRegistry.set(fleetDesktopState, state);
  return state;
}
interface FleetHostCommandInput {
  readonly environmentId: EnvironmentId;
  readonly request: FleetHostRequest;
}
const fleetHostCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "jones:fleet-host",
  concurrency: {
    mode: "serial",
    // A mutation can refresh host authority before sending. Reads must not wait for that mutation.
    key: ({ environmentId, request }: FleetHostCommandInput) =>
      JSON.stringify([environmentId, request.action === "status" ? "status" : "mutation"]),
  },
  execute: Effect.fn(function* (input: FleetHostCommandInput) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const prepared = yield* registry
      .run(
        input.environmentId,
        Effect.flatMap(EnvironmentSupervisor.EnvironmentSupervisor, (supervisor) =>
          SubscriptionRef.get(supervisor.prepared),
        ),
      )
      .pipe(
        Effect.map(Option.getOrNull),
        Effect.orElseSucceed(() => null),
      );
    const entry = (yield* SubscriptionRef.get(registry.entries)).get(input.environmentId);
    if (entry === undefined)
      return yield* new EnvironmentRegistry.EnvironmentNotRegisteredError({
        environmentId: input.environmentId,
      });
    return yield* requestFleetHost(entry, input.request, { prepared });
  }),
});

export async function fleetHost(environmentId: EnvironmentId, request: FleetHostRequest) {
  const result = await runAtomCommand(
    appAtomRegistry,
    fleetHostCommand,
    { environmentId, request },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag !== "Success") throw new Error("Fleet host request could not be completed.");
  return result.value;
}

const pendingDisablements = new Map<string, Promise<FleetHostStatus | undefined>>();

/** Finish a persisted Off request against its original host enrollment. */
export function reconcileFleetDisablement(
  enrollment: FleetEnrollment,
  cancelled = () => false,
): Promise<FleetHostStatus | undefined> {
  if (enrollment.enabled || cancelled()) return Promise.resolve(undefined);
  const key = JSON.stringify([enrollment.environmentId, enrollment.enrollmentId]);
  const pending = pendingDisablements.get(key);
  if (pending !== undefined) return pending;
  const attempt = reconcileFleetDisablementOnce(enrollment, cancelled).finally(() => {
    pendingDisablements.delete(key);
  });
  pendingDisablements.set(key, attempt);
  return attempt;
}

async function reconcileFleetDisablementOnce(
  enrollment: FleetEnrollment,
  cancelled: () => boolean,
): Promise<FleetHostStatus | undefined> {
  const { environmentId, enrollmentId } = enrollment;
  let status = await fleetHost(environmentId, { action: "status" });
  if (cancelled() || status.environmentId !== environmentId) return;
  if (status.enrollment?.enabled && status.enrollment.enrollmentId === enrollmentId) {
    status = await fleetHost(environmentId, {
      action: "enroll",
      input: {
        expectedEnrollmentId: enrollmentId,
        enrollment: { ...status.enrollment, enabled: false },
      },
      beforeSend: async () => {
        if (cancelled()) return false;
        const current = await fleetDesktop({ action: "read" }, cancelled);
        return (
          !cancelled() &&
          current.enrollments.some(
            (entry) =>
              entry.environmentId === environmentId &&
              entry.enrollmentId === enrollmentId &&
              !entry.enabled,
          )
        );
      },
    });
    if (cancelled() || status.environmentId !== environmentId) return;
  }
  const observations = new Map(appAtomRegistry.get(fleetDisablements));
  observations.set(environmentId, { enrollmentId, observedAt: new Date().toISOString(), status });
  appAtomRegistry.set(fleetDisablements, observations);
  return status;
}

export async function refreshFleetDesktopState() {
  const bridge = window.desktopBridge?.fleetUpdates;
  if (bridge === undefined) return null;
  const state = await fleetDesktop({ action: "read" });
  appAtomRegistry.set(fleetStatusError, null);
  return state;
}
