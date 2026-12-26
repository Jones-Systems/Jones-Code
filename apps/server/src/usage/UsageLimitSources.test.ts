import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, RpcClientId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderResetCredits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  ServerConfigStreamEvent,
  applyUsageLimitSourceCheckStamps,
  usageLimitSourceCheckStamps,
  type ServerProvider,
} from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as HubResets from "../jones/provider/codex/hubResets.ts";
import * as ResetCreditCoordinator from "../provider/resetCreditCoordinator.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamEvent);

const layerEmptySecretResolver = Layer.succeed(
  SecretResolver.SecretResolver,
  SecretResolver.SecretResolver.of({
    label: (provider) => Effect.succeed(provider),
    read: (references) => Effect.succeed(references.map(() => undefined)),
    invalidate: () => Effect.void,
  }),
);

const layerBackgroundPolicy = BackgroundPolicy.layer.pipe(
  Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
);

const layerUsageTestEnv = (
  overrides: Parameters<typeof ServerSettings.layerTest>[0],
  httpClient: HttpClient.HttpClient,
  secretResolver: Layer.Layer<SecretResolver.SecretResolver> = layerEmptySecretResolver,
) =>
  Layer.mergeAll(
    layerBackgroundPolicy,
    secretResolver,
    Layer.succeed(HttpClient.HttpClient, httpClient),
    NodeCrypto.layer,
  ).pipe(Layer.provideMerge(ServerSettings.layerTest(overrides)));

it.effect("keeps malformed source URLs encodable for config subscribers", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshots = yield* sources.current;
    expect(snapshots.map((source) => source.label)).toEqual([
      "local-hub",
      "opaque-hub",
      "Named hub",
      "hub.test:8317",
      "Usage limit source",
    ]);
    // Only an http(s) hub URL names an endpoint an agent can be sent to.
    expect(snapshots.map((source) => source.origin)).toEqual([
      undefined,
      undefined,
      undefined,
      "https://hub.test:8317",
      undefined,
    ]);
    expect(snapshots[3]?.endpoint).toBe("https://hub.test:8317/team-a");
    expect(() =>
      encodeConfigEvent({
        version: 1,
        type: "usageLimitSourcesUpdated",
        payload: { sources: snapshots },
      }),
    ).not.toThrow();
    expect(snapshots.every((source) => source.error === "No management key configured.")).toBe(
      true,
    );
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("local-hub")]: {
              kind: "cliproxy",
              url: "localhost:8317",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make("opaque-hub")]: {
              kind: "cliproxy",
              url: "file:///tmp/hub",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make("named-hub")]: {
              kind: "cliproxy",
              url: "localhost:8317",
              label: "Named hub",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make("valid-hub")]: {
              kind: "cliproxy",
              url: "https://hub.test:8317/team-a/management.html",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make(" ")]: {
              kind: "cliproxy",
              url: "localhost:8317",
              managementKey: "",
              enabled: true,
            },
          },
        },
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
    ),
  ),
);

it.effect("publishes validated HTTP quotas as display-only accounts", () => {
  const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 };
  const accounts = [
    { id: "account", label: "External plan", providerInstanceId: "work-codex", windows: [window] },
  ];
  let usedPercent = 35;
  let oversized = false;
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      expect(url.href).toBe("https://quota.test/v1");
      expect(request.headers.authorization).toBe("Bearer test-token");
      return HttpClientResponse.fromWeb(
        request,
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    version: 1,
                    accounts: [{ ...accounts[0], windows: [{ ...window, usedPercent }] }],
                  }),
                ),
              );
              if (oversized) controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
              controller.close();
            },
          }),
        ),
      );
    }),
  );
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const [snapshot] = yield* sources.current;
    expect(snapshot).toMatchObject({ kind: "http", accounts: [], quotaAccounts: accounts });
    expect(snapshot?.origin).toBeUndefined();
    // The token may scope the dataset, so this source is never shared across environments.
    expect(snapshot?.endpoint).toBeUndefined();
    usedPercent = 101;
    yield* sources.refresh;
    const [failed] = yield* sources.current;
    expect(failed).toMatchObject({ accounts: [], error: "Could not read the HTTP quota source." });
    expect(failed?.quotaAccounts).toBeUndefined();
    usedPercent = 35;
    oversized = true;
    yield* sources.refresh;
    expect((yield* sources.current)[0]).toMatchObject({
      accounts: [],
      error: "Could not read the HTTP quota source.",
    });
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("quota")]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
          },
        },
        client,
      ),
    ),
  );
});

