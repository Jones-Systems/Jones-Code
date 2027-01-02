/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CALM_HOST_PRESSURE, type HostPressure } from "@t3tools/contracts/resourceTelemetry";
import { ServerProviderUpdateError, type ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ProviderMaintenanceRunner } from "../../provider/providerMaintenanceRunner.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as Fence from "../updates/UpdateAdmissionFence.ts";
import * as ProviderAutoUpdater from "./providerAutoUpdater.ts";

const checkedAt = "2026-12-08T01:00:00.000Z";
const driver = ProviderDriverKind.make("codex");
const provider = (id: string, latestVersion: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [],
  skills: [],
  slashCommands: [],
  versionAdvisory: {
    status: "behind_latest",
    currentVersion: "1.0.0",
    latestVersion,
    updateCommand: null,
    canUpdate: true,
    checkedAt,
    message: null,
  },
});

const drain = Effect.forEach(Array.from({ length: 30 }), () => Effect.yieldNow, { discard: true });

const fixture = Effect.fn("ProviderAutoUpdater.testFixture")(function* (input: {
  settings?: Partial<ServerSettings>;
  policyOff?: boolean;
  providers?: readonly ServerProvider[];
  separateInstallations?: boolean;
  pressure?: Effect.Effect<HostPressure>;
  interruptSettingsChanges?: Queue.Queue<void>;
  interruptRegistryChanges?: Queue.Queue<void>;
  run: ProviderMaintenanceRunner["Service"]["updateProvider"];
}) {
  let settings = { ...DEFAULT_SERVER_SETTINGS, ...input.settings };
  let providers = input.providers ?? [provider("personal", "2.0.0"), provider("work", "2.0.0")];
  const activation = yield* Deferred.make<void>();
  const registryChanges = yield* PubSub.unbounded<readonly ServerProvider[]>();
  const settingsChanges = yield* PubSub.unbounded<ServerSettings>();
  let activeSettingsSubscriptions = 0;
  const settingsLayer = Layer.mock(ServerSettingsService)({
    getSettings: Effect.sync(() => settings),
    streamChanges: Stream.fromPubSub(settingsChanges),
    subscribeChanges: Effect.acquireRelease(
      PubSub.subscribe(settingsChanges).pipe(
        Effect.tap(() => Effect.sync(() => (activeSettingsSubscriptions += 1))),
        Effect.map((sub) =>
          input.interruptSettingsChanges === undefined
            ? Stream.fromSubscription(sub)
            : Stream.merge(
                Stream.fromSubscription(sub),
                Stream.fromEffect(
                  Queue.take(input.interruptSettingsChanges).pipe(Effect.andThen(Effect.interrupt)),
                ),
              ),
        ),
      ),
      () => Effect.sync(() => (activeSettingsSubscriptions -= 1)),
    ),
  });
  const power = yield* HostPowerMonitor.make();
  const fence = yield* Fence.make;
  const policy = yield* ManagedPolicy.fromDocument(
    "synthetic",
    input.policyOff
      ? { schemaVersion: 1, organization: "Example", limits: { updates: { mode: "off" } } }
      : undefined,
  );
  const calls: string[] = [];
  yield* Layer.build(
    ProviderAutoUpdater.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerActivation, Deferred.await(activation)),
          Layer.succeed(ManagedPolicy.ManagedPolicy, policy),
          Layer.succeed(Fence.UpdateAdmissionFence, fence),
          settingsLayer,
          BackgroundPolicy.layer.pipe(
            Layer.provide(settingsLayer),
            Layer.provide(Layer.succeed(HostPowerMonitor.HostPowerMonitor, power)),
          ),
          Layer.mock(HostResources.HostResources)({
            readPressure: input.pressure ?? Effect.succeed(CALM_HOST_PRESSURE),
          }),
          Layer.mock(TerminalManager.TerminalManager)({ listMetadata: Effect.succeed([]) }),
          Layer.mock(ProviderRegistry)({
            getProviders: Effect.sync(() => providers),
            streamChanges:
              input.interruptRegistryChanges === undefined
                ? Stream.fromPubSub(registryChanges)
                : Stream.merge(
                    Stream.fromPubSub(registryChanges),
                    Stream.fromEffect(
                      Queue.take(input.interruptRegistryChanges).pipe(
                        Effect.andThen(Effect.interrupt),
                      ),
                    ),
                  ),
            getProviderMaintenanceCapabilitiesForInstance: (id) =>
              Effect.succeed({
                provider: driver,
                packageName: null,
                update: null,
                managedUpdate: {
                  lockKey: input.separateInstallations ? id : "shared-installation",
                  run: () => Effect.void,
                },
              }),
          }),
          Layer.succeed(ProviderMaintenanceRunner, {
            updateProvider: (target) =>
              Effect.sync(() =>
                calls.push(typeof target === "string" ? target : target.instanceId!),
              ).pipe(Effect.andThen(input.run(target))),
          }),
        ),
      ),
    ),
  );
  return {
    calls,
    power,
    fence,
    activeSettingsSubscriptions: () => activeSettingsSubscriptions,
    activate: Deferred.succeed(activation, undefined).pipe(Effect.andThen(drain)),
    setProviders: (next: readonly ServerProvider[]) =>
      Effect.sync(() => {
        providers = next;
      }).pipe(Effect.andThen(PubSub.publish(registryChanges, next)), Effect.andThen(drain)),
    setSettings: (next: Partial<ServerSettings>) =>
      Effect.sync(() => {
        settings = { ...settings, ...next };
        return settings;
      }).pipe(
        Effect.flatMap((value) => PubSub.publish(settingsChanges, value)),
        Effect.andThen(drain),
      ),
  };
});

