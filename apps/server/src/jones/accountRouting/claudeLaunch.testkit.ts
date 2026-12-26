/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones fixture from main #1859, written with service mocks before this rule reached main */
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ManagedFolders from "../../project/ManagedProjectFolders.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../../provider/ClaudeModelCatalog.ts";
import * as Instances from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import clientLaunchMigration from "../persistence/Migrations/112_JonesClientLaunchRequests.ts";
import bindingMigration from "../persistence/Migrations/176_JonesAutoAccountBindings.ts";
import * as RoutingControl from "./AccountRoutingControlService.ts";
import { accountIdentityDigest } from "./accountBinding.ts";
import { makeAccountBindingStore } from "./accountBindingStore.ts";
import {
  registerFamilyAdapter,
  type AccountObservation,
  type FamilyAdapter,
} from "./accountObservation.ts";
import { observeClaudeNativeAccount } from "./claudeEvidence.ts";
import { claudeEmailDigest } from "./claudeFleetIdentity.ts";
import type { AccountAllowance, ObservedPaidSafety } from "./policy.ts";
import { layer as policyLayer, RoutingPolicyStore } from "./routingPolicyStore.ts";
import { selectAutoAccount } from "./selectAutoAccount.ts";

const decodeSettings = Schema.decodeEffect(ClaudeSettings);
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const launchProvider = (model: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-20T14:50:00Z",
  version: "test",
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: model,
      name: model,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [{ id: "xhigh", label: "Extra high" }],
          },
          { id: "ultracode", label: "Ultracode", type: "boolean" },
          { id: "fastMode", label: "Fast", type: "boolean" },
        ],
      },
    },
  ],
});

const launchInstance = (
  provider: ServerProvider,
  instanceId: ProviderInstanceId,
  observe: FamilyAdapter["observe"],
): ProviderInstance => {
  const { driver } = provider;
  const snapshot = Effect.succeed({ ...provider, instanceId });
  const instance: ProviderInstance = {
    instanceId,
    driverKind: driver,
    enabled: true,
    displayName: undefined,
    continuationIdentity: { driverKind: driver, continuationKey: "test" },
    snapshot: {
      getSnapshot: snapshot,
      refresh: snapshot,
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: {} as ProviderInstance["textGeneration"],
  };
  registerFamilyAdapter(instance.orchestrationAdapter, {
    driverKind: driver,
    requiresPaidSafety: true,
    observe,
  });
  return instance;
};

export const claudeLaunchFixture = (
  workspaceRoot: string,
  model: string,
  allowance: () => AccountAllowance = () => ({ status: "eligible", weekly: [] }),
  identities: ReadonlyArray<
    string | Pick<AccountObservation, "accountIdentity" | "earlierIdentity">
  > = ["fixture"],
  billingSafety: (index: number) => ObservedPaidSafety | "probeError" = () => ({
    status: "verified_off",
  }),
) => {
  const provider = launchProvider(model);
  const { driver, instanceId } = provider;
  const instances = identities.map((identity, index) =>
    launchInstance(
      provider,
      index === 0 ? instanceId : ProviderInstanceId.make(`claudeAgent_${index}`),
      () =>
        Effect.sync(() => {
          const safety = billingSafety(index);
          if (safety === "probeError") return safety;
          return {
            ...(typeof identity === "string" ? { accountIdentity: identity } : identity),
            models: provider.models,
            allowance,
            billingSafety: () => safety,
          };
        }),
    ),
  );
  const layer = claudeRegistry(workspaceRoot, instances);
  const providerInstances = Object.fromEntries(
    instances.map(({ instanceId, enabled }) => [instanceId, { driver, enabled }]),
  );
  return { provider, layer, instanceId, driver, providerInstances };
};

function claudeRegistry(workspaceRoot: string, instances: readonly ProviderInstance[]) {
  const find = (id: ProviderInstanceId) => instances.find((instance) => instance.instanceId === id);
  return Layer.mergeAll(
    Layer.succeed(Instances.ProviderInstanceRegistry, {
      getInstance: (id) => Effect.succeed(find(id)),
      getCatalogSource: find,
      listInstances: Effect.succeed(instances),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: () => Effect.succeedSome({ workspaceRoot } as ProjectStore.ProjectRow),
    }),
    Layer.mock(ManagedFolders.ManagedProjectFolders)({
      namedProjectsRoot: workspaceRoot,
      isScratchProject: () => Effect.succeed(false),
    }),
  );
}

/** Selection, preview and advisory over these instances, with their own empty database by default. */
export const claudeRoutingLayer = <E>(
  registry: Layer.Layer<Layer.Success<ReturnType<typeof claudeRegistry>>, E>,
  providerInstances: Record<string, { driver: ProviderDriverKind; enabled: boolean }>,
  filename = ":memory:",
) =>
  RoutingControl.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(registry, ServerSettings.layerTest({ providerInstances }), policyLayer),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename })),
  );

