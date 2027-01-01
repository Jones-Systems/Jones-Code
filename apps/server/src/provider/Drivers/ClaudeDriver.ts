import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import type * as Cause from "effect/Cause";
import * as Cache from "effect/Cache";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  applyUsageLimitsUpdate,
  usageCredentialKeys,
} from "@t3tools/provider-core/server/usageLimits";

import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import { registerFamilyAdapter } from "../../jones/accountRouting/accountObservation.ts";
import { observeClaudeNativeAccount } from "../../jones/accountRouting/claudeEvidence.ts";
import { classifyClaudeEvaluatorLaunchArgs } from "../../textGeneration/jones/claudeEvaluatorLaunch.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeProviderCapabilities,
  type ClaudeAdapterDriverEnv,
} from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { ProviderDriverError } from "../Errors.ts";
import { claudeUsageReader } from "./claudeUsage.ts";
import { makeClaudeAuthReadiness } from "../../jones/provider/claudeAuthReadiness.ts";
import { makeClaudeCompanionUsage } from "../../jones/provider/claudeCompanionUsage.ts";
import { claudeResetAccount } from "../../jones/provider/claudeResetAccount.ts";
import { showUnconfirmedResets } from "../../jones/provider/unconfirmedResets.ts";
import {
  captureClaudeUsageLogin,
  checkClaudeUsageLimits,
} from "../../jones/provider/claudeUsageProbe.ts";
import { makeClaudeFullCapabilitiesProbe } from "../../jones/provider/claudeUsageProbe.full.ts";
import { makeClaudeScopedLimitNames } from "../claudeUsageLimits.ts";
import * as ClaudeResetCredits from "../claudeResetCredits.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import {
  checkClaudeProviderStatus,
  makePendingClaudeProvider,
  probeClaudeCapabilities,
  readClaudeLaunchArgProbeSettings,
  probeClaudeWorkspaceSnapshot,
  type ClaudeCapabilitiesProbe,
} from "../ClaudeProvider.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import {
  resolveClaudeModelCatalog,
  scopeClaudeUpgradeMessageToChannel,
} from "../ClaudeModelCatalog.ts";
import {
  makeClaudeCodeModelRoutes,
  resolveClaudeModelSettingsKey,
} from "../ClaudeCodeModelRoutes.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { enrichProviderSnapshotWithVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  readClaudeProjectOAuthToken,
  resolveClaudeHomePath,
  resolveClaudeUserHome,
} from "./ClaudeHome.ts";
import { makeClaudeAuth } from "../ClaudeAuth.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeClaudeMaintenanceResolution } from "./ClaudeMaintenance.ts";
import {
  claudeLaunchArgSettingsScope,
  claudeSettingSources,
  readClaudeLaunchArgSettings,
  readClaudeSettingsEnv,
} from "./ClaudeSkills.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
export type ClaudeDriverEnv =
  | ClaudeAdapterDriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig;