const countHttpQuotaReadsAfterProfileSwitch = (
  from: "performance" | "battery-saver",
  to: "performance" | "battery-saver",
) => {
  let requests = 0;
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests += 1;
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          version: 1,
          accounts: [
            {
              id: "account",
              label: "External plan",
              windows: [{ id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 }],
            },
          ],
        }),
      );
    }),
  );
  return Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    yield* backgroundPolicy.reportClientActivity(
      AuthSessionId.make("session-1"),
      RpcClientId.make(1),
      {
        clientId: "test-client",
        clientKind: "web",
        visible: true,
        focused: true,
        recentlyInteracted: true,
        scopes: [{ type: "provider-status" }],
        ttlMs: 120_000,
        observedAt: yield* DateTime.now,
      },
    );
    const updates = yield* Queue.unbounded<ServerSettingsValue>();
    const seen = yield* Queue.unbounded<void>();
    const select = (profile: "performance" | "battery-saver") =>
      settings.updateSettings({ backgroundActivity: { profile, schemaVersion: 1, overrides: {} } });
    yield* select(from);
    const sources = yield* UsageLimitSources.make.pipe(
      Effect.provideService(
        ServerSettings.ServerSettingsService,
        ServerSettings.ServerSettingsService.of({
          ...settings,
          subscribeChanges: Effect.succeed(
            Stream.fromQueue(updates).pipe(Stream.tap(() => Queue.offer(seen, undefined))),
          ),
        }),
      ),
    );
    yield* sources.streamChanges.pipe(
      Stream.filter((rows) => rows.length > 0),
      Stream.runHead,
    );
    yield* TestClock.adjust("10 seconds");
    yield* Queue.offer(updates, yield* select(to));
    yield* Queue.take(seen);
    yield* TestClock.adjust("65 seconds");
    return requests;
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("quota")]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
          },
        },
        client,
      ),
    ),
  );
};

it.effect.each([
  {
    name: "moves to the shorter interval when the profile speeds up",
    // Battery Saver (15 min) to Performance (1 min) at 10s: the next read lands by 75s.
    from: "battery-saver" as const,
    to: "performance" as const,
    expected: 2,
  },
  {
    name: "drops the old shorter timer when the profile slows down",
    // Performance to Battery Saver at 10s: the old one-minute timer must not read at 60s.
    from: "performance" as const,
    to: "battery-saver" as const,
    expected: 1,
  },
])("an HTTP quota refresh $name", ({ from, to, expected }) =>
  Effect.gen(function* () {
    expect(yield* countHttpQuotaReadsAfterProfileSwitch(from, to)).toBe(expected);
  }),
);

it.effect("reads a management key from its secret provider", () => {
  const authorizations: Array<string | undefined> = [];
  const keySource = (reference: string) => ({
    provider: SecretProviderId.make("homelab"),
    reference,
  });
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    const snapshots = yield* sources.streamChanges.pipe(
      Stream.filter((next) => next.length > 0),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(snapshots.map(({ id, error }) => ({ id, error }))).toEqual([
      { id: "resolved-hub", error: undefined },
      {
        id: "unresolved-hub",
        error: "Could not read the management key from its secret provider.",
      },
    ]);
    expect(authorizations).toEqual(["Bearer resolved-key"]);
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("resolved-hub")]: {
              kind: "cliproxy",
              url: "https://resolved.test",
              managementKey: keySource("cliproxy#key"),
              enabled: true,
            },
            [UsageLimitSourceId.make("unresolved-hub")]: {
              kind: "cliproxy",
              url: "https://unresolved.test",
              managementKey: keySource("missing#key"),
              enabled: true,
            },
          },
        },
        HttpClient.make((request) =>
          Effect.sync(() => {
            authorizations.push(request.headers.authorization);
            return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
          }),
        ),
        Layer.succeed(
          SecretResolver.SecretResolver,
          SecretResolver.SecretResolver.of({
            label: (provider) => Effect.succeed(provider),
            read: (references) =>
              Effect.succeed(
                references.map((reference) =>
                  reference.reference === "cliproxy#key" ? "resolved-key" : undefined,
                ),
              ),
            invalidate: () => Effect.void,
          }),
        ),
      ),
    ),
  );
});

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + hours * 3_600_000));
const spent = (id: string, hours: number): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent: 100,
  resetsAt: at(hours),
});
const hub = (
  accounts: ReadonlyArray<{
    driver?: string;
    models?: ReadonlyArray<string>;
    windows?: ReadonlyArray<ServerProviderUsageWindow>;
    unavailable?: true;
  }>,
): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "hub",
  checkedAt: at(0),
  accounts: accounts.map((account, index) => ({
    id: `account-${index}`,
    driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"),
    ...(account.models ? { models: account.models } : {}),
    usageLimits: {
      checkedAt: at(0),
      windows: account.windows ?? [],
      ...(account.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  })),
});

