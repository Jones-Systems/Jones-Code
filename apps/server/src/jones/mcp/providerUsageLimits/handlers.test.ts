/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderConsumeResetCreditOutcome,
  ProviderConsumeResetCreditResult,
  ServerProviderUsageLimits,
  UsageLimitSourceConsumeResetCreditInput,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  layerInProcessMcpServer,
  layerToolSearch,
  ProviderUsageLimitsRegistrationLive,
} from "../../../mcp/McpHttpServer.ts";
import {
  McpInvocationContext,
  type McpInvocationScope,
} from "../../../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../../../mcp/McpToolAccess.testkit.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { PeerForwarding } from "../../../peer/PeerForwarding.ts";
import { ProviderInstanceRegistry } from "../../../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { UsageLimitSources } from "../../../usage/UsageLimitSources.ts";

const read = "t3_provider_usage_limits";
const consume = "t3_provider_consume_reset_credit";
const codex = ProviderInstanceId.make("codex");
const disabled = ProviderInstanceId.make("codex-disabled");
const unsupported = ProviderInstanceId.make("cursor");
const hub = {
  sourceId: UsageLimitSourceId.make("hub"),
  accountId: "codex-account",
  creditId: "banked",
  binding: "seen-on-hub",
};

const before: ServerProviderUsageLimits = {
  checkedAt: "2026-12-01T00:00:00.000Z",
  windows: [{ id: "week", kind: "weekly", label: "Weekly", usedPercent: 100 }],
  resetCredits: { availableCount: 1, nextCreditId: "banked" },
};
const after: ServerProviderUsageLimits = {
  checkedAt: "2026-12-01T00:01:00.000Z",
  windows: [{ id: "week", kind: "weekly", label: "Weekly", usedPercent: 0 }],
  resetCredits: { availableCount: 0 },
};
const provider: ServerProvider = {
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  displayName: "My Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: before.checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: before,
};
const disabledProvider: ServerProvider = { ...provider, instanceId: disabled, enabled: false };
const unsupportedProvider: ServerProvider = {
  ...provider,
  instanceId: unsupported,
  driver: ProviderDriverKind.make("cursorAgent"),
};
const source: UsageLimitSourceSnapshot = {
  id: hub.sourceId,
  kind: "cliproxy",
  label: "Usage hub",
  checkedAt: before.checkedAt,
  accounts: [{ id: hub.accountId, driver: provider.driver, usageLimits: before }],
};
const fullAccess: McpInvocationScope = {
  environmentId: EnvironmentId.make("here"),
  requestNamespace: "usage-test",
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId: ThreadId.make("full-access"),
    providerSessionId: "usage-test",
    providerInstanceId: codex,
  },
  client: undefined,
  issuedAt: 0,
};
const readOnly: McpInvocationScope = {
  ...fullAccess,
  thread: undefined,
  client: { sessionId: "read-only", label: "Read-only client", access: "read-only" },
};
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "usage-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "usage-test", version: "1" },
  },
  getClient: Effect.die("No client callback expected"),
});

