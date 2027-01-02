import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { ServerSettings } from "@t3tools/contracts/settings";
import { expect, it } from "@effect/vitest";
import { MOBILE_THEME_IDS } from "@t3tools/shared/themePalettes";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecretStore from "../../auth/ServerSecretStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as Config from "../../config.ts";
import * as Themes from "../../environmentTheme.ts";
import { layerProjects } from "./AgentSettingsProjects.testkit.ts";
import * as Settings from "../../serverSettings.ts";
import { SECRET_REDACTED } from "../../settingsSecrets.ts";
import { type AgentSettingsEntries } from "./AgentSettingsProtocol.ts";
import { agentSettingsPolicy } from "./AgentSettingsPolicy.ts";
import * as Agent from "./AgentSettingsService.ts";

const projectId = ProjectId.make("project:agent-settings");
const provider = ProviderInstanceId.make("test-antigravity");
const generator = ProviderInstanceId.make("test-generator");
const seedKey = "fixture-provider-key";
const token = "fixture-device-token";
const alternateProject = ProjectId.make("project:alternate");
const retainedOverrides = {
  defaultRuntimeMode: "full-access" as const,
  mcpServers: { example: { enabled: false } },
  futureSetting: { value: true },
};

const withSettings = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  overrides: Parameters<typeof Settings.layerTest>[0] = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "jones-agent-settings-" });
    return yield* effect.pipe(
      Effect.provide(
        Agent.layer.pipe(
          Layer.provide(Themes.layer.pipe(Layer.provide(Config.layerTest(process.cwd(), base)))),
          Layer.provideMerge(Settings.layerTest(overrides)),
          Layer.provide(layerProjects([projectId, alternateProject])),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

const values = (result: typeof AgentSettingsEntries.Type) =>
  Object.fromEntries(result.entries.map(({ key, value }) => [key, value]));

it.effect("sets, reads, and resets environment defaults with wire-native values", () =>
  withSettings(
    Effect.gen(function* () {
      const agent = yield* Agent.AgentSettingsService;
      const set = {
        defaultThreadEnvMode: "worktree",
        worktreeAllocation: "eager",
        workflowsEnabled: true,
        worktreesDirectory: "/synthetic/worktrees",
        enableAgentBrowserAccess: false,
        enableAgentDeviceAccess: true,
        enableAgentDecisionSnapshotAccess: true,
        enableDeviceSupport: true,
        deviceHosts: [{ kind: "ssh", id: "fixture", target: "fixture.invalid", label: "Fixture" }],
        favorites: [{ provider, model: "fixture" }],
        providerModelPreferences: { [provider]: { modelOrder: ["fixture"], hiddenModels: [] } },
        usageModelFilter: { include: [{ model: "fixture" }], exclude: [] },
      };
      expect(values(yield* agent.update({ set }))).toMatchObject(set);
      expect(values(yield* agent.read({ keys: Object.keys(set) }))).toMatchObject(set);
      const reset = yield* agent.update({ reset: Object.keys(set) });
      expect(reset.entries.every((entry) => entry.state === "default")).toBe(true);
      expect(values(reset)).toMatchObject({
        defaultThreadEnvMode: null,
        worktreeAllocation: "on-write",
        workflowsEnabled: false,
        worktreesDirectory: "",
        deviceHosts: [],
        favorites: null,
        providerModelPreferences: null,
        usageModelFilter: null,
      });
      const duration = yield* agent.read({ keys: ["automaticGitFetchInterval"] });
      expect(typeof duration.entries[0]?.value).toBe("number");
    }),
  ),
);

it.effect(
  "keeps environment and project settings independent and clears a nullable override to inherit",
  () =>
    withSettings(
      Effect.gen(function* () {
        const agent = yield* Agent.AgentSettingsService;
        yield* agent.update({ set: { worktreeAllocation: "eager" } });
        const changed = yield* agent.update({
          projectId,
          set: {
            defaultThreadEnvMode: "worktree",
            worktreeAllocation: "on-write",
            defaultModelSelection: null,
            repoFreshnessCadenceSeconds: 120,
            providerInstances: { [provider]: { enabled: false } },
          },
        });
        expect(changed.entries.every(({ state }) => state === "overridden")).toBe(true);
        expect(values(yield* agent.read({ keys: ["worktreeAllocation"] }))).toEqual({
          worktreeAllocation: "eager",
        });
        const cleared = yield* agent.update({
          projectId,
          reset: ["defaultModelSelection", "providerInstances"],
        });
        expect(cleared.entries.map(({ state }) => state)).toEqual(["inherited", "inherited"]);
        const settings = yield* Settings.ServerSettingsService;
        expect(
          (yield* settings.getSettings).projectSettingsOverrides[projectId]?.providerInstances,
        ).toEqual({});
        yield* agent.update({ projectId, set: { worktreeAllocation: null } });
        expect(
          (yield* agent.read({ projectId, keys: ["worktreeAllocation"] })).entries[0]?.state,
        ).toBe("inherited");
        const missing = ProjectId.make("missing");
        expect((yield* Effect.flip(agent.read({ projectId: missing }))).code).toBe(
          "project_not_found",
        );
        expect(
          (yield* Effect.flip(agent.update({ projectId: missing, reset: ["worktreeAllocation"] })))
            .code,
        ).toBe("project_not_found");
      }),
    ),
);

it.effect(
  "applies project aliases and aggregate changes without dropping protected or concurrent entries",
  () =>
    withSettings(
      Effect.gen(function* () {
        const agent = yield* Agent.AgentSettingsService;
        const settings = yield* Settings.ServerSettingsService;
        yield* Effect.all(
          [
            agent.update({ projectId, set: { worktreeAllocation: "eager" } }),
            agent.update({ set: { projectAutoPullOverrides: { [projectId]: true } } }),
            agent.update({
              set: {
                projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
              },
            }),
          ],
          { concurrency: "unbounded" },
        );
        expect(
          values(
            yield* agent.read({
              projectId,
              keys: ["worktreeAllocation", "defaultAutoPull", "enableAgentBrowserAccess"],
            }),
          ),
        ).toEqual({
          worktreeAllocation: "eager",
          defaultAutoPull: true,
          enableAgentBrowserAccess: false,
        });
        const aggregate = values(yield* agent.read({ keys: ["projectSettingsOverrides"] }));
        expect(JSON.stringify(aggregate)).not.toContain("mcpServers");
        expect(JSON.stringify(aggregate)).not.toContain("futureSetting");
        yield* agent.update({ set: { projectSettingsOverrides: { [projectId]: null } } });
        expect((yield* settings.getSettings).projectSettingsOverrides[projectId]).toMatchObject({
          defaultRuntimeMode: "full-access",
          mcpServers: { example: { enabled: false } },
          futureSetting: { value: true },
        });
        yield* agent.update({ projectId: alternateProject, set: { defaultAutoPull: true } });
        yield* agent.update({ reset: ["projectAutoPullOverrides"] });
        expect(
          (yield* agent.read({ projectId: alternateProject, keys: ["defaultAutoPull"] })).entries[0]
            ?.state,
        ).toBe("inherited");
      }),
      {
        projectSettingsOverrides: {
          [projectId]: retainedOverrides,
        },
      },
    ),
);

it.effect(
  "updates validated theme and appearance with timestamps and keeps mixed patches atomic",
  () =>
    withSettings(
      Effect.gen(function* () {
        const agent = yield* Agent.AgentSettingsService;
        const settings = yield* Settings.ServerSettingsService;
        const themeId =
          MOBILE_THEME_IDS.find((id) => id !== MOBILE_THEME_IDS[0]) ?? MOBILE_THEME_IDS[0];
        const result = yield* agent.update({
          set: { defaultTheme: themeId, defaultAppearance: "dark", workflowsEnabled: true },
        });
        expect(values(result)).toMatchObject({ defaultAppearance: "dark", workflowsEnabled: true });
        const configured = yield* settings.getSettings;
        expect(configured.defaultThemeSetAt).not.toBe("");
        expect(configured.defaultAppearanceSetAt).toBe(configured.defaultThemeSetAt);
        const refusal = yield* Effect.flip(
          agent.update({ set: { defaultTheme: "not-a-published-theme", workflowsEnabled: false } }),
        );
        expect(refusal.code).toBe("invalid_theme");
        expect((yield* settings.getSettings).workflowsEnabled).toBe(true);
        expect(
          values(yield* agent.update({ reset: ["defaultTheme", "defaultAppearance"] })),
        ).toEqual({ defaultTheme: "", defaultAppearance: "" });
      }),
    ),
);

it.effect(
  "redacts provider, generator, device, and URL secrets and preserves credentials on saved edits",
  () =>
    withSettings(
      Effect.gen(function* () {
        const agent = yield* Agent.AgentSettingsService;
        const settings = yield* Settings.ServerSettingsService;
        const keys = [
          "providerInstances",
          "textGenerators",
          "simlockDeviceHosts",
          "easDeviceHosts",
          "observability",
        ];
        const summary = yield* agent.read({ keys });
        expect(JSON.stringify(summary)).not.toMatch(
          /fixture-provider-key|fixture-device-token|fixture-env-key|private-query|private-provider|private-reference/,
        );
        expect(values(summary)).toMatchObject({
          providerInstances: { [provider]: { config: { apiKey: SECRET_REDACTED } } },
        });
        yield* agent.update({
          set: {
            providerInstances: {
              [provider]: {
                displayName: "Renamed",
                config: { apiKey: SECRET_REDACTED, enabled: true },
              },
            },
            textGenerators: { [generator]: { label: "Renamed" } },
            easDeviceHosts: [{ id: "eas", kind: "eas", label: "Renamed" }],
            simlockDeviceHosts: [
              { id: "lock", kind: "simlock", label: "Renamed", gatewayUrl: "https://lock.invalid" },
            ],
          },
        });
        const next = yield* settings.getSettings;
        expect(next.providerInstances[provider]).toMatchObject({
          displayName: "Renamed",
          enabled: true,
          config: { apiKey: seedKey },
        });
        expect(next.textGenerators[generator]).toMatchObject({
          label: "Renamed",
          apiKey: seedGeneratorKey,
        });
        expect(next.easDeviceHosts[0]?.accessToken).toBe(token);
        expect(next.simlockDeviceHosts[0]?.agentToken).toBe(token);
        const rawWrites = [
          { providerInstances: { [provider]: { config: { apiKey: "bad" } } } },
          {
            providerInstances: { [provider]: { environment: [{ name: "CUSTOM", value: "bad" }] } },
          },
          { providerInstances: { [provider]: { config: { launchArgs: "untrusted" } } } },
          { textGenerators: { [generator]: { apiKey: seedGeneratorKey } } },
          { easDeviceHosts: [{ id: "eas", kind: "eas", label: "Fixture", accessToken: "bad" }] },
          {
            simlockDeviceHosts: [
              {
                id: "lock",
                kind: "simlock",
                label: "Fixture",
                gatewayUrl: "https://lock.invalid",
                agentToken: "bad",
              },
            ],
          },
        ];
        for (const set of rawWrites)
          expect((yield* Effect.flip(agent.update({ set }))).code).toBe("protected_field");
        for (const set of [
          { textGenerators: { [generator]: { baseUrl: "https://alternate.invalid" } } },
          { textGenerators: { [generator]: null } },
          { providerInstances: { [provider]: null } },
          {
            simlockDeviceHosts: [
              {
                id: "lock",
                kind: "simlock",
                label: "Fixture",
                gatewayUrl: "https://alternate.invalid",
              },
            ],
          },
        ])
          expect((yield* Effect.flip(agent.update({ set }))).code).toBe("credential_in_use");
        yield* agent.update({
          reset: ["textGenerators", "providerInstances", "easDeviceHosts", "simlockDeviceHosts"],
        });
        expect((yield* settings.getSettings).textGenerators[generator]?.apiKey).toEqual(
          seedGeneratorKey,
        );
        expect((yield* settings.getSettings).providerInstances[provider]?.config).toMatchObject({
          apiKey: seedKey,
        });
        expect((yield* settings.getSettings).simlockDeviceHosts[0]?.agentToken).toBe(token);
      }),
      credentialSettings,
    ),
);

const seedGeneratorKey = {
  provider: SecretProviderId.make("private-provider"),
  reference: "private-reference",
};
const credentialSettings = {
  providerInstances: {
    [provider]: {
      driver: ProviderDriverKind.make("antigravity"),
      config: { apiKey: seedKey },
      environment: [{ name: "CUSTOM", value: "fixture-env-key", sensitive: false }],
    },
  },
  textGenerators: {
    [generator]: {
      kind: "openaiCompatible",
      baseUrl: "https://api.invalid",
      apiKey: seedGeneratorKey,
      enabled: true,
    },
  },
  easDeviceHosts: [
    {
      id: "eas",
      kind: "eas",
      label: "Fixture",
      accessToken: token,
      idleMinutes: 10,
      maxSessionMinutes: 30,
      maxConcurrentSessions: 2,
    },
  ],
  simlockDeviceHosts: [
    {
      id: "lock",
      kind: "simlock",
      label: "Fixture",
      gatewayUrl: "https://lock.invalid/",
      agentToken: token,
      maxLeases: 2,
      maxLeaseMinutes: 60,
    },
  ],
  observability: {
    otlpTracesUrl: "https://telemetry.invalid/v1/traces?token=private-query",
    otlpMetricsUrl: "",
    otlpLogsUrl: "",
  },
} satisfies Parameters<typeof Settings.layerTest>[0];

it.effect(
  "refuses all read-only writes and excluded reads or writes, including project tunnels",
  () =>
    withSettings(
      Effect.gen(function* () {
        const agent = yield* Agent.AgentSettingsService;
        const list = yield* agent.read({});
        expect(list.entries).toHaveLength(92);
        expect((yield* agent.read({ writableOnly: true })).entries).toHaveLength(85);
        for (const [key, access] of Object.entries(agentSettingsPolicy)) {
          if (access === "read_write") continue;
          const code = access === "read_only" ? "read_only" : "excluded_setting";
          for (const input of [
            { set: { [key]: null } },
            { reset: [key] },
            { projectId, set: { [key]: null } },
            { set: { projectSettingsOverrides: { [projectId]: { [key]: null } } } },
          ])
            expect((yield* Effect.flip(agent.update(input))).code).toBe(code);
          if (access === "excluded")
            expect((yield* Effect.flip(agent.read({ keys: [key] }))).code).toBe(code);
          else expect((yield* agent.read({ keys: [key] })).entries[0]?.access).toBe("read_only");
        }
        for (const key of [
          "constructor",
          "__proto__",
          "migrateModelPreferences",
          "futureSetting",
        ]) {
          expect((yield* Effect.flip(agent.read({ keys: [key] }))).code).toBe("unknown_setting");
          expect((yield* Effect.flip(agent.update({ set: { [key]: true } }))).code).toBe(
            "unknown_setting",
          );
        }
        expect(
          (yield* Effect.flip(agent.update({ projectId, set: { worktreeAllocation: "bad" } })))
            .code,
        ).toBe("invalid_value");
        expect((yield* Effect.flip(agent.update({ set: { compactIdleThreads: 123 } }))).code).toBe(
          "invalid_value",
        );
      }),
    ),
);

it.effect("replaces the sidebar button layout and refuses an incomplete or repeated one", () =>
  withSettings(
    Effect.gen(function* () {
      const agent = yield* Agent.AgentSettingsService;
      const sidebarButtons = {
        bar: ["prompts", "usage"],
        more: ["requests"],
        hidden: ["wrapped"],
      };
      const saved = yield* agent.update({ set: { sidebarButtons } });
      expect(saved.entries).toMatchObject([
        { access: "read_write", state: "overridden", value: sidebarButtons },
      ]);
      for (const refused of [
        { hidden: ["usage"] },
        { bar: ["usage"], more: ["usage"], hidden: [] },
        { bar: ["settings"], more: [], hidden: [] },
      ]) {
        const error = yield* agent.update({ set: { sidebarButtons: refused } }).pipe(Effect.flip);
        expect(error.code).toBe("invalid_value");
      }
      expect(values(yield* agent.read({ keys: ["sidebarButtons"] }))).toEqual({ sidebarButtons });
      expect(values(yield* agent.update({ reset: ["sidebarButtons"] }))).toEqual({
        sidebarButtons: {
          bar: ["pullRequests", "usage", "uiVariations"],
          more: ["requests", "prompts", "wrapped"],
          hidden: [],
        },
      });
    }),
  ),
);

it.effect("turns the Error Desk off and on, and refuses a mode this version does not have", () =>
  withSettings(
    Effect.gen(function* () {
      const agent = yield* Agent.AgentSettingsService;
      const errorDesk = { mode: "off" };
      expect(values(yield* agent.update({ set: { errorDesk } }))).toEqual({ errorDesk });
      for (const refused of [{ mode: "auto" }, {}, "off"])
        expect((yield* Effect.flip(agent.update({ set: { errorDesk: refused } }))).code).toBe(
          "invalid_value",
        );
      expect(values(yield* agent.update({ reset: ["errorDesk"] }))).toEqual({
        errorDesk: { mode: "record" },
      });
    }),
  ),
);

it.effect("changes single overnight install fields and refuses an unusable window or zone", () =>
  withSettings(
    Effect.gen(function* () {
      const agent = yield* Agent.AgentSettingsService;
      const unattendedUpdates = {
        enabled: false,
        windowStart: "01:00",
        windowEnd: "05:00",
        timeZone: null,
      };
      const set = (change: unknown) => agent.update({ set: { unattendedUpdates: change } });
      expect(values(yield* set({ timeZone: "America/Detroit" }))).toEqual({
        unattendedUpdates: { ...unattendedUpdates, timeZone: "America/Detroit" },
      });
      expect(values(yield* set({ enabled: true, windowEnd: "04:30" }))).toEqual({
        unattendedUpdates: {
          enabled: true,
          windowStart: "01:00",
          windowEnd: "04:30",
          timeZone: "America/Detroit",
        },
      });
      for (const refused of [
        { timeZone: "Mars/Olympus" },
        { windowStart: "24:00" },
        { windowEnd: "5:00" },
        { enabled: "yes" },
        "on",
      ])
        expect((yield* Effect.flip(set(refused))).code).toBe("invalid_value");
      expect(values(yield* agent.update({ reset: ["unattendedUpdates"] }))).toEqual({
        unattendedUpdates,
      });
    }),
  ),
);

it("keeps overnight installs off until someone turns them on, whatever was saved", () => {
  const decode = Schema.decodeUnknownSync(ServerSettings);
  expect(decode({}).unattendedUpdates.enabled).toBe(false);
  // A newer version's window still reads; it never opens here, and it does not fail the settings.
  expect(decode({ unattendedUpdates: { windowStart: "dusk" } }).unattendedUpdates).toEqual({
    enabled: false,
    windowStart: "dusk",
    windowEnd: "05:00",
    timeZone: null,
  });
});

it("reads an Error Desk mode saved by a newer version as recording", () => {
  const decode = Schema.decodeUnknownSync(ServerSettings);
  expect(decode({ errorDesk: { mode: "auto", later: 1 } }).errorDesk).toEqual({ mode: "record" });
  expect(decode({ errorDesk: { mode: "off" } }).errorDesk).toEqual({ mode: "off" });
  expect(decode({}).errorDesk).toEqual({ mode: "record" });
});

it.effect("resets every classified writable environment key through the validated patch path", () =>
  withSettings(
    Effect.gen(function* () {
      const agent = yield* Agent.AgentSettingsService;
      for (const [key, access] of Object.entries(agentSettingsPolicy)) {
        if (access !== "read_write") continue;
        const updated = yield* agent.update({ reset: [key] });
        expect(updated.entries, key).toMatchObject([{ key, state: "default" }]);
      }
    }),
  ),
);

const liveConfig = Config.layerTest(process.cwd(), { prefix: "jones-agent-settings-live-" });
const liveSettings = Settings.layer.pipe(
  Layer.provide(SecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(Sqlite.layerMemory),
  Layer.provideMerge(liveConfig),
);
const decodeSavedSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));

it.effect(
  "publishes atomic agent writes through the live settings subscription and persists them",
  () =>
    Effect.gen(function* () {
      const agent = yield* Agent.AgentSettingsService;
      const settings = yield* Settings.ServerSettingsService;
      const { settingsPath } = yield* Config.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const changes = yield* settings.subscribeChanges;
      yield* agent.update({ set: { workflowsEnabled: true, worktreeAllocation: "eager" } });
      const changed = Option.getOrThrow(yield* Stream.runHead(changes));
      expect(changed).toMatchObject({ workflowsEnabled: true, worktreeAllocation: "eager" });
      const saved = yield* decodeSavedSettings(yield* fs.readFileString(settingsPath));
      expect(saved).toMatchObject({ workflowsEnabled: true, worktreeAllocation: "eager" });
    }).pipe(
      Effect.provide(
        Agent.layer.pipe(
          Layer.provide(Themes.layer.pipe(Layer.provide(liveConfig))),
          Layer.provideMerge(liveSettings),
          Layer.provide(layerProjects([])),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);