it.each([
  {
    name: "earliest refill when every account is spent, each at its latest spent window",
    accounts: [
      { windows: [spent("five_hour", 1), spent("seven_day", 3)] },
      { windows: [spent("five_hour", 2)] },
      { driver: "codex", windows: [] },
    ],
    model: "claude-haiku-5-5",
    expected: at(2),
  },
  {
    name: "unknown while an account still has room",
    accounts: [{ windows: [spent("five_hour", 1)] }, { windows: [] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown while an account could not be read",
    accounts: [{ windows: [spent("five_hour", 1)] }, { unavailable: true as const }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown when a spent window has no reset",
    accounts: [{ windows: [{ ...spent("five_hour", 1), resetsAt: undefined }] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window does not block another model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-fable-5-2",
    expected: at(5),
  },
  // regression: #30778 only the accounts the hub routes the model to can refill it
  {
    name: "an account of another driver the hub routes the model to counts",
    accounts: [
      { driver: "codex", models: ["gpt-5.6-sol"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.6-sol",
    expected: at(3),
  },
])("hub pool reset: $name", ({ accounts, model, expected }) => {
  expect(
    UsageLimitSources.hubPoolResetAt(
      [hub(accounts)],
      ProviderDriverKind.make("claudeAgent"),
      model,
      NOW,
    ),
  ).toBe(expected);
});

it.effect("the reset fallback refreshes its hub, and a stalled hub cannot hold the failure", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const roomLeft = { ...hub([{ windows: [spent("five_hour", 2)] }]), origin: "http://hub.test" };
    const cached = {
      ...roomLeft,
      accounts: roomLeft.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          windows: account.usageLimits.windows.map((window) => ({ ...window, usedPercent: 99 })),
        },
      })),
    };
    let current: ReadonlyArray<UsageLimitSourceSnapshot> = [cached];
    let refresh: Effect.Effect<void> = Effect.sync(() => {
      current = [roomLeft];
    });
    const lookup = UsageLimitSources.UsageLimitResetFallback.pipe(
      Effect.flatMap((fallback) =>
        fallback.resetAt(ProviderDriverKind.make("claudeAgent"), "http://hub.test", null),
      ),
      Effect.provide(
        UsageLimitSources.layerResetFallback.pipe(
          Layer.provide(
            Layer.succeed(
              UsageLimitSources.UsageLimitSources,
              UsageLimitSources.UsageLimitSources.of({
                current: Effect.sync(() => current),
                refresh: Effect.suspend(() => refresh),
                streamChanges: Stream.empty,
                consumeResetCredit: () => Effect.die("unused"),
              }),
            ),
          ),
        ),
      ),
    );
    // The last poll saw room; the account was spent after it.
    expect(yield* lookup).toBe(at(2));
    current = [cached];
    refresh = Effect.never;
    const stalled = yield* Effect.forkChild(lookup);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(stalled)).toBeNull();
  }),
);

it.effect(
  "keeps checkedAt fresh for pooled multi-environment limits on unchanged polls while ignoring unrelated settings edits",
  () => {
    let usedPercent = 35;
    let pollCount = 0;
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (new URL(request.url).pathname.endsWith("/auth-files")) {
          pollCount += 1;
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              files: [
                {
                  id: "first.json",
                  auth_index: "a",
                  provider: "codex",
                  email: "first@example.com",
                  id_token: { chatgpt_account_id: "account-a" },
                },
              ],
            }),
          );
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            status_code: 200,
            body: JSON.stringify({
              plan_type: "pro",
              rate_limit: {
                secondary_window: {
                  used_percent: usedPercent,
                  reset_at: 4070908800,
                  limit_window_seconds: 604800,
                },
              },
            }),
          }),
        );
      }),
    );
    const usageLimitSources = {
      [UsageLimitSourceId.make("hub")]: {
        kind: "cliproxy" as const,
        url: "http://hub.test:8317",
        managementKey: "management-secret",
        enabled: true,
      },
    };
    const otherEnvironmentProvider = (checkedAt: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", email: "first@example.com", label: "Pro" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 60 }],
      },
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const hubSettings = yield* settings.getSettings;
        const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
        const settingsPulled = yield* Queue.unbounded<void>();
        const sources = yield* UsageLimitSources.make.pipe(
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              subscribeChanges: Effect.succeed(
                Stream.fromQueue(settingsChanges).pipe(
                  Stream.tap(() => Queue.offer(settingsPulled, undefined)),
                ),
              ),
            }),
          ),
        );

        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );
        // Wait for the startup refresh to settle before exercising subsequent refreshes and settings edits.
        const initial = yield* Queue.take(emissions);
        expect(initial[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(35);
        const initialCheckedAt = initial[0]!.checkedAt;
        const peerCheckedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW + 60_000));
        const expectedRefreshedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW + 120_000));

        const hubEnv = EnvironmentId.make("env-hub");
        const peerEnv = EnvironmentId.make("env-peer");
        const pooledFor = (hubSources: ReadonlyArray<UsageLimitSourceSnapshot>) =>
          collectLimitAccounts(
            new Map([
              [
                hubEnv,
                {
                  entry: { target: { label: "Hub" } },
                  serverConfig: { providers: [], usageLimitSources: hubSources },
                },
              ],
              [
                peerEnv,
                {
                  entry: { target: { label: "Peer" } },
                  serverConfig: { providers: [otherEnvironmentProvider(peerCheckedAt)] },
                },
              ],
            ]),
          );

        // Before the hub re-polls, the peer's newer reading wins.
        expect(pooledFor(initial)[0]?.limits.windows[0]?.usedPercent).toBe(60);

        // A successful hub poll with unchanged quota advances checkedAt so the hub wins again.
        yield* TestClock.adjust("2 minutes");
        yield* sources.refresh;
        const refreshed = yield* Queue.take(emissions);
        const refreshedCheckedAt = refreshed[0]!.checkedAt;
        expect(refreshedCheckedAt).toBe(expectedRefreshedAt);
        expect(refreshedCheckedAt > initialCheckedAt).toBe(true);
        expect((yield* sources.current)[0]?.checkedAt).toBe(refreshedCheckedAt);

        // Applying only the compact check-stamp delta keeps the pooled hub reading freshest.
        const stamps = usageLimitSourceCheckStamps(initial, refreshed);
        const clientSources = applyUsageLimitSourceCheckStamps(initial, stamps);
        expect(pooledFor(clientSources)[0]?.limits.checkedAt).toBe(expectedRefreshedAt);
        expect(pooledFor(clientSources)[0]?.limits.windows[0]?.usedPercent).toBe(35);

        // Unrelated settings edits with structurally identical usageLimitSources do not trigger a poll.
        const pollsBeforeSettingsEdit = pollCount;
        const toggled = yield* settings.updateSettings({
          defaultAutoPull: !hubSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...toggled,
          usageLimitSources: structuredClone(toggled.usageLimitSources),
        });
        yield* Queue.take(settingsPulled);
        const restored = yield* settings.updateSettings({
          defaultAutoPull: hubSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...restored,
          usageLimitSources: structuredClone(restored.usageLimitSources),
        });
        yield* Queue.take(settingsPulled);
        yield* Effect.yieldNow;
        expect(pollCount).toBe(pollsBeforeSettingsEdit);

        // A real quota change publishes immediately as the very next stream item.
        usedPercent = 52;
        yield* TestClock.adjust("1 minute");
        yield* sources.refresh;
        const updated = yield* Queue.take(emissions);
        expect(updated[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(52);
      }).pipe(Effect.provide(layerUsageTestEnv({ usageLimitSources }, client)));
    });
  },
);