/** Run the driver's registered observer through all three Auto lookup paths. */
export const probeClaudeDriverRouting = (
  home: string,
  instance: ProviderInstance,
  model: string,
) => {
  const { instanceId, driverKind } = instance;
  const projectId = ProjectId.make("synthetic");
  const modelSelection = { instanceId, model };
  const thread = {
    id: ThreadId.make("bound"),
    projectId,
    modelSelection,
    runtimeMode: "approval-required" as const,
    worktreePath: null,
  };
  const layer = claudeRoutingLayer(claudeRegistry(home, [instance]), {
    [instanceId]: { driver: driverKind, enabled: true },
  });
  return Effect.gen(function* () {
    yield* clientLaunchMigration;
    yield* bindingMigration;
    const sql = yield* SqlClient.SqlClient;
    const digest = accountIdentityDigest(driverKind, "synthetic");
    yield* makeAccountBindingStore(sql, makeJonesTablePresence(sql)).commit(
      { instanceId, digest },
      [{ threadId: thread.id, payload: thread }],
    );
    const control = yield* RoutingControl.AccountRoutingControlService;
    const selection = yield* selectAutoAccount({
      projectId,
      modelSelection,
      runtimeMode: thread.runtimeMode,
    }).pipe(Effect.result);
    const preview = yield* control.preview({ projectId, family: "claudeAgent", model });
    const advisory = yield* control.advisory(thread);
    return { selection, preview, advisory, digest };
  }).pipe(Effect.provide(layer));
};

/** Exercise the production decision and error mapping with a single blocking phase. */
export const stalledClaudeRouting = (root: string, model: string, now: number) => {
  const { driver, layer } = claudeLaunchFixture(root, model, () => ({
    status: "blocked",
    resetsAt: now + 3_600_000,
  }));
  return Layer.merge(
    layer,
    Layer.effect(
      RoutingPolicyStore,
      Effect.gen(function* () {
        const store = yield* RoutingPolicyStore;
        yield* store.save(
          {
            family: driver,
            schemaVersion: 1,
            agentPins: "honor",
            exclude: [],
            rules: [
              {
                id: "hold",
                label: "Hold",
                enabled: true,
                onComplete: "hold",
                phases: [
                  {
                    id: "one",
                    strategy: "ordered",
                    drainTo: "normal",
                    until: "allHitWeeklyZero",
                    whenStalled: "wait",
                    accounts: [accountIdentityDigest(driver, "fixture")],
                  },
                ],
              },
            ],
          },
          0,
          now,
        );
        return store;
      }),
    ).pipe(Layer.provide(policyLayer)),
  );
};

/** The person behind every synthetic fleet account. */
export const fleetOwner = {
  email: "synthetic@example.invalid",
  organization: "Synthetic Organization",
  workspaceId: "fleet-org",
  model: "claude-sonnet-4-6",
} as const;

/**
 * A fleet host in a temporary home: launcher, receiver and binding, and no local account record.
 * The launcher answers as a setup token does, without an email or plan usage.
 * Callers must declare `vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true })`.
 */