it.layer(Sqlite.layerMemory)("background provider updates", (it) => {
  it.effect("serializes separate installations and rechecks settings after each one", () =>
    Effect.gen(function* () {
      const complete = yield* Deferred.make<void>();
      const f = yield* fixture({
        separateInstallations: true,
        run: () => Deferred.await(complete).pipe(Effect.as({ providers: [] })),
      });
      yield* f.activate;
      yield* f.setProviders([provider("personal", "2.0.0"), provider("work", "3.0.0")]);
      assert.deepEqual(f.calls, ["personal"]);
      yield* f.setSettings({ autoUpdateProviders: false });
      yield* Deferred.succeed(complete, undefined);
      yield* drain;
      assert.deepEqual(f.calls, ["personal"]);
      yield* f.setSettings({ autoUpdateProviders: true });
      assert.deepEqual(f.calls, ["personal", "work"]);
    }),
  );

  it.effect("coalesces wakeups on battery and under pressure, then retries without a client", () =>
    Effect.gen(function* () {
      let samples = 0;
      const f = yield* fixture({
        settings: {
          backgroundActivity: { schemaVersion: 1, profile: "battery-saver", overrides: {} },
        },
        pressure: Effect.sync(() => {
          samples++;
          return samples === 1
            ? { ...CALM_HOST_PRESSURE, cpu: "elevated" as const }
            : CALM_HOST_PRESSURE;
        }),
        run: () => Effect.succeed({ providers: [] }),
      });
      const onBattery = { ...(yield* f.power.snapshot), onBattery: "true" as const, stale: false };
      yield* f.power.report(onBattery);
      yield* f.activate;
      assert.deepEqual(f.calls, []);
      assert.equal(samples, 0);
      yield* f.power.report({ ...onBattery, stale: true });
      yield* TestClock.adjust("5 minutes");
      yield* f.setProviders([provider("work", "3.0.0")]);
      yield* f.setProviders([provider("work", "4.0.0")]);
      assert.equal(samples, 1);
      assert.deepEqual(f.calls, []);
      yield* TestClock.adjust("5 minutes");
      yield* drain;
      assert.deepEqual(f.calls, ["work"]);
      yield* TestClock.adjust("10 minutes");
      assert.equal(samples, 2);
    }),
  );

  it.effect("leaves a release eligible while a run or manual update is active", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run:active', 'thread:test', 1, 'codex', 'running', ${checkedAt}, '{}')
      `;
      const f = yield* fixture({ run: () => Effect.succeed({ providers: [] }) });
      yield* f.activate;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run:active'`;
      assert.deepEqual(f.calls, []);
      yield* Effect.scoped(
        f.fence.providerUpdateUse.pipe(Effect.andThen(TestClock.adjust("5 minutes"))),
      );
      assert.deepEqual(f.calls, []);
      yield* TestClock.adjust("5 minutes");
      yield* drain;
      assert.deepEqual(f.calls, ["personal"]);
    }),
  );

  it.effect("does not launch a withdrawn advisory after a slow host sample", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const sample = yield* Deferred.make<HostPressure>();
      const f = yield* fixture({
        pressure: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(sample))),
        run: () => Effect.succeed({ providers: [] }),
      });
      yield* f.activate;
      assert.deepEqual(f.calls, []);
      yield* Deferred.await(started);
      yield* f.setProviders([]);
      yield* Deferred.succeed(sample, CALM_HOST_PRESSURE);
      yield* drain;
      assert.deepEqual(f.calls, []);
      yield* f.setProviders([provider("personal", "2.0.0")]);
      assert.deepEqual(f.calls, ["personal"]);
    }),
  );

  it.effect("backs off after an admission race without consuming the release", () =>
    Effect.gen(function* () {
      let refused = false;
      const f = yield* fixture({
        run: () => {
          if (refused) return Effect.succeed({ providers: [] });
          refused = true;
          return Effect.fail(
            new ServerProviderUpdateError({
              provider: driver,
              reason: "synthetic",
              cause: new Fence.UpdateAdmissionRefused({ phase: "installing" }),
            }),
          );
        },
      });
      yield* f.activate;
      yield* f.setProviders([provider("work", "2.0.0")]);
      assert.deepEqual(f.calls, ["personal"]);
      yield* TestClock.adjust("5 minutes");
      yield* drain;
      assert.deepEqual(f.calls, ["personal", "work"]);
    }),
  );

  it.effect.each(["failed", "unchanged", "throw"] as const)(
    "deduplicates sibling work and waits for a newer release after %s",
    (result) =>
      Effect.gen(function* () {
        const complete = yield* Deferred.make<void>();
        const early = provider("personal", "2.0.0");
        const f = yield* fixture({
          run: () =>
            Deferred.await(complete).pipe(
              Effect.andThen(
                result === "throw"
                  ? Effect.fail(
                      new ServerProviderUpdateError({ provider: driver, reason: "synthetic" }),
                    )
                  : Effect.succeed({
                      providers: [
                        {
                          ...early,
                          updateState: {
                            status: result,
                            startedAt: checkedAt,
                            finishedAt: checkedAt,
                            message: null,
                            output: null,
                          },
                        },
                      ],
                    }),
              ),
            ),
        });
        assert.deepEqual(f.calls, []);
        yield* f.activate;
        assert.deepEqual(f.calls, ["personal"]);
        yield* f.setProviders([early, provider("work", "2.0.0")]);
        assert.deepEqual(f.calls, ["personal"]);
        yield* Deferred.succeed(complete, undefined);
        yield* drain;
        yield* f.setProviders([provider("work", "2.0.0")]);
        yield* f.setProviders([provider("work", "1.9.0")]);
        assert.deepEqual(f.calls, ["personal"]);
        yield* f.setProviders([provider("work", "3.0.0")]);
        assert.deepEqual(f.calls, ["personal", "work"]);
      }),
  );

  it.effect("rechecks opt-ins and waits for a raised fence to reopen", () =>
    Effect.gen(function* () {
      const f = yield* fixture({
        settings: { autoUpdateProviders: false, enableProviderUpdateChecks: false },
        run: () => Effect.succeed({ providers: [] }),
      });
      yield* f.activate;
      yield* f.setSettings({ autoUpdateProviders: true });
      assert.deepEqual(f.calls, []);
      const ticket = yield* f.fence.raise("automatic");
      yield* f.setSettings({ enableProviderUpdateChecks: true });
      assert.deepEqual(f.calls, []);
      yield* ticket.release;
      yield* drain;
      assert.deepEqual(f.calls, ["personal"]);
    }),
  );

  it.effect("honors managed policy regardless of local settings", () =>
    Effect.gen(function* () {
      const f = yield* fixture({ policyOff: true, run: () => Effect.succeed({ providers: [] }) });
      yield* f.activate;
      yield* f.setProviders([provider("work", "3.0.0")]);
      assert.deepEqual(f.calls, []);
    }),
  );

  it.effect("skips ineligible instances and picks the newest advisory for one installation", () =>
    Effect.gen(function* () {
      const base = provider("first", "2.0.0");
      const advisory = base.versionAdvisory!;
      const f = yield* fixture({
        providers: [
          { ...provider("disabled", "5.0.0"), enabled: false },
          { ...provider("manual", "5.0.0"), versionAdvisory: { ...advisory, canUpdate: false } },
          {
            ...provider("broken", "5.0.0"),
            compatibilityAdvisory: {
              status: "supported",
              latestVersionStatus: "broken",
              message: null,
              recommendedVersion: null,
              recommendedRange: null,
            },
          },
          {
            ...provider("running", "5.0.0"),
            updateState: {
              status: "running",
              startedAt: checkedAt,
              finishedAt: null,
              message: null,
              output: null,
            },
          },
          base,
          provider("newest", "3.0.0"),
        ],
        run: () => Effect.succeed({ providers: [] }),
      });
      yield* f.activate;
      assert.deepEqual(f.calls, ["newest"]);
    }),
  );
});

