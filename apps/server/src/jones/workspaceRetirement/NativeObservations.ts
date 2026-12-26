import type * as SqlError from "effect/sql/SqlError";
import * as NodeOS from "node:os";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import * as DateTime from "effect/DateTime";
import {
  consumerDecision,
  processProbe,
  nativeProcessIO,
  type Probe,
  type ProcessProbeIO,
} from "./ConsumerProbe.ts";
import { captureLinuxProcess, verifyLinuxInfrastructure } from "./LinuxInfrastructureEvidence.ts";
import { nativePlatform } from "./Filesystem.ts";
import { nativeServices, sharedNativeServices, nativeWorkloads } from "./NativeConsumers.ts";

export function nativeProcesses(
  target: string,
  platform = nativePlatform,
  io: ProcessProbeIO = nativeProcessIO,
  admin?: string,
) {
  return processProbe(
    target,
    platform,
    {
      capture: captureLinuxProcess,
      verifyInfrastructure: verifyLinuxInfrastructure,
      ...io,
    },
    admin,
  );
}

export class NativeObservations extends Context.Reference<{
  readonly freshServices?: (target: string, admin: string) => Promise<Probe>;
  readonly services: (target: string) => Promise<Probe>;
  readonly processes: (target: string, admin?: string) => Promise<Probe>;
  readonly workloads: (
    sql: SqlClient.SqlClient,
    target: string,
    admin?: string,
  ) => Effect.Effect<Probe, SqlError.SqlError>;
  readonly temporaryRoots: readonly string[];
}>("jones/workspaceRetirement/NativeObservations", {
  defaultValue: () => ({
    freshServices: (target, admin) => nativeServices(target, nativePlatform, undefined, admin),
    services: sharedNativeServices,
    processes: (target, admin) => nativeProcesses(target, nativePlatform, undefined, admin),
    workloads: nativeWorkloads,
    temporaryRoots: [NodeOS.tmpdir(), "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"],
  }),
}) {}

/**
 * Whether this host can currently show all of its services and processes. Any gap there keeps every
 * qualification uncertain, whatever the checkout holds, so callers can ask before the Git work.
 * A complete answer grants nothing: qualification takes its own fresh evidence.
 */
export async function hostEvidenceComplete(
  observations: {
    readonly services: (target: string) => Promise<Probe>;
    readonly processes: (target: string) => Promise<Probe>;
  },
  target: string,
): Promise<boolean> {
  const services = await observations.services(target);
  if (services.status !== "complete") return false;
  const process = await observations.processes(target);
  const elsewhere: Probe = {
    observedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
    status: "complete",
    paths: [],
    limits: [],
  };
  return (
    consumerDecision(target, {
      native: elsewhere,
      registry: elsewhere,
      workloads: elsewhere,
      obligations: elsewhere,
      services,
      process,
    }).unknown.length === 0
  );
}