it.effect(
  "subscribes to settings changes before the initial getSettings read so edits in flight are not missed",
  () => {
    const addedSettings: ServerSettingsValue = {
      ...DEFAULT_SERVER_SETTINGS,
      usageLimitSources: {
        [UsageLimitSourceId.make("late-hub")]: {
          kind: "cliproxy",
          url: "http://late-hub.test:8317",
          managementKey: "management-secret",
          enabled: true,
        },
      },
    };
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (new URL(request.url).pathname.endsWith("/auth-files")) {
          return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
        }
        return HttpClientResponse.fromWeb(request, Response.json({ status_code: 200, body: "{}" }));
      }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const changesPubSub = yield* PubSub.unbounded<ServerSettingsValue>();
        const releaseInitialReads = yield* Deferred.make<void>();
        const allInitialReadsStarted = yield* Deferred.make<void>();
        let initialPhase = true;
        let waitingInitialReads = 0;
        let currentSettings: ServerSettingsValue = DEFAULT_SERVER_SETTINGS;

        const sources = yield* UsageLimitSources.make.pipe(
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              getSettings: Effect.suspend(() => {
                // Hold startup getSettings reads (watcher, interval, initial refresh) while an edit lands.
                if (initialPhase) {
                  waitingInitialReads += 1;
                  const notify =
                    waitingInitialReads === 3
                      ? Deferred.succeed(allInitialReadsStarted, undefined)
                      : Effect.void;
                  return notify.pipe(
                    Effect.andThen(Deferred.await(releaseInitialReads)),
                    Effect.as(DEFAULT_SERVER_SETTINGS),
                  );
                }
                return Effect.sync(() => currentSettings);
              }),
              subscribeChanges: PubSub.subscribe(changesPubSub).pipe(
                Effect.map((subscription) => Stream.fromSubscription(subscription)),
              ),
            }),
          ),
        );
        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );

        yield* Deferred.await(allInitialReadsStarted);
        // Publish the new source while the watcher's initial getSettings is still in flight.
        initialPhase = false;
        currentSettings = addedSettings;
        yield* PubSub.publish(changesPubSub, addedSettings);
        yield* Deferred.succeed(releaseInitialReads, undefined);

        const snapshots = yield* Queue.take(emissions);
        expect(snapshots.map((source) => source.id)).toEqual(["late-hub"]);
      }).pipe(Effect.provide(layerUsageTestEnv({}, client)));
    });
  },
);