it.layer(Sqlite.layerMemory)("background provider updates and inherited interrupts", (it) => {
  it.effect("tries again after an update inherits an interrupt, and stops on shutdown", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const f = yield* fixture({ run: () => Effect.interrupt }).pipe(Scope.provide(scope));
      yield* f.activate;
      assert.lengthOf(f.calls, 1);
      yield* TestClock.adjust("5 minutes");
      yield* drain;
      assert.lengthOf(f.calls, 2);
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("20 minutes");
      yield* drain;
      assert.lengthOf(f.calls, 2);
    }),
  );

  it.effect("recovers after settingsChanges inherits an interrupt, and stops on shutdown", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const interruptSettingsChanges = yield* Queue.unbounded<void>();
      const f = yield* fixture({
        settings: { autoUpdateProviders: false },
        providers: [provider("personal", "2.0.0")],
        interruptSettingsChanges,
        run: () => Effect.succeed({ providers: [] }),
      }).pipe(Scope.provide(scope));
      yield* f.activate;
      assert.deepEqual(f.calls, []);
      assert.strictEqual(f.activeSettingsSubscriptions(), 1);

      yield* Queue.offer(interruptSettingsChanges, undefined);
      yield* drain;
      // Initial subscription is released when attempt 1 exits, before attempt 2 subscribes.
      assert.strictEqual(f.activeSettingsSubscriptions(), 0);
      // Enable during restart backoff so restart catch-up wake reconciles the missed change.
      yield* f.setSettings({ autoUpdateProviders: true });
      yield* TestClock.adjust("1 second");
      yield* drain;
      assert.strictEqual(f.activeSettingsSubscriptions(), 1);
      assert.deepEqual(f.calls, ["personal"]);

      yield* Scope.close(scope, Exit.void);
      assert.strictEqual(f.activeSettingsSubscriptions(), 0);
      yield* f.setProviders([provider("work", "3.0.0")]);
      yield* f.setSettings({ autoUpdateProviders: false });
      yield* f.setSettings({ autoUpdateProviders: true });
      yield* TestClock.adjust("10 minutes");
      yield* drain;
      assert.deepEqual(f.calls, ["personal"]);
    }),
  );

  it.effect(
    "recovers after registry.streamChanges inherits an interrupt, and stops on shutdown",
    () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const interruptRegistryChanges = yield* Queue.unbounded<void>();
        const f = yield* fixture({
          providers: [],
          interruptRegistryChanges,
          run: () => Effect.succeed({ providers: [] }),
        }).pipe(Scope.provide(scope));
        yield* f.activate;
        assert.deepEqual(f.calls, []);

        yield* Queue.offer(interruptRegistryChanges, undefined);
        yield* drain;
        yield* TestClock.adjust("1 second");
        yield* drain;
        yield* f.setProviders([provider("work", "2.0.0")]);
        assert.deepEqual(f.calls, ["work"]);

        yield* Scope.close(scope, Exit.void);
        yield* f.setProviders([provider("work", "3.0.0")]);
        yield* TestClock.adjust("10 minutes");
        yield* drain;
        assert.deepEqual(f.calls, ["work"]);
      }),
  );
});