export const claudeFleetHost = Effect.fn("claudeFleetHost")(function* (
  options: { readonly alias?: string; readonly hostname?: string; readonly role?: string } = {},
) {
  const { alias = "umich", hostname = "synthetic-fleet-host", role = "node" } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const tooling = path.join(home, ".local", "share", "host-tooling");
  const bin = path.join(tooling, "auth-fleet", "bin");
  const configDir = path.join(home, ".claude-t3", alias);
  const accountConfigPath = path.join(configDir, ".claude.json");
  const binaryPath = path.join(bin, `claude-fleet-${alias}`);
  const nativeBinary = path.join(home, "claude-native");
  const receiver = path.join(bin, "auth-fleet-node");
  const binding = path.join(tooling, "runtime", "auth-fleet-binding.json");
  for (const directory of [bin, configDir, path.dirname(binding)])
    yield* fs.makeDirectory(directory, { recursive: true });
  for (const executable of [binaryPath, nativeBinary]) {
    yield* fs.writeFileString(executable, "#!/bin/sh\nprintf '2.1.500 (Claude Code)\\n'\n");
    yield* fs.chmod(executable, 0o700);
  }
  yield* fs.writeFileString(
    binding,
    toJson({
      schema: "host-tooling.auth-fleet-binding/v1",
      role,
      home,
      host_id: hostname,
      accounts: [
        {
          provider: "claude",
          alias,
          config_dir: configDir,
          metadata_path: accountConfigPath,
          native_cli: nativeBinary,
        },
      ],
    }),
  );
  yield* fs.chmod(binding, 0o600);
  const writeReceiver = (script: string) =>
    fs
      .writeFileString(receiver, `#!/bin/sh\n/bin/cat >/dev/null\n${script}\n`)
      .pipe(Effect.andThen(fs.chmod(receiver, 0o700)));
  const writeReceipt = (identity: string) =>
    writeReceiver(
      `printf '%s\\n' '${toJson({
        state: "inspected",
        access_current: true,
        verified: true,
        identity_evidence: "owner_attested",
        credential_mode: "long_lived_token",
        unresolved_operation: null,
        identity,
      })}'`,
    );
  yield* writeReceipt(claudeEmailDigest(fleetOwner.email));

  const state = {
    launcher: { tokenSource: "oauth_token", apiProvider: "firstParty" } as Record<string, string>,
    companionEmail: fleetOwner.email as string,
    companionPaid: false,
    /** What hangs, as on a busy host. Each hung call offers to `stalls`. */
    stalled: undefined as "receiver" | "initialize" | "settings" | "version" | undefined,
  };
  const stalls = yield* Queue.unbounded<void>();
  const answer = async <A>(call: "initialize" | "settings", value: A): Promise<A> => {
    if (state.stalled !== call) return value;
    Queue.offerUnsafe(stalls, undefined);
    return new Promise(() => {});
  };
  const hostSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawner = ChildProcessSpawner.make((command) =>
    command._tag === "StandardCommand" &&
    ((state.stalled === "receiver" && command.command === receiver) ||
      (state.stalled === "version" && command.args.includes("--version")))
      ? Queue.offer(stalls, undefined).pipe(Effect.andThen(Effect.never))
      : hostSpawner.spawn(command),
  );
  const reset = DateTime.formatIso(
    DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 3_600_000),
  );
  const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
    const native = options?.pathToClaudeCodeExecutable === nativeBinary;
    return {
      initializationResult: () =>
        answer("initialize", {
          account: native
            ? {
                email: state.companionEmail,
                organization: fleetOwner.organization,
                subscriptionType: "pro",
                tokenSource: "oauth",
                apiProvider: "firstParty",
              }
            : state.launcher,
          commands: [],
          models: [{ value: fleetOwner.model, displayName: "Sonnet", description: "" }],
        }),
      getSettings: () => answer("settings", { effective: {}, sources: [] }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () =>
        native
          ? {
              rate_limits_available: true,
              rate_limits: {
                five_hour: { utilization: 10, resets_at: reset },
                seven_day: { utilization: 20, resets_at: reset },
                extra_usage: { is_enabled: state.companionPaid },
              },
            }
          : { rate_limits_available: false, rate_limits: null },
    } as unknown as ReturnType<typeof ClaudeSdk.query>;
  });
  const resolveSettings = vi
    .spyOn(ClaudeSdk, "resolveSettings")
    .mockResolvedValue({ effective: {}, sources: [], provenance: {} });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      query.mockRestore();
      resolveSettings.mockRestore();
    }),
  );

  const settings = yield* decodeSettings({ binaryPath, homePath: configDir });
  const launch = {
    accountConfigPath,
    configDir,
    settings,
    environment: { HOME: home, PATH: "/usr/bin:/bin" } as NodeJS.ProcessEnv,
    cwd: home,
  };
  const onHost = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.Environment, { HOME: home }),
      Effect.provideService(HostProcess.Hostname, hostname),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const observe = (input: Partial<Parameters<typeof observeClaudeNativeAccount>[0]> = {}) =>
    observeClaudeNativeAccount({
      ...launch,
      customHome: true,
      catalog: BUNDLED_CLAUDE_MODEL_CATALOG,
      usageAccess: Effect.succeed(true),
      ...input,
    }).pipe(onHost, Effect.provideContext(services));
  const provider = launchProvider(fleetOwner.model);
  const instance = launchInstance(provider, provider.instanceId, (_cwd, _mode, _snapshot, paid) =>
    observe({ recordPaid: paid }),
  );
  return {
    launch,
    nativeBinary,
    state,
    stalls,
    query,
    onHost,
    observe,
    writeReceiver,
    writeReceipt,
    writeRecord: (record: string) => fs.writeFileString(accountConfigPath, record),
    /** What an ordinary sign-in in this account's directory leaves behind. */
    writeFullRecord: fs.writeFileString(
      accountConfigPath,
      toJson({
        oauthAccount: {
          organizationUuid: fleetOwner.workspaceId,
          organizationName: fleetOwner.organization,
          emailAddress: fleetOwner.email,
        },
      }),
    ),
    /** Provide it again with `local` to restart the server on the same database. */
    layer: claudeRoutingLayer(
      claudeRegistry(home, [instance]),
      { [provider.instanceId]: { driver: provider.driver, enabled: true } },
      path.join(home, "state.sqlite"),
    ),
  };
});