const fixture = (
  outcome: ProviderConsumeResetCreditOutcome = "reset",
  hubReadback = true,
  providers?: ReadonlyArray<ServerProvider>,
  options?: {
    readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot>;
    readonly forwarding?: Layer.Layer<PeerForwarding>;
  },
) => {
  let localLimits = before;
  let hubSources: ReadonlyArray<UsageLimitSourceSnapshot> = options?.sources ?? [source];
  const providerRefreshes: Array<ProviderInstanceId | undefined> = [];
  const sourceRefreshes: Array<true> = [];
  const localRedemptions: Array<string | undefined> = [];
  const localBindings: Array<string | undefined> = [];
  const hubRedemptions: Array<UsageLimitSourceConsumeResetCreditInput> = [];
  const redeemLocal = (creditId: string | undefined, binding?: string) =>
    Effect.sync(() => {
      localRedemptions.push(creditId);
      localBindings.push(binding);
      if (outcome === "reset") localLimits = after;
      return outcome;
    });
  const instance = (snapshot: ServerProvider, canRedeem: boolean): ProviderInstance => ({
    instanceId: snapshot.instanceId,
    driverKind: snapshot.driver,
    displayName: snapshot.displayName,
    continuationIdentity: { driverKind: snapshot.driver, continuationKey: snapshot.instanceId },
    enabled: snapshot.enabled,
    snapshot: {
      getSnapshot: Effect.sync(() => ({ ...snapshot, usageLimits: localLimits })),
      refresh: Effect.die("Unexpected full provider refresh"),
      resolveMaintenance: () => Effect.die("Unexpected maintenance probe"),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.die("Unexpected usage update"),
    },
    ...(canRedeem ? { consumeResetCredit: redeemLocal } : {}),
    get orchestrationAdapter(): never {
      throw new Error("Unexpected provider session");
    },
    get textGeneration(): never {
      throw new Error("Unexpected text generation");
    },
  });
  const instances = [
    instance(provider, true),
    instance(disabledProvider, true),
    instance(unsupportedProvider, false),
  ];
  const getInstance = (id: ProviderInstanceId) =>
    instances.find(({ instanceId }) => instanceId === id);
  const layer = Layer.mergeAll(ProviderUsageLimitsRegistrationLive, layerToolSearch).pipe(
    Layer.provideMerge(layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        options?.forwarding ?? Layer.empty,
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.sync(
            () =>
              providers ?? [
                { ...provider, usageLimits: localLimits },
                disabledProvider,
                unsupportedProvider,
              ],
          ),
          refreshUsageLimits: (id) =>
            Effect.sync(() => {
              providerRefreshes.push(id);
              localLimits = after;
            }),
        }),
        Layer.mock(ProviderInstanceRegistry)({
          listInstances: Effect.succeed(instances),
          getInstance: (id) => Effect.succeed(getInstance(id)),
          getCatalogSource: getInstance,
        }),
        Layer.mock(UsageLimitSources)({
          current: Effect.sync(() => hubSources),
          refresh: Effect.sync(() => {
            sourceRefreshes.push(true);
            hubSources = [{ ...source, checkedAt: after.checkedAt }];
          }),
          consumeResetCredit: (input) =>
            Effect.sync((): ProviderConsumeResetCreditResult => {
              hubRedemptions.push(input);
              hubSources = [
                {
                  ...source,
                  accounts: hubReadback
                    ? [{ id: input.accountId, driver: provider.driver, usageLimits: after }]
                    : [],
                },
              ];
              return hubReadback
                ? { outcome: "reset", warning: "The hub reported a warning." }
                : { outcome: "reset" };
            }),
        }),
        Layer.mock(ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed(
              liveThreadShell(id, {
                ...(id === "supervised" ? { runtimeMode: "approval-required" } : {}),
                ...(id === "plan" ? { interactionMode: "plan" } : {}),
              }),
            ),
        }),
      ),
    ),
  );
  return {
    layer,
    providerRefreshes,
    sourceRefreshes,
    localRedemptions,
    localBindings,
    hubRedemptions,
  };
};

