/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProviderUpdateError,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ProviderMaintenanceRunner } from "../../provider/providerMaintenanceRunner.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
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
  run: ProviderMaintenanceRunner["Service"]["updateProvider"];
}) {
  let settings = { ...DEFAULT_SERVER_SETTINGS, ...input.settings };
  let providers = input.providers ?? [provider("personal", "2.0.0"), provider("work", "2.0.0")];
  const activation = yield* Deferred.make<void>();
  const registryChanges = yield* PubSub.unbounded<readonly ServerProvider[]>();
  const settingsChanges = yield* PubSub.unbounded<ServerSettings>();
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
          Layer.mock(ServerSettingsService)({
            getSettings: Effect.sync(() => settings),
            subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
              Effect.map(Stream.fromSubscription),
            ),
          }),
          Layer.mock(ProviderRegistry)({
            getProviders: Effect.sync(() => providers),
            streamChanges: Stream.fromPubSub(registryChanges),
            getProviderMaintenanceCapabilitiesForInstance: () =>
              Effect.succeed({
                provider: driver,
                packageName: null,
                update: null,
                managedUpdate: { lockKey: "shared-installation", run: () => Effect.void },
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
    fence,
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

describe("background provider updates", () => {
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