it.effect(
  "re-polls secret-backed usage limit sources when secretProviders changes without polling on unrelated settings",
  () => {
    let secretReady = false;
    let pollCount = 0;
    const providerId = SecretProviderId.make("homelab");
    const usageLimitSources = {
      [UsageLimitSourceId.make("hub")]: {
        kind: "cliproxy" as const,
        url: "http://hub.test:8317",
        managementKey: { provider: providerId, reference: "hub-key" },
        enabled: true,
      },
    };
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (new URL(request.url).pathname.endsWith("/auth-files")) {
          pollCount += 1;
          return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
        }
        return HttpClientResponse.fromWeb(request, Response.json({ status_code: 200, body: "{}" }));
      }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
        const settingsPulled = yield* Queue.unbounded<void>();
        const sources = yield* UsageLimitSources.make.pipe(
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              subscribeChanges: Effect.succeed(
                Stream.fromQueue(settingsChanges).pipe(
                  Stream.tap(() => Queue.offer(settingsPulled, undefined)),
                ),
              ),
            }),
          ),
        );

        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );
        const initial = yield* Queue.take(emissions);
        expect(initial[0]?.error).toBe(
          "Could not read the management key from its secret provider.",
        );
        expect(pollCount).toBe(0);

        const currentSettings = yield* settings.getSettings;
        const unrelated = yield* settings.updateSettings({
          defaultAutoPull: !currentSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...unrelated,
          usageLimitSources: structuredClone(unrelated.usageLimitSources),
          secretProviders: structuredClone(unrelated.secretProviders),
        });
        yield* Queue.take(settingsPulled);
        yield* Effect.yieldNow;
        expect(pollCount).toBe(0);

        secretReady = true;
        const withProvider = yield* settings.updateSettings({
          secretProviders: {
            [providerId]: {
              kind: SecretProviderKind.make("vault"),
              label: "Homelab",
              config: { url: "https://vault.test" },
            },
          },
        });
        yield* Queue.offer(settingsChanges, withProvider);
        yield* Queue.take(settingsPulled);
        const recovered = yield* Queue.take(emissions);
        expect(recovered[0]?.error).toBeUndefined();
        expect(pollCount).toBe(1);
      }).pipe(
        Effect.provide(
          layerUsageTestEnv(
            { usageLimitSources },
            client,
            Layer.succeed(
              SecretResolver.SecretResolver,
              SecretResolver.SecretResolver.of({
                label: (provider) => Effect.succeed(provider),
                read: (references) =>
                  Effect.succeed(
                    references.map(() => (secretReady ? "resolved-secret" : undefined)),
                  ),
                invalidate: () => Effect.void,
              }),
            ),
          ),
        ),
      );
    });
  },
);

const HubCall = Schema.Struct({ url: Schema.String, data: Schema.optional(Schema.String) });
const decodeHubCall = Schema.decodeUnknownSync(Schema.fromJsonString(HubCall));
const decodeRedeem = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ redeem_request_id: Schema.String, credit_id: Schema.String }),
  ),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** A hub with one Codex account. OpenAI uses each of its resets once and counts a repeated ID once. */