const call = (
  name: string,
  args: Record<string, unknown>,
  invocation: McpInvocationScope = fullAccess,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

it.effect("reads cached local and hub limits with a read-only caller", () => {
  const test = fixture();
  return Effect.gen(function* () {
    expect((yield* call(read, {}, readOnly)).structuredContent).toMatchObject({
      refreshed: false,
      providers: [
        {
          instanceId: codex,
          driver: provider.driver,
          displayName: provider.displayName,
          enabled: true,
          status: "ready",
          canConsumeResetCredit: true,
          usageLimits: before,
        },
        { instanceId: disabled, enabled: false, canConsumeResetCredit: false },
        { instanceId: unsupported, canConsumeResetCredit: false },
      ],
      externalSources: [source],
    });
    expect(test.providerRefreshes).toEqual([]);
    expect(test.sourceRefreshes).toEqual([]);
  }).pipe(Effect.provide(test.layer));
});

// Linked environments read this answer, so the reader has to accept null for both fields.
it.effect("sends null for a provider without a name or usage limits", () => {
  const { displayName: _name, usageLimits: _limits, ...bare } = provider;
  const test = fixture("reset", true, [{ ...bare, enabled: false, status: "disabled" }]);
  return Effect.gen(function* () {
    expect((yield* call(read, {}, readOnly)).structuredContent).toMatchObject({
      providers: [{ instanceId: codex, displayName: null, usageLimits: null }],
    });
  }).pipe(Effect.provide(test.layer));
});

it.effect("refreshes all providers and included external sources before reading", () => {
  const test = fixture();
  return Effect.gen(function* () {
    expect((yield* call(read, { refresh: true }, readOnly)).structuredContent).toMatchObject({
      refreshed: true,
      providers: [{ usageLimits: after }, {}, {}],
      externalSources: [{ checkedAt: after.checkedAt }],
    });
    expect(
      (yield* call(read, { refresh: true, includeExternalSources: false })).structuredContent,
    ).toMatchObject({ externalSources: [] });
    expect(test.providerRefreshes).toEqual([undefined, undefined]);
    expect(test.sourceRefreshes).toEqual([true]);
  }).pipe(Effect.provide(test.layer));
});

it.effect("filters providers and refreshes only the requested instance", () => {
  const test = fixture();
  return Effect.gen(function* () {
    expect((yield* call(read, { providerInstanceId: codex })).structuredContent).toMatchObject({
      refreshed: false,
      providers: [{ instanceId: codex, usageLimits: before }],
      externalSources: [],
    });
    expect(
      (yield* call(read, {
        providerInstanceId: codex,
        refresh: true,
        includeExternalSources: true,
      })).structuredContent,
    ).toMatchObject({
      refreshed: true,
      providers: [
        {
          instanceId: codex,
          usageLimits: { checkedAt: after.checkedAt, windows: after.windows },
        },
      ],
      externalSources: [source],
    });
    expect((yield* call(read, { providerInstanceId: "missing" })).structuredContent).toEqual({
      refreshed: false,
      providers: [],
      externalSources: [],
    });
    expect(test.providerRefreshes).toEqual([codex]);
    expect(test.sourceRefreshes).toEqual([]);
  }).pipe(Effect.provide(test.layer));
});

it.effect.each([
  ["reset", "banked", after],
  ["nothingToReset", undefined, before],
  ["noCredit", undefined, before],
  ["alreadyRedeemed", "banked", before],
] as const)("returns the local %s outcome and snapshot", ([outcome, creditId, usageLimits]) => {
  const test = fixture(outcome);
  return Effect.gen(function* () {
    const result = yield* call(consume, {
      environmentId: fullAccess.environmentId,
      instanceId: codex,
      ...(creditId === undefined ? {} : { creditId, binding: "seen" }),
    });
    expect(result.structuredContent).toEqual({ outcome, usageLimits });
    expect(test.localRedemptions).toEqual([creditId]);
    expect(test.localBindings).toEqual([creditId && "seen"]);
    expect(test.hubRedemptions).toEqual([]);
  }).pipe(Effect.provide(test.layer));
});

it.effect.each([
  ["missing", "Provider instance not found."],
  [disabled, "This provider is disabled."],
  [unsupported, "This provider does not bank reset credits."],
] as const)("refuses redemption for %s", ([instanceId, message]) => {
  const test = fixture();
  return Effect.gen(function* () {
    const result = yield* call(consume, { instanceId });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      expect.objectContaining({ text: expect.stringContaining(message) }),
    ]);
    expect(test.localRedemptions).toEqual([]);
  }).pipe(Effect.provide(test.layer));
});

it.effect("returns the hub account's updated limits and preserves the warning", () => {
  const test = fixture();
  return Effect.gen(function* () {
    expect((yield* call(consume, hub)).structuredContent).toEqual({
      outcome: "reset",
      warning: "The hub reported a warning.",
      usageLimits: after,
    });
    expect(test.hubRedemptions).toEqual([hub]);
    expect(test.localRedemptions).toEqual([]);
  }).pipe(Effect.provide(test.layer));
});

it.effect("reports an applied hub reset when readback is unavailable", () => {
  const test = fixture("reset", false);
  return Effect.gen(function* () {
    expect((yield* call(consume, hub)).structuredContent).toEqual({
      outcome: "reset",
      warning: expect.stringContaining("updated limits are unavailable"),
    });
    expect(test.hubRedemptions).toEqual([hub]);
  }).pipe(Effect.provide(test.layer));
});

it.effect("rejects mixed and incomplete redemption targets", () => {
  const test = fixture();
  return Effect.gen(function* () {
    for (const args of [{ instanceId: codex, ...hub }, { sourceId: hub.sourceId }, {}]) {
      const result = yield* call(consume, args);
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining("invalid_request") }),
      ]);
    }
    expect(test.localRedemptions).toEqual([]);
    expect(test.hubRedemptions).toEqual([]);
  }).pipe(Effect.provide(test.layer));
});

