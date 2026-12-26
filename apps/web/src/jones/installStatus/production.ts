import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isJonesOperationNotSentError } from "@t3tools/client-runtime/jones/updates";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironmentScopeAccess } from "../../state/session";
import type { EnvironmentPresentation } from "../../state/environments";
import { jonesUpdates } from "../updates/jonesUpdates";
import { fleetHost } from "../fleetUpdates/runtime";
import { requestConfirmDialog } from "../../confirmDialog";
import type { InstallStatusDevice } from "./panelUi";
import type { InstallPlanServices } from "./services";
import { chooseRecoveryPolicy } from "./recoveryReview";
import { installDeviceName } from "./deviceNames";

export type InstallObservationOptions = NonNullable<
  Parameters<InstallPlanServices["observe"]>[1]
> & {
  readonly signal?: AbortSignal;
};

export const runJonesOperation: InstallPlanServices["operation"] = async (environmentId, input) => {
  const result = await runAtomCommand(
    appAtomRegistry,
    jonesUpdates.operation,
    { environmentId, input },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") return result.value;
  const error = squashAtomCommandFailure(result);
  if (isJonesOperationNotSentError(error)) throw error;
  throw new Error("The operation has no acknowledged receipt.");
};

export function productionInstallPlanServices(
  bridge: InstallPlanServices["bridge"],
  environments: () => readonly Pick<
    EnvironmentPresentation,
    "environmentId" | "label" | "displayLabel" | "serverConfig"
  >[],
): InstallPlanServices {
  let sequence = 0;
  const observed = new Map<EnvironmentId, { sequence: number; device: InstallStatusDevice }>();
  const device = (environmentId: EnvironmentId): InstallStatusDevice => {
    const environment = environments().find((e) => e.environmentId === environmentId);
    const access = readEnvironmentScopeAccess(environmentId, AuthOrchestrationOperateScope);
    const observation = appAtomRegistry.get(jonesUpdates.observation(environmentId));
    const cached = observed.get(environmentId)?.device;

    // Display only: the environment ID stays the key for routing, IPC and recovery.
    const name = installDeviceName(
      environment?.label ?? "Device",
      environment?.serverConfig?.environment.platform.machine,
    );
    return {
      environmentId,
      label: name.known ? name.short : (environment?.displayLabel ?? name.short),
      fullLabel: name.full,
      observation,
      canOperate: access.status === "granted",
      sessionAccess: access.status,
      fleetStatusState:
        observation.freshness === "fresh"
          ? (cached?.fleetStatusState ?? (cached?.fleetStatus !== undefined ? "ready" : "pending"))
          : "pending",
      ...(cached?.lastObservedAt === undefined ? {} : { lastObservedAt: cached.lastObservedAt }),
      ...(observation.freshness !== "fresh" || cached?.fleetStatus === undefined
        ? {}
        : { fleetStatus: cached.fleetStatus }),
    };
  };
  return {
    bridge,
    now: Date.now,
    devices: () => environments().map((e) => device(e.environmentId)),
    readStatus: async (environmentId) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        jonesUpdates.readStatus,
        { environmentId, input: undefined },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag !== "Success") throw new Error("Current running build is unavailable.");
      return result.value;
    },
    observe: async (id, options?: InstallObservationOptions) => {
      options?.signal?.throwIfAborted();
      const started = ++sequence;
      const initial = device(id);
      const currentObservation = options?.observation ?? initial.observation;
      if (currentObservation.freshness !== "fresh") {
        observed.set(id, { sequence: started, device: initial });
        return initial;
      }
      // A failed fleet read stays unknown. It must never become assumed manual enrollment.
      const fleetStatus = await fleetHost(id, { action: "status" }).catch(() => undefined);
      options?.signal?.throwIfAborted();
      const latestDevice = device(id);
      // A newer completed read wins even if this reply was delayed in the host queue.
      if ((observed.get(id)?.sequence ?? 0) > started) return latestDevice;
      const { fleetStatus: _previous, ...latest } = latestDevice;
      const nextObservation =
        options?.observation !== undefined && latestDevice.observation.freshness !== "fresh"
          ? options.observation
          : latestDevice.observation;
      const fresh: InstallStatusDevice = {
        ...latest,
        observation: nextObservation,
        ...(nextObservation.freshness !== "fresh"
          ? { fleetStatusState: "pending" }
          : fleetStatus === undefined
            ? { fleetStatusState: "failed" }
            : { fleetStatus, fleetStatusState: "ready", lastObservedAt: new Date().toISOString() }),
      };
      observed.set(id, { sequence: started, device: fresh });
      return fresh;
    },
    legacy: async (environmentId, input) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        jonesUpdates.action,
        { environmentId, input },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag !== "Success")
        throw new Error("The update request has no acknowledged result.");
      return result.value;
    },
    operation: runJonesOperation,
    stop: async (environmentId, input) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        jonesUpdates.stop,
        { environmentId, input },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag === "Success") return result.value;
      const error = squashAtomCommandFailure(result);
      if (isJonesOperationNotSentError(error)) throw error;
      throw new Error("Stop is not confirmed. Read the exact operation.");
    },
    host: fleetHost,
    kick: jonesUpdates.kick,
    confirm: async (message) => (await requestConfirmDialog(message)) ?? false,
    chooseRecovery: chooseRecoveryPolicy,
  };
}