const withResetHub = <E>(
  body: (hub: {
    readonly state: {
      answer:
        | "answers"
        | "loses the answer"
        | "is unreadable"
        | "never gets it"
        | "is rate-limited";
      readFails: boolean;
      credits: ReadonlyArray<string>;
      /** The login behind the hub's one auth file. */
      workspace: string | undefined;
      email: string | undefined;
      onConsume: Effect.Effect<void>;
    };
    readonly spentBy: Map<string, string>;
    readonly requestIds: ReadonlyArray<string>;
    readonly spent: () => ReadonlyArray<string>;
    readonly recordFile: string;
    readonly startServer: Effect.Effect<
      {
        readonly hubs: UsageLimitSources.UsageLimitSources["Service"];
        /** Pressed by someone who sees the current limits. */
        readonly use: (creditId: string) => Effect.Effect<string>;
        readonly press: (creditId: string, binding: string | undefined) => Effect.Effect<string>;
        readonly shown: Effect.Effect<ServerProviderResetCredits | undefined>;
      },
      never,
      Scope.Scope
    >;
  }) => Effect.Effect<void, E, FileSystem.FileSystem | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-resets-" });
    const spentBy = new Map<string, string>();
    const requestIds: string[] = [];
    const state: Parameters<typeof body>[0]["state"] = {
      answer: "answers",
      readFails: false,
      credits: ["credit-1", "credit-2"],
      workspace: "workspace-1",
      email: "one@example.com",
      onConsume: Effect.void,
    };
    const available = () => state.credits.filter((id) => ![...spentBy.values()].includes(id));
    const consume = (data: string | undefined) => {
      const { redeem_request_id: requestId, credit_id: creditId } = decodeRedeem(data);
      requestIds.push(requestId);
      if (state.answer === "is rate-limited") return { status_code: 429, body: "{}" };
      if (state.answer === "never gets it") return undefined;
      const isRepeated = spentBy.has(requestId);
      const isLeft = available().includes(creditId);
      if (!isRepeated && isLeft) spentBy.set(requestId, creditId);
      const code = isRepeated ? "already_redeemed" : isLeft ? "reset" : "no_credit";
      if (state.answer === "loses the answer") return undefined;
      return {
        status_code: 200,
        body: state.answer === "is unreadable" ? "" : encodeJson({ code }),
      };
    };
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        const respond = (content: unknown, status = 200) =>
          HttpClientResponse.fromWeb(request, Response.json(content, { status }));
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("/auth-files")) {
          const id_token = { chatgpt_account_id: state.workspace };
          const login = { id: "codex.json", auth_index: "a", provider: "codex", id_token };
          return respond({ files: [{ ...login, email: state.email }] });
        }
        if (!pathname.endsWith("/api-call") || request.body._tag !== "Uint8Array") {
          return respond({});
        }
        const { url, data } = decodeHubCall(new TextDecoder().decode(request.body.body));
        if (url.endsWith("/consume")) {
          yield* state.onConsume;
          const answer = consume(data);
          return answer ? respond(answer) : respond({}, 504);
        }
        if (state.readFails) return respond({ status_code: 500, body: "" });
        const limits = { rate_limit: { primary_window: { used_percent: 100 } } };
        const credits = available().map((id, index) => ({
          id,
          status: "available",
          reset_type: "codex_rate_limits",
          expires_at: `2099-0${index + 1}-01T00:00:00Z`,
        }));
        return respond({
          status_code: 200,
          body: encodeJson(url.endsWith("/rate-limit-reset-credits") ? { credits } : limits),
        });
      }),
    );
    const sourceId = UsageLimitSourceId.make("hub");
    const settings = {
      usageLimitSources: {
        [sourceId]: {
          kind: "cliproxy" as const,
          url: "http://hub.test:8317",
          managementKey: "management-secret",
          enabled: true,
        },
      },
    };
    const startServer = Effect.gen(function* () {
      const context = yield* Layer.build(
        Layer.fresh(
          HubResets.layer.pipe(
            Layer.provide(ResetCreditCoordinator.layerTest),
            Layer.provide(ServerConfig.layerTest(directory, directory)),
            Layer.provide(layerUsageTestEnv(settings, client)),
            Layer.provide(NodeServices.layer),
          ),
        ),
      ).pipe(Effect.orDie);
      const hubs = Context.get(context, UsageLimitSources.UsageLimitSources);
      yield* hubs.refresh;
      const shown = Effect.map(hubs.current, ([hub]) => hub?.accounts[0]?.usageLimits.resetCredits);
      const press = (creditId: string, binding: string | undefined) =>
        hubs
          .consumeResetCredit({
            sourceId,
            accountId: "codex.json",
            creditId,
            ...(binding ? { binding } : {}),
          })
          .pipe(
            Effect.match({
              onSuccess: ({ outcome }): string => outcome,
              onFailure: ({ detail }) => detail,
            }),
          );
      const use = (creditId: string) =>
        Effect.flatMap(shown, (credits) => press(creditId, credits?.binding));
      return { hubs, press, use, shown };
    });
    const { stateDir } = yield* ServerConfig.ServerConfig.pipe(
      Effect.provide(ServerConfig.layerTest(directory, directory)),
    );
    yield* fs.makeDirectory(stateDir, { recursive: true });
    const recordFile = path.join(stateDir, "codex-resets.json");
    const spent = () => [...spentBy.values()];
    yield* body({ state, requestIds, spentBy, spent, recordFile, startServer });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("asks a hub about the same reset until its result is known", () =>
  withResetHub(
    Effect.fnUntraced(function* ({ state, requestIds, spent, recordFile, startServer }) {
      const { hubs, use, shown } = yield* startServer;
      expect(yield* shown).toMatchObject({ availableCount: 2, nextCreditId: "credit-1" });
      state.answer = "loses the answer";
      expect(yield* use("credit-1")).toContain("may or may not have been used");
      const unconfirmed = {
        nextCreditId: "credit-1",
        unconfirmed: { email: "one@example.com", workspaceId: "workspace-1" },
        options: [{ creditId: "credit-1" }, { creditId: expect.stringMatching(/^after:/) }],
      };
      for (const readFails of [false, true]) {
        state.readFails = readFails;
        yield* hubs.refresh;
        expect(yield* shown).toMatchObject(unconfirmed);
      }
      // Codex itself, signed in to the same account on this computer, finds this record and its ID.
      const fs = yield* FileSystem.FileSystem;
      const record = yield* fs.readFileString(recordFile).pipe(Effect.orDie);
      expect(record).toContain(requestIds[0]);

      state.readFails = false;
      const restarted = yield* startServer;
      expect(yield* restarted.shown).toMatchObject(unconfirmed);
      // The hub itself offers the next one by now, and an open screen can still name it.
      expect(yield* restarted.use("credit-2")).toContain("may or may not have been used");
      state.answer = "answers";
      expect(yield* restarted.use("credit-2")).toBe("reset");
      expect(spent()).toEqual(["credit-1"]);
      expect(new Set(requestIds).size).toBe(1);
      const settled = yield* restarted.shown;
      expect(settled?.nextCreditId).toBe("credit-2");
      expect(settled?.unconfirmed).toBeUndefined();
    }),
  ),
);