it.effect(
  "refuses redemption in read-only, approval-required, plan, and unauthorized scopes",
  () => {
    const test = fixture();
    return Effect.gen(function* () {
      for (const invocation of [
        readOnly,
        { ...fullAccess, capabilities: new Set<never>() },
        ...["supervised", "plan"].map((id) => ({
          ...fullAccess,
          thread: { ...fullAccess.thread!, threadId: ThreadId.make(id) },
        })),
      ]) {
        const result = yield* call(consume, { instanceId: codex }, invocation);
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          expect.objectContaining({ text: expect.stringContaining("capability_denied") }),
        ]);
      }
      expect(test.localRedemptions).toEqual([]);
      expect(test.hubRedemptions).toEqual([]);
    }).pipe(Effect.provide(test.layer));
  },
);

it.effect("keeps a linked target from falling back to local usage or redemption", () => {
  const test = fixture();
  return Effect.gen(function* () {
    const environmentId = EnvironmentId.make("elsewhere");
    const invocation = { ...fullAccess, linkedEnvironments: false };
    expect((yield* call(read, { environmentId, refresh: true }, invocation)).isError).toBe(true);
    expect((yield* call(consume, { environmentId, instanceId: codex }, invocation)).isError).toBe(
      true,
    );
    expect(test.providerRefreshes).toEqual([]);
    expect(test.localRedemptions).toEqual([]);
  }).pipe(Effect.provide(test.layer));
});

it.effect("discovers both deferred tools through tool_search with object input schemas", () => {
  const test = fixture();
  return Effect.gen(function* () {
    for (const name of [read, consume]) {
      const result = yield* call(
        "tool_search",
        { query: name },
        {
          ...fullAccess,
          toolExposure: "deferred-proxy",
        },
      );
      expect(result.structuredContent).toMatchObject({
        tools: expect.arrayContaining([
          expect.objectContaining({
            name,
            inputSchema: expect.objectContaining({ type: "object" }),
          }),
        ]),
      });
    }
  }).pipe(Effect.provide(test.layer));
});

const hexBinding = (char: string) => char.repeat(64);

it.effect(
  "omits disabled providers for thread callers unless providerInstanceId is explicit",
  () => {
    const disabledWithMetadata: ServerProvider = {
      ...disabledProvider,
      usageLimits: {
        checkedAt: before.checkedAt,
        windows: before.windows,
        credentialFingerprint: "fp-disabled",
        resetCredits: { availableCount: 0, binding: hexBinding("d") },
      },
    };
    const mixed = fixture("reset", true, [provider, disabledWithMetadata, unsupportedProvider]);
    const allEnabled = fixture("reset", true, [provider, unsupportedProvider]);
    return Effect.gen(function* () {
      const unfiltered = (yield* call(read, {})).structuredContent as Record<string, unknown>;
      expect(unfiltered).toMatchObject({
        refreshed: false,
        disabledOmitted: 1,
        providers: [{ instanceId: codex }, { instanceId: unsupported }],
      });

      const explicitDisabled = (yield* call(read, { providerInstanceId: disabled }))
        .structuredContent as {
        readonly disabledOmitted?: number;
        readonly providers: ReadonlyArray<{
          readonly instanceId: string;
          readonly enabled: boolean;
          readonly usageLimits?: Record<string, unknown>;
        }>;
      };
      expect("disabledOmitted" in explicitDisabled).toBe(false);
      expect(explicitDisabled.providers).toHaveLength(1);
      expect(explicitDisabled.providers[0]).toMatchObject({
        instanceId: disabled,
        enabled: false,
        usageLimits: { checkedAt: before.checkedAt, windows: before.windows },
      });
      expect("credentialFingerprint" in (explicitDisabled.providers[0]?.usageLimits ?? {})).toBe(
        false,
      );
      expect("resetCredits" in (explicitDisabled.providers[0]?.usageLimits ?? {})).toBe(false);
    }).pipe(
      Effect.provide(mixed.layer),
      Effect.andThen(
        Effect.gen(function* () {
          const noDisabled = (yield* call(read, {})).structuredContent as Record<string, unknown>;
          expect("disabledOmitted" in noDisabled).toBe(false);
          expect(noDisabled).toMatchObject({
            providers: [{ instanceId: codex }, { instanceId: unsupported }],
          });
        }).pipe(Effect.provide(allEnabled.layer)),
      ),
    );
  },
);