export const ClaudeDriver: ProviderDriver<ClaudeSettings, ClaudeDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Claude",
    supportsMultipleInstances: true,
  },
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => decodeClaudeSettings({}),
  usage: claudeUsageReader,
  create: Effect.fn("ClaudeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    usageAccess = Effect.succeed(false),
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    // The server cwd is $HOME in packaged desktop builds, and `claude`
    // wrappers that scope themselves to their cwd refuse to run there.
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
    const catalogService = yield* ModelCatalog.ModelCatalog;
    const modelCatalog = catalogService
      .current(DRIVER_KIND)
      .pipe(Effect.map(resolveClaudeModelCatalog));
    const processEnv = yield* mergeClaudeProcessEnvironment(config, environment, process.env);
    const providerHome = yield* resolveClaudeUserHome(processEnv);
    const fallbackContinuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, providerHome),
    } satisfies ClaudeSettings;
    const resolveMaintenance = yield* makeClaudeMaintenanceResolution({
      binaryPath: effectiveConfig.binaryPath,
      env: processEnv,
      npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const continuationGroupKey = yield* makeClaudeContinuationGroupKey(effectiveConfig, processEnv);
    const configDir = yield* resolveClaudeHomePath(effectiveConfig, processEnv);
    const platform = yield* HostProcess.Platform;
    const savedLoginKey = platform === "darwin" ? configDir : continuationGroupKey;
    const accountConfigPath = yield* ClaudeResetCredits.claudeAccountConfigPath(
      effectiveConfig.homePath.trim() || processEnv.CLAUDE_CONFIG_DIR?.trim()
        ? configDir
        : undefined,
    ).pipe(Effect.provideService(HostProcess.HomeDirectory, providerHome));
    const stampInstanceIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey,
    });
    // The vendor install script puts `claude` where the default binary path finds it.
    const canInstall = ["", "claude"].includes(config.binaryPath.trim());
    const supportsRemoteRequestEvaluation =
      classifyClaudeEvaluatorLaunchArgs(effectiveConfig).qualified;
    const stampIdentity = (provider: Parameters<typeof stampInstanceIdentity>[0]) => ({
      ...stampInstanceIdentity({
        ...provider,
        supportsRemoteRequestEvaluation,
      }),
      setup: { canAuthenticate: true, canInstall },
    });

    const scopedLimitNames = yield* makeClaudeScopedLimitNames;
    // The SDK's user source is the host's home, not a custom one; same rule as the adapter.
    const customHome =
      effectiveConfig.homePath.trim().length > 0 ||
      processEnv.CLAUDE_CONFIG_DIR !== (yield* HostProcess.Environment).CLAUDE_CONFIG_DIR;
    // Only a successful probe records routes, so a failed one never sends turns back to slugs
    // the backend rejects.
    const modelRoutes = yield* makeClaudeCodeModelRoutes(
      (cwd) =>
        resolveClaudeModelSettingsKey(
          customHome ? ["project", "local"] : ["user", "project", "local"],
          cwd,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      stateDir,
    );
    // Retain reports until the registry subscribes; end its listener on teardown.
    const workspaceRescans = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(workspaceRescans));
    // The snapshot is built after the adapter that reports to it, so the recheck binds late.
    let recheckAfterAuthChange: Effect.Effect<void> = Effect.void;
    const authReadiness = yield* makeClaudeAuthReadiness({
      recheck: Effect.suspend(() => recheckAfterAuthChange),
    });
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      hasNeedsOwnTurn: true,
      hasReadSteers: true,
      // A restart drops the state of stdio MCP servers, and can miss the prompt cache behind a
      // gateway. A running Claude follows external logins itself, so nothing invalidates it.
      viewedIdlePolicy: () => ({ timeoutMs: 8 * 60 * 1000, invalidated: Effect.never }),
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("../../orchestration-v2/Adapters/ClaudeAdapter.ts"),
      create: ({ createClaudeAdapter }) =>
        createClaudeAdapter(
          {
            instanceId,
            displayName,
            accentColor,
            environment,
            enabled,
            usageAccess,
            config,
          },
          {
            scopedLimitNames,
            authReadiness,
            // Untraced: each live usage tick already runs inside the query's message handler.
            onUsageLimits: Effect.fnUntraced(function* (update, cwd, isCurrent) {
              const key = cwd ? yield* workspaceTokenKey(cwd) : undefined;
              if (!(yield* isCurrent(key))) return;
              if (key) {
                const scoped = yield* Cache.get(workspaceLimits, key);
                yield* Ref.update(scoped, (previous) =>
                  applyUsageLimitsUpdate({ previous, update, checkedAt: update.checkedAt }),
                );
                return;
              }
              const current = yield* snapshot.getSnapshot;
              if (!(yield* isCurrent(usageCredentialKeys.get(current.auth) ?? null))) return;
              yield* snapshot.applyUsageLimits(update);
            }),
            captureUsageLogin: (launchToken) =>
              tokenHash(
                launchToken === undefined ? undefined : { CLAUDE_CODE_OAUTH_TOKEN: launchToken },
              ).pipe(
                Effect.flatMap((launchHash) =>
                  captureClaudeUsageLogin({
                    launchHash,
                    currentHash: readOauthTokenHash,
                    savedLoginKey,
                    auth: snapshot.getSnapshot.pipe(Effect.map((provider) => provider.auth)),
                  }),
                ),
              ),
            onSessionInit: (cwd) => Queue.offer(workspaceRescans, cwd).pipe(Effect.asVoid),
            modelCatalog,
            routeModelCatalog: modelRoutes.route,
          },
        ),
    });
    const textGeneration = yield* makeClaudeTextGeneration(
      effectiveConfig,
      processEnv,
      modelCatalog,
      modelRoutes.route,
    );

    const digest = yield* Digest.Digest;
    // Untraced: readClaudeSettingsEnv already traces the lookup. Keep credentials out of spans.
    const tokenHash = Effect.fnUntraced(
      function* (launchArgEnv: unknown) {
        const settingsEnv = yield* readClaudeSettingsEnv(
          effectiveConfig,
          undefined,
          processEnv,
          launchArgEnv,
        );
        const settingsToken = settingsEnv.CLAUDE_CODE_OAUTH_TOKEN;
        const token = (
          typeof settingsToken === "string" ? settingsToken : processEnv.CLAUDE_CODE_OAUTH_TOKEN
        )?.trim();
        return token
          ? yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(token))
          : undefined;
      },
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    // Claude Code lets a token in its settings replace the process one, and the settings can change
    // while the server runs. Compare the query's launch token with the current settings on a report.
    const settingsScope = yield* claudeLaunchArgSettingsScope(effectiveConfig);
    const settingSources = claudeSettingSources(effectiveConfig.launchArgs);
    const launchSettings = (cwd: string | null) =>
      readClaudeLaunchArgSettings({
        settings: effectiveConfig,
        cwd,
        fileSystem,
        path,
      }).pipe(Effect.orElseSucceed(() => undefined));
    const readOauthTokenHash = Effect.gen(function* () {
      if (!effectiveConfig.enabled) return undefined;
      const settings = settingsScope === "instance" ? yield* launchSettings(null) : undefined;
      return yield* tokenHash(settings?.env);
    });
    const workspaceTokenKey = Effect.fn("ClaudeDriver.workspaceTokenKey")(function* (cwd: string) {
      if (!effectiveConfig.enabled) return undefined;
      const settings = settingsScope ? yield* launchSettings(cwd) : undefined;
      const launchToken = settings?.env?.CLAUDE_CODE_OAUTH_TOKEN;
      if (typeof launchToken === "string" && settingsScope === "instance") return undefined;
      const token =
        typeof launchToken === "string"
          ? launchToken
          : yield* readClaudeProjectOAuthToken(cwd, fileSystem, path, settingSources);
      if (token === undefined) return undefined;
      const hash = yield* tokenHash({ CLAUDE_CODE_OAUTH_TOKEN: token });
      if (hash) return `token:${hash}`;
      // An empty override clears the instance token. Keep the saved login's reports off that token.
      return (yield* readOauthTokenHash) ? savedLoginKey : undefined;
    });
    // A project token's streamed windows cannot be published as the machine login's limits.
    const workspaceLimits = yield* Cache.make({
      capacity: 64,
      lookup: (_key: string) => Ref.make<ServerProvider["usageLimits"]>(undefined),
    });
    const workspaceUsage = Effect.fn("ClaudeDriver.workspaceUsage")(function* (cwd: string) {
      const key = yield* workspaceTokenKey(cwd);
      if (!key) return undefined;
      return { key, usageLimits: yield* Ref.get(yield* Cache.get(workspaceLimits, key)) };
    });
    // The probe must use the same launch settings as the credential recorded on its result.
    const readProbeCredential = Effect.gen(function* () {
      if (!effectiveConfig.enabled) return { key: undefined, launch: undefined };
      const launch = yield* readClaudeLaunchArgProbeSettings(effectiveConfig, stateDir);
      const hash = yield* tokenHash(launch.authEnv);
      return { key: hash ? `token:${hash}` : undefined, launch };
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    let credential = yield* readProbeCredential;
    const stampCredential = (provider: ServerProvider) => {
      if (credential.key) usageCredentialKeys.set(provider.auth, credential.key);
      return provider;
    };
    // The probe's inputs run on the driver's own services, so the probe asks for none.
    const withProbeServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );

    const companionUsage = yield* makeClaudeCompanionUsage({
      settings: effectiveConfig,
      environment: processEnv,
      cwd: stateDir,
      configDir,
      usageAccess,
    });
    const probeIdentity = {
      readCompanionUsage: (capabilities: ClaudeCapabilitiesProbe) =>
        withProbeServices(companionUsage(capabilities)),
      oauthTokenOverridesSavedSignIn: [
        processEnv.CLAUDE_CODE_OAUTH_TOKEN,
        processEnv.CLAUDE_CODE_OAUTH_TOKEN_FILE,
        processEnv.CLAUDE_CODE_OAUTH_TOKEN_FD,
      ].some((value) => Boolean(value?.trim())),
      usageAccess,
      // Recheck access each time before reading Claude's saved sign-in.
      readOrganizationId: withProbeServices(
        usageAccess.pipe(
          Effect.flatMap((allowed) =>
            allowed
              ? ClaudeResetCredits.readClaudeOrganizationId(accountConfigPath)
              : Effect.undefined,
          ),
        ),
      ),
      readResetCredits: (version: string) =>
        withProbeServices(ClaudeResetCredits.readClaudeResetCredits(configDir, version)),
    };
    const fullProbe = yield* makeClaudeFullCapabilitiesProbe({
      ...probeIdentity,
      cacheKey: yield* makeClaudeCapabilitiesCacheKey(effectiveConfig, stateDir, processEnv),
      probeCapabilities: Effect.suspend(() =>
        withProbeServices(
          probeClaudeCapabilities(
            effectiveConfig,
            processEnv,
            stateDir,
            true,
            undefined,
            credential.launch,
          ),
        ),
      ),
      prepareModelRoutes: modelRoutes.prepareRecord,
      recordLimitNames: (names) => Ref.set(scopedLimitNames, names),
    });
    const checkProvider = Effect.addFinalizer(() => modelRoutes.settle).pipe(
      Effect.andThen(readProbeCredential),
      Effect.tap(
        Effect.fnUntraced(function* (next) {
          if (next.key !== credential.key) yield* fullProbe.discardAccountCaches;
          credential = next;
        }),
      ),
      Effect.andThen(catalogService.refreshInBackground),
      Effect.andThen(
        Effect.all([modelCatalog, authReadiness.prepareProbe]).pipe(
          Effect.flatMap(([catalog, authProbe]) =>
            fullProbe.check(authProbe.needsFreshCapabilities, (probe) =>
              checkClaudeProviderStatus(
                effectiveConfig,
                () => probe.capabilities,
                processEnv,
                stateDir,
                catalog,
                probe.captureLimitNames,
                probe.resetCredits,
                authProbe.activeFailure,
              ),
            ),
          ),
          Effect.map(
            (result) =>
              result && { ...result, snapshot: stampCredential(stampIdentity(result.snapshot)) },
          ),
        ),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    let readCurrentSnapshot: Effect.Effect<ServerProvider | undefined> = Effect.undefined;
    const checkUsageLimits = Effect.gen(function* () {
      const reading = yield* readProbeCredential;
      const current = yield* readCurrentSnapshot;
      if (!current || reading.key !== usageCredentialKeys.get(current.auth)) {
        yield* recheckAfterAuthChange;
        return undefined;
      }
      return yield* checkClaudeUsageLimits({
        ...probeIdentity,
        enabled: effectiveConfig.enabled,
        readCurrentSnapshot: Effect.suspend(() => readCurrentSnapshot),
        // Called per run: each probe gets its own abort controller.
        probeCapabilities: Effect.suspend(() =>
          withProbeServices(
            probeClaudeCapabilities(
              effectiveConfig,
              processEnv,
              stateDir,
              "usageOnly",
              undefined,
              reading.launch,
            ),
          ),
        ),
        recordLimitNames: (names) => Ref.set(scopedLimitNames, names),
        discardAccountCaches: fullProbe.discardAccountCaches,
      });
    });

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const managed = yield* makeManagedServerProvider<ProviderSnapshotSettings<ClaudeSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        modelCatalog.pipe(
          Effect.flatMap((catalog) => makePendingClaudeProvider(settings.provider, catalog)),
          Effect.map(stampIdentity),
          Effect.map(stampCredential),
        ),
      checkProvider,
      checkUsageLimits,
      invalidateUsageCache: fullProbe.invalidate,
      awaitEnrichmentOnRefresh: true,
      // Counted from creation, the first check would land before the startup usage reading expires.
      delayFirstInterval: true,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.zipWith(modelCatalog, (enrichedSnapshot, catalog) =>
            scopeClaudeUpgradeMessageToChannel(catalog, enrichedSnapshot),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Claude snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    readCurrentSnapshot = managed.getSnapshot;
    const resetRecords = { provider: "Claude" as const, stateDir, holder: instanceId };
    const snapshot = yield* withProbeServices(
      showUnconfirmedResets(managed, resetCreditCoordinator.resets, resetRecords),
    );
    recheckAfterAuthChange = fullProbe.invalidate.pipe(
      Effect.andThen(snapshot.refresh),
      Effect.asVoid,
    );

    const auth = yield* makeClaudeAuth({
      instanceId,
      credentialKey: continuationGroupKey,
      binaryPath: effectiveConfig.binaryPath,
      environment: yield* makeClaudeEnvironment(effectiveConfig, processEnv),
      onChanged: fullProbe.invalidate.pipe(Effect.andThen(snapshot.refresh), Effect.ignore),
    });

    const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = (
      creditId,
      binding,
    ) =>
      resetCreditCoordinator.resets
        .use({
          ...resetRecords,
          account: withProbeServices(
            claudeResetAccount({ configDir, accountConfigPath, shown: managed.getSnapshot }),
          ),
          usageAccess,
          requested: creditId,
          binding,
          refresh: (outcome) =>
            ResetCreditCoordinator.refreshAfterRedemption({
              outcome,
              getSnapshot: snapshot.getSnapshot,
              refresh: fullProbe.invalidate.pipe(Effect.andThen(snapshot.refresh)),
            }),
        })
        .pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.mapError(
            (cause) =>
              new ProviderDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail:
                  cause._tag === "PlatformError"
                    ? "Claude could not redeem the reset."
                    : cause.message,
                cause,
              }),
          ),
        );

    registerFamilyAdapter(orchestrationAdapter, {
      driverKind: DRIVER_KIND,
      requiresPaidSafety: true,
      allowUnknownInRules: true,
      shortResetSessionDetour: true,
      observe: Effect.fn("ClaudeDriver.observeAccount")(
        function* (cwd, runtimeMode, _snapshot, recordPaid) {
          if (!(yield* usageAccess)) return "usageAccessOff" as const;
          if (runtimeMode === "auto" || runtimeMode === "full-access") {
            // Jones: loaded lazily, as runtimeModeLimitsForCwd does, to keep it off the startup path.
            const modes = yield* Effect.tryPromise({
              try: () => import("../../orchestration-v2/Adapters/ClaudeModeAvailability.ts"),
              catch: (cause) =>
                new ClaudeAgentSdkQueryRunnerError({ cause, method: "resolveSettings" }),
            }).pipe(
              Effect.flatMap(({ resolveClaudeModeAvailability }) =>
                resolveClaudeModeAvailability({
                  settings: effectiveConfig,
                  homePath: configDir,
                  customHome,
                  cwd,
                  fileSystem,
                  path,
                }),
              ),
              Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
              Effect.orElseSucceed(() => undefined),
            );
            if (!modes) return "probeError" as const;
            if (runtimeMode === "auto" ? modes.autoDisabled : modes.bypassDisabled)
              return "modeUnsupported" as const;
          }
          return yield* observeClaudeNativeAccount({
            usageAccess,
            cwd,
            recordPaid,
            configDir,
            customHome,
            settings: effectiveConfig,
            environment: processEnv,
            catalog: yield* modelCatalog,
          });
        },
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    });
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity: {
        ...fallbackContinuationIdentity,
        continuationKey: continuationGroupKey,
      },
      // Claude Code prefers a token to the directory's login, so its limits belong to the token.
      // macOS keys logins by the literal config directory, even across symlinks.
      usageLimitKeyForCwd: workspaceUsage,
      usageLimitKey: readOauthTokenHash.pipe(
        Effect.map((hash) =>
          hash
            ? { key: `token:${hash}`, isCredential: true }
            : platform === "darwin"
              ? { key: configDir }
              : undefined,
        ),
      ),
      displayName,
      accentColor,
      enabled,
      snapshot,
      invalidateCaches: fullProbe.invalidate,
      workspaceRescans: Stream.fromQueue(workspaceRescans),
      // Unreadable settings report no limit; the thread's own notice covers a refused mode.
      runtimeModeLimitsForCwd: (cwd: string) =>
        Effect.tryPromise({
          try: () => import("../../orchestration-v2/Adapters/ClaudeModeAvailability.ts"),
          catch: (cause) =>
            new ClaudeAgentSdkQueryRunnerError({ cause, method: "resolveSettings" }),
        }).pipe(
          Effect.flatMap(({ resolveClaudeModeAvailability }) =>
            resolveClaudeModeAvailability({
              settings: effectiveConfig,
              homePath: configDir,
              customHome,
              cwd,
              fileSystem,
              path,
            }),
          ),
          Effect.map((availability) =>
            availability.autoDisabledBy === undefined
              ? []
              : [{ mode: "auto" as const, reason: availability.autoDisabledBy }],
          ),
          Effect.orElseSucceed(() => []),
          Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
        ),
      snapshotForCwd: (cwd: string) =>
        snapshot.getSnapshot.pipe(
          Effect.flatMap((machineSnapshot) =>
            probeClaudeWorkspaceSnapshot(effectiveConfig, machineSnapshot, cwd, processEnv),
          ),
          Effect.zipWith(workspaceUsage(cwd), (project, scoped) =>
            scoped ? { ...project, usageLimits: scoped.usageLimits } : project,
          ),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      orchestrationAdapter,
      textGeneration,
      investigatesCheckout: true,
      consumeResetCredit,
      auth,
    } satisfies ProviderInstance;
  }),
};