/** Said when the limits that the person saw are not the ones the server has now. */
const CHANGED = "This changed since your limits were shown, so nothing was used now";

it.effect("asks a hub about a reset that Codex itself was asked for first, with the same ID", () =>
  withResetHub(
    Effect.fnUntraced(function* ({ requestIds, spentBy, spent, recordFile, startServer }) {
      const fs = yield* FileSystem.FileSystem;
      const saved = {
        kind: "codex",
        requestId: "sent-by-codex",
        grantId: "credit-1",
        label: "Full reset",
        holder: "codex",
        workspaceId: "workspace-1",
        email: "one@example.com",
        startedAt: 0,
      };
      yield* fs.writeFileString(recordFile, encodeJson([saved])).pipe(Effect.orDie);
      // It went through, but Codex never heard.
      spentBy.set("sent-by-codex", "credit-1");
      const { use, shown } = yield* startServer;
      expect((yield* shown)?.unconfirmed).toBeDefined();
      expect(yield* use("credit-1")).toBe("reset");
      expect(requestIds).toEqual(["sent-by-codex"]);
      expect(spent()).toEqual(["credit-1"]);
      expect((yield* shown)?.unconfirmed).toBeUndefined();
    }),
  ),
);

it.effect("uses none through a hub that doesn't say whose account it is", () =>
  withResetHub(
    Effect.fnUntraced(function* ({ state, requestIds, spent, startServer }) {
      state.answer = "loses the answer";
      const { hubs, use, shown } = yield* startServer;
      for (const [workspace, email] of [
        [undefined, "one@example.com"],
        ["workspace-1", undefined],
      ] as const) {
        Object.assign(state, { workspace, email });
        yield* hubs.refresh;
        expect(yield* use("credit-1")).toContain("doesn't say which account this is");
      }
      expect(requestIds).toEqual([]);

      // Once it does, one press uses one, and the next asks about that one.
      state.email = "one@example.com";
      yield* hubs.refresh;
      expect(yield* use("credit-1")).toContain("may or may not have been used");
      expect((yield* shown)?.unconfirmed).toBeDefined();
      state.answer = "answers";
      expect(yield* use("credit-2")).toBe("reset");
      expect(spent()).toEqual(["credit-1"]);
    }),
  ),
);

it.effect("uses none through a hub that signed in to another account since its last reading", () =>
  withResetHub(
    Effect.fnUntraced(function* ({ state, requestIds, spent, recordFile, startServer }) {
      const fs = yield* FileSystem.FileSystem;
      const { hubs, press, use, shown } = yield* startServer;
      const seen = (yield* shown)?.binding;
      state.workspace = "workspace-2";
      expect(yield* use("credit-1")).toContain("The hub is signed in to another account now");
      expect(yield* fs.readFileString(recordFile).pipe(Effect.orDie)).toBe("[]");
      expect((yield* shown)?.unconfirmed).toBeUndefined();

      // The refusal read the hub again, so an older answer is now refused even earlier.
      expect(yield* press("credit-1", seen)).toContain(CHANGED);
      expect(yield* press("credit-1", undefined)).toContain("so nothing was used now");
      expect(requestIds).toEqual([]);
      state.answer = "loses the answer";
      yield* use("credit-1");

      // A question that was opened before this one got lost.
      state.workspace = "workspace-1";
      yield* hubs.refresh;
      state.answer = "answers";
      expect(yield* use("credit-2")).toBe("reset");
      expect(yield* press("credit-2", seen)).toContain(CHANGED);
      expect(spent()).toEqual(["credit-1", "credit-2"]);
    }),
  ),
);