it.effect(
  "strips fingerprints, empty zero-credit metadata, and empty hub models for thread callers while keeping full output for outside and linked callers",
  () => {
    const emptyBinding = hexBinding("a");
    const emptyOptionsBinding = hexBinding("b");
    const redeemableBinding = hexBinding("c");
    const unconfirmedBinding = hexBinding("d");
    const optionsBinding = hexBinding("e");
    const nextIdBinding = hexBinding("f");
    const nextExpiresBinding = hexBinding("1");

    const providers: ReadonlyArray<ServerProvider> = [
      {
        ...provider,
        instanceId: ProviderInstanceId.make("p-empty-credits"),
        usageLimits: {
          checkedAt: before.checkedAt,
          windows: before.windows,
          credentialFingerprint: "fp-local-empty",
          resetCredits: { availableCount: 0, binding: emptyBinding },
        },
      },
      {
        ...provider,
        instanceId: ProviderInstanceId.make("p-empty-options"),
        usageLimits: {
          checkedAt: before.checkedAt,
          windows: before.windows,
          resetCredits: { availableCount: 0, options: [], binding: emptyOptionsBinding },
        },
      },
      {
        ...provider,
        instanceId: ProviderInstanceId.make("p-redeemable"),
        usageLimits: {
          checkedAt: before.checkedAt,
          windows: before.windows,
          credentialFingerprint: "fp-local-redeemable",
          resetCredits: {
            availableCount: 1,
            nextCreditId: "banked-1",
            binding: redeemableBinding,
          },
        },
      },
      {
        ...provider,
        instanceId: ProviderInstanceId.make("p-unconfirmed"),
        usageLimits: {
          checkedAt: before.checkedAt,
          windows: before.windows,
          resetCredits: {
            availableCount: 0,
            unconfirmed: { email: "ops@example.com" },
            binding: unconfirmedBinding,
          },
        },
      },
      {
        ...provider,
        instanceId: ProviderInstanceId.make("p-options"),
        usageLimits: {
          checkedAt: before.checkedAt,
          windows: before.windows,
          resetCredits: {
            availableCount: 0,
            options: [
              {
                creditId: "weekly",
                label: "Weekly",
                description: "Reset weekly pool",
                availableCount: 1,
              },
            ],
            binding: optionsBinding,
          },
        },
      },
      {
        ...provider,
        instanceId: ProviderInstanceId.make("p-next-id"),
        usageLimits: {
          checkedAt: before.checkedAt,
          windows: before.windows,
          resetCredits: {
            availableCount: 0,
            nextCreditId: "queued-credit",
            binding: nextIdBinding,
          },
        },
      },
      {
        ...provider,
        instanceId: ProviderInstanceId.make("p-next-expires"),
        usageLimits: {
          checkedAt: before.checkedAt,
          windows: before.windows,
          resetCredits: {
            availableCount: 0,
            nextExpiresAt: "2026-12-31T00:00:00.000Z",
            binding: nextExpiresBinding,
          },
        },
      },
      disabledProvider,
    ];
    const hubSource: UsageLimitSourceSnapshot = {
      id: hub.sourceId,
      kind: "cliproxy",
      label: "Usage hub",
      checkedAt: before.checkedAt,
      accounts: [
        {
          id: "hub-empty",
          driver: provider.driver,
          models: [],
          usageLimits: {
            checkedAt: before.checkedAt,
            windows: before.windows,
            credentialFingerprint: "fp-hub-empty",
            resetCredits: { availableCount: 0, binding: emptyBinding },
          },
        },
        {
          id: "hub-rich",
          driver: provider.driver,
          models: ["gpt-5.4", "claude-opus-4-6"],
          usageLimits: {
            checkedAt: before.checkedAt,
            windows: before.windows,
            credentialFingerprint: "fp-hub-rich",
            resetCredits: {
              availableCount: 2,
              nextCreditId: "hub-credit",
              binding: redeemableBinding,
            },
          },
        },
      ],
    };
    const linkedCaller: McpInvocationScope = {
      ...readOnly,
      client: { sessionId: "peer-1", label: "Linked peer", access: "full-access", linked: true },
    };
    const test = fixture("reset", true, providers, { sources: [hubSource] });
    return Effect.gen(function* () {
      const slim = (yield* call(read, {}, fullAccess)).structuredContent as {
        readonly disabledOmitted?: number;
        readonly providers: ReadonlyArray<{
          readonly instanceId: string;
          readonly usageLimits?: Record<string, unknown>;
        }>;
        readonly externalSources: ReadonlyArray<{
          readonly accounts: ReadonlyArray<Record<string, unknown>>;
        }>;
      };
      expect(slim.disabledOmitted).toBe(1);
      expect(slim.providers.map((entry) => entry.instanceId)).toEqual([
        "p-empty-credits",
        "p-empty-options",
        "p-redeemable",
        "p-unconfirmed",
        "p-options",
        "p-next-id",
        "p-next-expires",
      ]);

      const byId = new Map(slim.providers.map((entry) => [entry.instanceId, entry.usageLimits!]));
      expect("credentialFingerprint" in byId.get("p-empty-credits")!).toBe(false);
      expect("resetCredits" in byId.get("p-empty-credits")!).toBe(false);
      expect("resetCredits" in byId.get("p-empty-options")!).toBe(false);

      expect("credentialFingerprint" in byId.get("p-redeemable")!).toBe(false);
      expect(byId.get("p-redeemable")!.resetCredits).toEqual({
        availableCount: 1,
        nextCreditId: "banked-1",
        binding: redeemableBinding,
      });
      expect(byId.get("p-unconfirmed")!.resetCredits).toEqual({
        availableCount: 0,
        unconfirmed: { email: "ops@example.com" },
        binding: unconfirmedBinding,
      });
      expect(byId.get("p-options")!.resetCredits).toEqual({
        availableCount: 0,
        options: [
          {
            creditId: "weekly",
            label: "Weekly",
            description: "Reset weekly pool",
            availableCount: 1,
          },
        ],
        binding: optionsBinding,
      });
      expect(byId.get("p-next-id")!.resetCredits).toEqual({
        availableCount: 0,
        nextCreditId: "queued-credit",
        binding: nextIdBinding,
      });
      expect(byId.get("p-next-expires")!.resetCredits).toEqual({
        availableCount: 0,
        nextExpiresAt: "2026-12-31T00:00:00.000Z",
        binding: nextExpiresBinding,
      });

      const [hubEmpty, hubRich] = slim.externalSources[0]!.accounts;
      expect("models" in hubEmpty!).toBe(false);
      expect("credentialFingerprint" in (hubEmpty!.usageLimits as Record<string, unknown>)).toBe(
        false,
      );
      expect("resetCredits" in (hubEmpty!.usageLimits as Record<string, unknown>)).toBe(false);

      expect(hubRich!.models).toEqual(["gpt-5.4", "claude-opus-4-6"]);
      expect("credentialFingerprint" in (hubRich!.usageLimits as Record<string, unknown>)).toBe(
        false,
      );
      expect((hubRich!.usageLimits as Record<string, unknown>).resetCredits).toEqual({
        availableCount: 2,
        nextCreditId: "hub-credit",
        binding: redeemableBinding,
      });

      for (const outside of [readOnly, linkedCaller]) {
        const full = (yield* call(read, {}, outside)).structuredContent as {
          readonly disabledOmitted?: number;
          readonly providers: ReadonlyArray<{
            readonly instanceId: string;
            readonly usageLimits?: Record<string, unknown>;
          }>;
          readonly externalSources: ReadonlyArray<{
            readonly accounts: ReadonlyArray<Record<string, unknown>>;
          }>;
        };
        expect("disabledOmitted" in full).toBe(false);
        expect(full.providers).toHaveLength(providers.length);
        const fullById = new Map(
          full.providers.map((entry) => [entry.instanceId, entry.usageLimits]),
        );
        expect(fullById.get("p-empty-credits")).toMatchObject({
          credentialFingerprint: "fp-local-empty",
          resetCredits: { availableCount: 0, binding: emptyBinding },
        });
        expect(full.externalSources[0]!.accounts[0]).toMatchObject({
          models: [],
          usageLimits: {
            credentialFingerprint: "fp-hub-empty",
            resetCredits: { availableCount: 0, binding: emptyBinding },
          },
        });
      }
    }).pipe(Effect.provide(test.layer));
  },
);

