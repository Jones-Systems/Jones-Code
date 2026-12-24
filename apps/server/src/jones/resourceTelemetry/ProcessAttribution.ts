import type { PhysicalProcessIdentity } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type { ResourceTelemetryProcessOwner } from "@t3tools/contracts/resourceTelemetry";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

export interface ProcessAttributionRecord {
  readonly pid: number;
  readonly category: "provider-root";
  readonly owner: ResourceTelemetryProcessOwner;
  readonly registeredAtMs: number;
}

export class ProcessAttribution extends Context.Service<
  ProcessAttribution,
  {
    readonly registerProviderRoot: (input: {
      readonly pid: number;
      readonly threadId: string;
      readonly provider: string;
    }) => Effect.Effect<void, never, Scope.Scope>;
    readonly bindLauncher: (
      client: object,
      identity: PhysicalProcessIdentity | null,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly launcherFor: (client: object) => Effect.Effect<PhysicalProcessIdentity | null>;
    readonly snapshot: Effect.Effect<ReadonlyMap<number, ProcessAttributionRecord>>;
  }
>()("t3/jones/resourceTelemetry/ProcessAttribution") {}

export const make = Effect.fn("resourceTelemetry.processAttribution.make")(() =>
  Effect.sync(() => {
    const registrations = new Map<number, ProcessAttributionRecord>();
    const launchers = new WeakMap<object, { identity: PhysicalProcessIdentity | null }>();

    return ProcessAttribution.of({
      registerProviderRoot: Effect.fn("ProcessAttribution.registerProviderRoot")(function* (input) {
        const { pid, threadId, provider } = input;
        const registration: ProcessAttributionRecord = {
          pid,
          category: "provider-root",
          owner: { kind: "provider", threadId, provider },
          registeredAtMs: DateTime.toEpochMillis(yield* DateTime.now),
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => registrations.set(pid, registration)),
          () =>
            Effect.sync(() => {
              if (registrations.get(pid) === registration) registrations.delete(pid);
            }),
        );
      }),
      bindLauncher: Effect.fn("ProcessAttribution.bindLauncher")(function* (client, identity) {
        const binding = { identity };
        yield* Effect.acquireRelease(
          Effect.sync(() => launchers.set(client, binding)),
          () =>
            Effect.sync(() => {
              if (launchers.get(client) === binding) launchers.delete(client);
            }),
        );
      }),
      launcherFor: Effect.fn("ProcessAttribution.launcherFor")((client) =>
        Effect.sync(() => launchers.get(client)?.identity ?? null),
      ),
      snapshot: Effect.sync(() => {
        const snapshot = new Map<number, ProcessAttributionRecord>();
        for (const [pid, record] of registrations) snapshot.set(pid, { ...record });
        return snapshot;
      }),
    });
  }),
);

export const layer = Layer.effect(ProcessAttribution, make());