it.effect("holds a hub's resets back until the record of them can be read again", () =>
  withResetHub(
    Effect.fnUntraced(function* ({ state, requestIds, recordFile, startServer }) {
      state.answer = "loses the answer";
      yield* (yield* startServer).use("credit-1");
      const fs = yield* FileSystem.FileSystem;
      const record = yield* fs.readFileString(recordFile).pipe(Effect.orDie);
      yield* fs.writeFileString(recordFile, "{").pipe(Effect.orDie);
      const { use, shown } = yield* startServer;
      expect(yield* shown).toMatchObject({
        nextCreditId: "check-record",
        unconfirmed: { workspaceId: "workspace-1" },
        options: [{ label: "Resets are on hold" }],
      });
      for (const creditId of ["check-record", "credit-2"]) {
        expect(yield* use(creditId)).toContain("The record of your resets can't be read");
      }
      yield* fs.writeFileString(recordFile, record).pipe(Effect.orDie);
      expect((yield* shown)?.nextCreditId).toBe("credit-1");
      expect(requestIds).toHaveLength(1);
    }),
  ),
);

it.effect("uses another reset through a hub only when the person says so", () =>
  withResetHub(
    Effect.fnUntraced(function* ({ state, spent, startServer }) {
      const { hubs, use, shown } = yield* startServer;
      // The provider refused these, so nothing about them is uncertain.
      state.answer = "is rate-limited";
      expect(yield* use("credit-1")).toContain("rate-limiting reset-credit redemptions");
      expect((yield* shown)?.unconfirmed).toBeUndefined();

      state.answer = "never gets it";
      expect(yield* use("credit-1")).toContain("may or may not have been used");
      // It expired in the meantime.
      state.credits = ["credit-2"];
      state.answer = "answers";
      yield* hubs.refresh;
      expect(yield* use("credit-2")).toContain("Codex no longer offers it");
      expect(spent()).toEqual([]);
      const startNew = (yield* shown)?.options?.[1];
      expect(startNew?.label).toContain("I checked, start a new one");
      expect(yield* use(startNew!.creditId)).toBe("reset");
      expect(spent()).toEqual(["credit-2"]);
      expect((yield* shown)?.unconfirmed).toBeUndefined();
    }),
  ),
);

it.effect("uses no second reset when an old choice to start a new one is pressed again", () =>
  withResetHub(
    Effect.fnUntraced(function* ({ state, spent, startServer }) {
      const { press, use, shown } = yield* startServer;
      state.answer = "never gets it";
      yield* use("credit-1");
      const { options, binding } = (yield* shown) ?? {};
      const startNew = options?.[1]?.creditId ?? "";
      state.answer = "is unreadable";
      yield* TestClock.adjust("1 second");
      expect(yield* use(startNew)).toContain("may or may not have been used");
      expect(spent()).toEqual(["credit-1"]);
      // The hub sends the same ID for the same reset, so this choice still names an open request.
      state.answer = "answers";
      expect(yield* press(startNew, binding)).toContain(CHANGED);
      expect(yield* use(startNew)).toBe("noCredit");
      expect(spent()).toEqual(["credit-1"]);
      expect((yield* shown)?.unconfirmed).toBeDefined();
    }),
  ),
);

it.effect("marks a hub's reset while the hub is still being asked about it", () =>
  withResetHub(
    Effect.fnUntraced(function* ({ state, spent, startServer }) {
      const { hubs, use, shown } = yield* startServer;
      const marked = yield* Deferred.make<void>();
      yield* hubs.streamChanges.pipe(
        Stream.filter(([hub]) => Boolean(hub?.accounts[0]?.usageLimits.resetCredits?.unconfirmed)),
        Stream.runForEach(() => Deferred.succeed(marked, undefined)),
        Effect.forkScoped({ startImmediately: true }),
      );
      state.onConsume = Deferred.await(marked);
      expect(yield* use("credit-1")).toBe("reset");
      expect((yield* shown)?.unconfirmed).toBeUndefined();
      expect(spent()).toEqual(["credit-1"]);
    }),
  ),
);