it.effect(
  "slims peer-forwarded replies for thread callers and leaves outside callers unslimmed",
  () => {
    const remoteEnv = EnvironmentId.make("remote-peer");
    const emptyBinding = hexBinding("a");
    const redeemableBinding = hexBinding("c");
    const peerReply = {
      refreshed: false,
      providers: [
        {
          instanceId: codex,
          driver: provider.driver,
          displayName: "Remote Codex",
          enabled: true,
          status: "ready" as const,
          canConsumeResetCredit: true,
          usageLimits: {
            checkedAt: before.checkedAt,
            windows: before.windows,
            credentialFingerprint: "fp-remote-local",
            resetCredits: { availableCount: 0, binding: emptyBinding },
          },
        },
        {
          instanceId: disabled,
          driver: provider.driver,
          displayName: "Remote Disabled",
          enabled: false,
          status: "disabled" as const,
          canConsumeResetCredit: false,
          usageLimits: {
            checkedAt: before.checkedAt,
            windows: before.windows,
            credentialFingerprint: "fp-remote-disabled",
            resetCredits: { availableCount: 0, binding: emptyBinding },
          },
        },
      ],
      externalSources: [
        {
          id: hub.sourceId,
          kind: "cliproxy" as const,
          label: "Remote Hub",
          checkedAt: before.checkedAt,
          accounts: [
            {
              id: "remote-hub-empty",
              driver: provider.driver,
              models: [],
              usageLimits: {
                checkedAt: before.checkedAt,
                windows: before.windows,
                credentialFingerprint: "fp-remote-hub",
                resetCredits: { availableCount: 0, binding: emptyBinding },
              },
            },
            {
              id: "remote-hub-redeemable",
              driver: provider.driver,
              models: ["gpt-5.4"],
              usageLimits: {
                checkedAt: before.checkedAt,
                windows: before.windows,
                credentialFingerprint: "fp-remote-hub-2",
                resetCredits: {
                  availableCount: 1,
                  nextCreditId: "banked",
                  binding: redeemableBinding,
                },
              },
            },
          ],
        },
      ],
    };
    const forwarding = Layer.mock(PeerForwarding)({
      call: (_scope, _tool, _envId, params) => {
        const providerInstanceId = (params as { readonly providerInstanceId?: ProviderInstanceId })
          .providerInstanceId;
        return Effect.succeed({
          ...peerReply,
          providers:
            providerInstanceId === undefined
              ? peerReply.providers
              : peerReply.providers.filter((entry) => entry.instanceId === providerInstanceId),
        }) as never;
      },
    });
    const test = fixture("reset", true, undefined, { forwarding });
    return Effect.gen(function* () {
      const threadReply = (yield* call(read, { environmentId: remoteEnv }, fullAccess))
        .structuredContent as {
        readonly disabledOmitted?: number;
        readonly providers: ReadonlyArray<{
          readonly instanceId: string;
          readonly usageLimits?: Record<string, unknown>;
        }>;
        readonly externalSources: ReadonlyArray<{
          readonly accounts: ReadonlyArray<Record<string, unknown>>;
        }>;
      };
      expect(threadReply.disabledOmitted).toBe(1);
      expect(threadReply.providers).toHaveLength(1);
      expect(threadReply.providers[0]!.instanceId).toBe(codex);
      expect("credentialFingerprint" in threadReply.providers[0]!.usageLimits!).toBe(false);
      expect("resetCredits" in threadReply.providers[0]!.usageLimits!).toBe(false);
      expect("models" in threadReply.externalSources[0]!.accounts[0]!).toBe(false);
      expect(
        "credentialFingerprint" in
          (threadReply.externalSources[0]!.accounts[0]!.usageLimits as Record<string, unknown>),
      ).toBe(false);
      expect(
        "resetCredits" in
          (threadReply.externalSources[0]!.accounts[0]!.usageLimits as Record<string, unknown>),
      ).toBe(false);
      expect(threadReply.externalSources[0]!.accounts[1]!.models).toEqual(["gpt-5.4"]);
      expect(
        (threadReply.externalSources[0]!.accounts[1]!.usageLimits as Record<string, unknown>)
          .resetCredits,
      ).toEqual({
        availableCount: 1,
        nextCreditId: "banked",
        binding: redeemableBinding,
      });

      const threadExplicitDisabled = (yield* call(
        read,
        { environmentId: remoteEnv, providerInstanceId: disabled },
        fullAccess,
      )).structuredContent as {
        readonly disabledOmitted?: number;
        readonly providers: ReadonlyArray<{
          readonly instanceId: string;
          readonly enabled: boolean;
          readonly usageLimits?: Record<string, unknown>;
        }>;
      };
      expect("disabledOmitted" in threadExplicitDisabled).toBe(false);
      expect(threadExplicitDisabled.providers).toHaveLength(1);
      expect(threadExplicitDisabled.providers[0]).toMatchObject({
        instanceId: disabled,
        enabled: false,
      });
      expect("credentialFingerprint" in threadExplicitDisabled.providers[0]!.usageLimits!).toBe(
        false,
      );
      expect("resetCredits" in threadExplicitDisabled.providers[0]!.usageLimits!).toBe(false);

      const outsideReply = (yield* call(read, { environmentId: remoteEnv }, readOnly))
        .structuredContent;
      expect(outsideReply).toEqual(peerReply);
    }).pipe(Effect.provide(test.layer));
  },
);

it.effect(
  "measures exact UTF-8 byte reduction on a realistic multi-provider and hub fixture",
  () => {
    const enabledProviders: ReadonlyArray<ServerProvider> = Array.from({ length: 8 }, (_, i) => ({
      ...provider,
      instanceId: ProviderInstanceId.make(`provider-enabled-${i + 1}`),
      displayName: `Enabled Provider ${i + 1}`,
      enabled: true,
      usageLimits: {
        checkedAt: before.checkedAt,
        windows: [
          {
            id: "session",
            kind: "session",
            label: "5 hour",
            usedPercent: 10 + i * 5,
            resetsAt: "2026-12-01T05:00:00.000Z",
            windowDurationMins: 300,
          },
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 20 + i * 4,
            resetsAt: "2026-12-08T00:00:00.000Z",
          },
        ],
        ...(i === 0 ? { credentialFingerprint: "sha256:9f86d081884c7d659a2feaa0c55ad015" } : {}),
        ...(i < 4
          ? { resetCredits: { availableCount: 0, binding: hexBinding(String(i + 1)) } }
          : {}),
      },
    }));
    const disabledProviders: ReadonlyArray<ServerProvider> = Array.from({ length: 9 }, (_, i) => ({
      ...provider,
      instanceId: ProviderInstanceId.make(`provider-disabled-${i + 1}`),
      displayName: `Disabled Provider ${i + 1}`,
      enabled: false,
      status: "disabled" as const,
      usageLimits: undefined,
    }));
    const hubSource: UsageLimitSourceSnapshot = {
      id: hub.sourceId,
      kind: "cliproxy",
      label: "Primary Usage Hub",
      checkedAt: before.checkedAt,
      accounts: [
        {
          id: "hub-account-1",
          driver: provider.driver,
          email: "acct1@example.com",
          plan: "pro",
          models: [],
          usageLimits: {
            checkedAt: before.checkedAt,
            windows: before.windows,
            credentialFingerprint: "sha256:4b227777d4dd1fc61c6f884f48641d02",
            resetCredits: { availableCount: 0, binding: hexBinding("9") },
          },
        },
        {
          id: "hub-account-2",
          driver: provider.driver,
          email: "acct2@example.com",
          plan: "max",
          models: ["gpt-5.4"],
          usageLimits: {
            checkedAt: before.checkedAt,
            windows: before.windows,
            resetCredits: {
              availableCount: 1,
              nextCreditId: "hub-banked-1",
              binding: hexBinding("a"),
            },
          },
        },
      ],
    };
    const test = fixture("reset", true, [...enabledProviders, ...disabledProviders], {
      sources: [hubSource],
    });
    return Effect.gen(function* () {
      const fullPayload = (yield* call(read, {}, readOnly)).structuredContent;
      const slimPayload = (yield* call(read, {}, fullAccess)).structuredContent;
      const beforeBytes = Buffer.byteLength(JSON.stringify(fullPayload), "utf8");
      const afterBytes = Buffer.byteLength(JSON.stringify(slimPayload), "utf8");
      expect({ beforeBytes, afterBytes }).toEqual({ beforeBytes: 6654, afterBytes: 4390 });
      expect(afterBytes).toBeLessThan(beforeBytes);
    }).pipe(Effect.provide(test.layer));
  },
);
