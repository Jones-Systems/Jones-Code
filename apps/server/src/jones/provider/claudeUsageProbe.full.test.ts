import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  checkClaudeProviderStatus,
  type ClaudeCapabilitiesProbe,
} from "../../provider/ClaudeProvider.ts";
import { makeClaudeCodeModelRoutes } from "../../provider/ClaudeCodeModelRoutes.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeCatalogApiModelId,
} from "../../provider/ClaudeModelCatalog.ts";
import {
  claudeUsageResponseToLimits,
  makeClaudeScopedLimitNames,
} from "../../provider/claudeUsageLimits.ts";
import { checkClaudeUsageLimits, type ClaudeCompanionUsage } from "./claudeUsageProbe.ts";
import { makeClaudeFullCapabilitiesProbe } from "./claudeUsageProbe.full.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped()),
  ).pipe(Layer.provide(NodeServices.layer)),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(0),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode("2.1.332\n")),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    ),
  ),
);

const measuredAt = "2026-06-10T00:00:00.000Z";
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const resetCredits = { availableCount: 2 };
const fixture = (account: "a" | "b"): ClaudeCapabilitiesProbe => ({
  email: `${account}@example.com`,
  subscriptionType: "pro",
  tokenSource: "oauth",
  apiKeySource: undefined,
  apiProvider: "firstParty",
  slashCommands: [{ name: `command-${account}`, description: "Probe-only command" }],
  models: [
    {
      value: `model-${account}`,
      displayName: "Probe-only model",
      description: "",
      resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    },
  ],
  usage: {
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 33, resets_at: "2026-06-10T05:00:00.000Z" },
      model_scoped: [{ display_name: `limit-${account}`, utilization: 12, resets_at: null }],
    },
  },
  usageCheckedAt: measuredAt,
});

const makeScenario = Effect.fnUntraced(function* (
  input: {
    readonly pauseAt?: "capabilities" | "credits";
    /** Pauses the organization read with this 1-based number while it is in flight. */
    readonly pauseAtOrganizationRead?: number;
    readonly apiKeySource?: string;
    readonly tokenSource?: string;
    readonly environmentToken?: boolean;
    readonly usageAccess?: boolean;
    readonly creditsAvailable?: boolean;
  } = {},
) {
  const home = yield* HostProcess.HomeDirectory;
  const settings = yield* decodeClaudeSettings({ homePath: home });
  const organization = yield* Ref.make<string | undefined>("org-a");
  const usageAccess = yield* Ref.make(input.usageAccess ?? true);
  const accountOverride = yield* Ref.make<"a" | "b" | undefined>(undefined);
  const organizationReads = yield* Ref.make(0);
  const creditReads = yield* Ref.make(0);
  const probes = yield* Ref.make(0);
  const routes = yield* makeClaudeCodeModelRoutes(() => Effect.succeed("fixture"), home);
  const scopedLimitNames = yield* makeClaudeScopedLimitNames;
  const driverKind = ProviderDriverKind.make("claudeAgent");
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const stamp = withInstanceIdentity({
    instanceId,
    driverKind,
    displayName: undefined,
    accentColor: undefined,
    continuationGroupKey: "fixture",
  });
  const routedModel = routes
    .route(BUNDLED_CLAUDE_MODEL_CATALOG, home)
    .pipe(
      Effect.map((catalog) =>
        resolveClaudeCatalogApiModelId(catalog, { instanceId, model: "claude-haiku-4-5" }),
      ),
    );
  const began = yield* Deferred.make<void>();
  const resume = yield* Deferred.make<void>();
  const pause = Deferred.succeed(began, undefined).pipe(Effect.andThen(Deferred.await(resume)));
  const identity = {
    usageAccess: Ref.get(usageAccess),
    oauthTokenOverridesSavedSignIn: input.environmentToken ?? false,
    // Like the driver, the saved sign-in is read only while usage access is allowed.
    readOrganizationId: Effect.gen(function* () {
      if (!(yield* Ref.get(usageAccess))) return undefined;
      const read = yield* Ref.updateAndGet(organizationReads, (count) => count + 1);
      if (read === input.pauseAtOrganizationRead) yield* pause;
      return yield* Ref.get(organization);
    }),
    readResetCredits: () =>
      Ref.getAndUpdate(creditReads, (count) => count + 1).pipe(
        Effect.flatMap((count) =>
          count === 0 && input.pauseAt === "credits" ? pause : Effect.void,
        ),
        Effect.as(input.creditsAvailable === false ? undefined : resetCredits),
      ),
  };
  const full = yield* makeClaudeFullCapabilitiesProbe({
    ...identity,
    cacheKey: "synthetic",
    probeCapabilities: Effect.gen(function* () {
      const count = yield* Ref.getAndUpdate(probes, (count) => count + 1);
      const account =
        (yield* Ref.get(accountOverride)) ??
        ((yield* Ref.get(organization)) === "org-b" ? "b" : "a");
      if (count === 0 && input.pauseAt === "capabilities") yield* pause;
      return {
        ...fixture(account),
        ...(input.apiKeySource === undefined ? {} : { apiKeySource: input.apiKeySource }),
        ...(input.tokenSource === undefined ? {} : { tokenSource: input.tokenSource }),
      };
    }),
    prepareModelRoutes: routes.prepareRecord,
    recordLimitNames: (names) => Ref.set(scopedLimitNames, names),
  });
  const probe = (forceFresh = false) =>
    full.check(forceFresh, (staged) =>
      checkClaudeProviderStatus(
        settings,
        () => staged.capabilities,
        { HOME: home, SHELL: "/usr/bin/true" },
        home,
        undefined,
        staged.captureLimitNames,
        staged.resetCredits,
      ).pipe(Effect.map(stamp)),
    );
  // Applies a probe the way the managed provider does: rechecked, then committed.
  const refresh = probe().pipe(
    Effect.flatMap((result) =>
      result === undefined
        ? Effect.undefined
        : result.accept.pipe(
            Effect.flatMap((accepted) =>
              accepted ? result.onCommit.pipe(Effect.as(result.snapshot)) : Effect.undefined,
            ),
          ),
    ),
    Effect.ensuring(routes.settle),
  );
  return {
    organization,
    usageAccess,
    accountOverride,
    organizationReads,
    creditReads,
    probes,
    routedModel,
    scopedLimitNames,
    began,
    resume,
    identity,
    probe,
    refresh,
    invalidate: full.invalidate,
    discardAccountCaches: full.discardAccountCaches,
    settleRoutes: routes.settle,
  };
});

/** A managed provider showing `initial`, whose only checks are the ones a test starts. */
const makeProvider = (input: {
  readonly initial: ServerProvider;
  readonly checkProvider?: Parameters<typeof makeManagedServerProvider>[0]["checkProvider"];
  readonly checkUsageLimits?: Parameters<typeof makeManagedServerProvider>[0]["checkUsageLimits"];
}) =>
  makeManagedServerProvider({
    resolveMaintenance: () =>
      Effect.succeed({
        provider: input.initial.driver,
        packageName: "@anthropic-ai/claude-code",
        update: null,
      }),
    getSettings: Effect.void,
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => Effect.succeed(input.initial),
    checkProvider: input.checkProvider ?? Effect.undefined,
    ...(input.checkUsageLimits ? { checkUsageLimits: input.checkUsageLimits } : {}),
    refreshOnInterval: false,
  }).pipe(
    Effect.provideService(
      ProviderHost.ProviderHost,
      ProviderHost.ProviderHost.of({
        compatibility: () => Effect.undefined,
        paths: {
          cwd: ".",
          baseDir: ".",
          stateDir: ".",
          providerStatusCacheDir: ".",
          attachmentsDir: ".",
        },
        settings: {
          get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: () => Effect.succeed(false),
        // The first check waits for server startup, which never finishes here.
        awaitServerReady: Effect.never,
        resolveAttachmentPath: () => null,
        credentials: () => Effect.die("unused"),
      }),
    ),
  );

describe("Claude full provider refresh", () => {
  it.effect.each([
    { pauseAt: "capabilities", creditsAvailable: true },
    { pauseAt: "credits", creditsAvailable: true },
    { pauseAt: "credits", creditsAvailable: false },
  ] as const)(
    "drops a sign-in switch during $pauseAt (credit response: $creditsAvailable)",
    (input) =>
      Effect.gen(function* () {
        const test = yield* makeScenario(input);
        const refresh = yield* test.refresh.pipe(Effect.forkChild);
        yield* Deferred.await(test.began);
        assert.isUndefined((yield* Ref.get(test.scopedLimitNames)).overageIncluded);
        yield* Ref.set(test.organization, "org-b");
        yield* Deferred.succeed(test.resume, undefined);
        assert.isUndefined(yield* Fiber.join(refresh));
        assert.isUndefined((yield* Ref.get(test.scopedLimitNames)).overageIncluded);
        assert.notStrictEqual(yield* test.routedModel, "model-a");
        assert.strictEqual(yield* Ref.get(test.creditReads), input.pauseAt === "credits" ? 1 : 0);

        const recovered = yield* test.refresh;
        assert.strictEqual(recovered?.auth.workspaceId, "org-b");
        assert.strictEqual(recovered?.auth.email, "b@example.com");
        assert.strictEqual(yield* Ref.get(test.probes), 2);
        assert.strictEqual(yield* test.routedModel, "model-b");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("caches stable OAuth capabilities but verifies reset credits on every check", () =>
    Effect.gen(function* () {
      const test = yield* makeScenario({ apiKeySource: "none" });
      const first = yield* test.refresh;
      const second = yield* test.refresh;
      assert.strictEqual(first?.auth.workspaceId, "org-a");
      assert.strictEqual(first?.usageLimits?.checkedAt, measuredAt);
      assert.deepStrictEqual(second?.usageLimits?.resetCredits, resetCredits);
      assert.strictEqual(yield* Ref.get(test.probes), 1);
      assert.strictEqual(yield* Ref.get(test.creditReads), 2);
      assert.strictEqual(yield* test.routedModel, "model-a");

      yield* Ref.set(test.organization, "org-b");
      const next = yield* test.refresh;
      assert.strictEqual(next?.auth.workspaceId, "org-b");
      assert.strictEqual(next?.auth.email, "b@example.com");
      assert.strictEqual(yield* Ref.get(test.probes), 2);
      assert.strictEqual(yield* test.routedModel, "model-b");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { auth: "API key from the SDK", apiKeySource: "environment" },
    { auth: "API key token source", tokenSource: "ANTHROPIC_API_KEY", apiKeySource: "none" },
    { auth: "environment OAuth token", environmentToken: true },
    { auth: "environment OAuth token reported by the SDK", tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" },
    { auth: "saved OAuth with usage access disabled", usageAccess: false },
  ])("leaves the saved organization and credits out for $auth", (input) =>
    Effect.gen(function* () {
      const test = yield* makeScenario({ ...input, pauseAt: "capabilities" });
      const refresh = yield* test.refresh.pipe(Effect.forkChild);
      yield* Deferred.await(test.began);
      yield* Ref.set(test.organization, "org-b");
      yield* Deferred.succeed(test.resume, undefined);
      const snapshot = yield* Fiber.join(refresh);
      assert.strictEqual(snapshot?.auth.email, "a@example.com");
      assert.isUndefined(snapshot?.auth.workspaceId);
      assert.isUndefined(snapshot?.usageLimits?.resetCredits);
      assert.strictEqual(yield* Ref.get(test.creditReads), 0);
      if (input.usageAccess === false)
        assert.strictEqual(yield* Ref.get(test.organizationReads), 0);
      assert.strictEqual(yield* test.routedModel, "model-a");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not attach reset credits when both organization reads are missing", () =>
    Effect.gen(function* () {
      const test = yield* makeScenario();
      yield* Ref.set(test.organization, undefined);
      const snapshot = yield* test.refresh;
      assert.isUndefined(snapshot?.auth.workspaceId);
      assert.isUndefined(snapshot?.usageLimits?.resetCredits);
      assert.strictEqual(snapshot?.usageLimits?.windows[0]?.usedPercent, 33);
      assert.strictEqual(yield* Ref.get(test.creditReads), 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "discards staged full probe writes when usage verifies a different account in the same org",
    () =>
      Effect.gen(function* () {
        const test = yield* makeScenario();
        const probeServices =
          yield* Effect.context<Effect.Services<ReturnType<typeof test.probe>>>();
        const first = yield* test.probe();
        assert.isDefined(first);
        const staged = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const b = fixture("b");
        assert.isDefined(b.usage);
        const { limits, names } = claudeUsageResponseToLimits({
          response: b.usage,
          checkedAt: measuredAt,
        });
        const provider = yield* makeProvider({
          initial: first.snapshot,
          checkProvider: Effect.gen(function* () {
            yield* Effect.addFinalizer(() => test.settleRoutes);
            const result = yield* test
              .probe((yield* Ref.get(test.accountOverride)) === undefined)
              .pipe(Effect.provideContext(probeServices));
            yield* Deferred.succeed(staged, undefined);
            yield* Deferred.await(resume);
            return result;
          }),
          checkUsageLimits: Effect.succeed({
            auth: { email: b.email, workspaceId: first.snapshot.auth.workspaceId },
            usageLimits: limits,
            onCommit: Ref.set(test.scopedLimitNames, names),
          }),
        });
        const stale = yield* provider.refresh.pipe(Effect.forkChild);
        yield* Deferred.await(staged);
        yield* provider.refreshUsage!();
        const published = yield* provider.getSnapshot;
        assert.strictEqual(published.auth.email, b.email);
        assert.strictEqual(published.auth.workspaceId, first.snapshot.auth.workspaceId);
        assert.strictEqual((yield* Ref.get(test.scopedLimitNames)).overageIncluded, "limit-b");
        yield* Deferred.succeed(resume, undefined);
        assert.strictEqual(yield* Fiber.join(stale), published);
        assert.notStrictEqual(yield* test.routedModel, "model-a");
        assert.strictEqual((yield* Ref.get(test.scopedLimitNames)).overageIncluded, "limit-b");

        yield* Ref.set(test.accountOverride, "b");
        const recovered = yield* provider.refresh;
        assert.strictEqual(recovered.auth.email, b.email);
        assert.strictEqual(yield* Ref.get(test.probes), 3);
        assert.strictEqual(yield* test.routedModel, "model-b");
        assert.strictEqual((yield* Ref.get(test.scopedLimitNames)).overageIncluded, "limit-b");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { change: "cache invalidation" },
    { change: "usage access revocation" },
    { change: "sign-in switch" },
  ] as const)("publishes nothing a staged full check verified before a $change", ({ change }) =>
    Effect.gen(function* () {
      const test = yield* makeScenario();
      const probeServices = yield* Effect.context<Effect.Services<ReturnType<typeof test.probe>>>();
      const first = yield* test.refresh;
      assert.isDefined(first);
      assert.deepStrictEqual(first.usageLimits?.resetCredits, resetCredits);
      assert.strictEqual(yield* test.routedModel, "model-a");
      const staged = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const provider = yield* makeProvider({
        initial: first,
        checkProvider: Effect.gen(function* () {
          yield* Effect.addFinalizer(() => test.settleRoutes);
          const result = yield* test.probe().pipe(Effect.provideContext(probeServices));
          yield* Deferred.succeed(staged, undefined);
          yield* Deferred.await(resume);
          return result;
        }),
      });

      // Account b signs in and is verified; the check waits to commit.
      yield* Ref.set(test.organization, "org-b");
      const refresh = yield* provider.refresh.pipe(Effect.forkChild);
      yield* Deferred.await(staged);
      if (change === "cache invalidation") yield* test.invalidate;
      if (change === "usage access revocation") yield* Ref.set(test.usageAccess, false);
      if (change === "sign-in switch") yield* Ref.set(test.organization, "org-c");
      yield* Deferred.succeed(resume, undefined);

      assert.strictEqual(yield* Fiber.join(refresh), first);
      assert.strictEqual(yield* provider.getSnapshot, first);
      assert.strictEqual(yield* test.routedModel, "model-a");
      assert.strictEqual((yield* Ref.get(test.scopedLimitNames)).overageIncluded, "limit-a");
      // Nor was b cached: with b signed in again, the next check probes instead of reusing it.
      yield* Ref.set(test.usageAccess, true);
      yield* Ref.set(test.organization, "org-b");
      const probes = yield* Ref.get(test.probes);
      yield* test.probe();
      assert.strictEqual(yield* Ref.get(test.probes), probes + 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("publishes no saved sign-in when usage access is revoked during the last read", () =>
    Effect.gen(function* () {
      // Reads: before the probe, after it, around the reset credits, and the final recheck.
      const test = yield* makeScenario({ pauseAtOrganizationRead: 5 });
      const check = yield* test.probe().pipe(Effect.forkChild);
      yield* Deferred.await(test.began);
      assert.strictEqual(yield* Ref.get(test.creditReads), 1);
      yield* Ref.set(test.usageAccess, false);
      yield* Deferred.succeed(test.resume, undefined);

      assert.isUndefined(yield* Fiber.join(check));
      assert.strictEqual(yield* Ref.get(test.organizationReads), 5);
      yield* test.settleRoutes;
      assert.notStrictEqual(yield* test.routedModel, "model-a");
      assert.isUndefined((yield* Ref.get(test.scopedLimitNames)).overageIncluded);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("drops the previous organization when a failed usage probe sees another one", () =>
    Effect.gen(function* () {
      const test = yield* makeScenario();
      const first = yield* test.refresh;
      assert.isDefined(first);
      assert.strictEqual(first.auth.workspaceId, "org-a");
      assert.deepStrictEqual(first.usageLimits?.resetCredits, resetCredits);
      assert.isNotEmpty(first.usageLimits?.windows ?? []);
      let readCurrentSnapshot: Effect.Effect<ServerProvider | undefined> = Effect.undefined;
      const provider = yield* makeProvider({
        initial: first,
        checkUsageLimits: checkClaudeUsageLimits({
          ...test.identity,
          enabled: true,
          readCurrentSnapshot: Effect.suspend(() => readCurrentSnapshot),
          probeCapabilities: Effect.fail("offline"),
          recordLimitNames: (names) => Ref.set(test.scopedLimitNames, names),
          discardAccountCaches: test.discardAccountCaches,
        }),
      });
      readCurrentSnapshot = provider.getSnapshot;

      yield* Ref.set(test.organization, "org-b");
      yield* provider.refreshUsage!();
      const published = yield* provider.getSnapshot;
      assert.strictEqual(published.auth.workspaceId, "org-b");
      assert.isUndefined(published.auth.email);
      assert.strictEqual(published.usageLimits?.unavailable?.reason, "probeFailed");
      assert.deepStrictEqual(published.usageLimits?.windows, []);
      assert.isUndefined(published.usageLimits?.resetCredits);
      // The cached capabilities described org-a, so they are gone even if org-a returns.
      yield* Ref.set(test.organization, "org-a");
      const probes = yield* Ref.get(test.probes);
      yield* test.probe();
      assert.strictEqual(yield* Ref.get(test.probes), probes + 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a companion's bars through a failed read, but not for another account", () =>
    Effect.gen(function* () {
      const test = yield* makeScenario();
      const first = yield* test.refresh;
      assert.isDefined(first);
      const { usageLimits: _limits, ...rest } = first;
      const initial: ServerProvider = { ...rest, auth: { status: "authenticated" } };
      const { usage, ...signIn } = fixture("a");
      const setupToken: ClaudeCapabilitiesProbe = {
        ...signIn,
        email: undefined,
        subscriptionType: undefined,
        tokenSource: "CLAUDE_CODE_OAUTH_TOKEN",
        usage: { rate_limits_available: false, rate_limits: null },
      };
      const good: ClaudeCompanionUsage = {
        usageScope: "a",
        usage: usage!,
        usageCheckedAt: measuredAt,
      };
      const companion = yield* Ref.make<ClaudeCompanionUsage>(good);
      const lane = {
        ...test.identity,
        readCompanionUsage: () => Ref.get(companion),
        probeCapabilities: Effect.succeed(setupToken),
        recordLimitNames: () => Effect.void,
      };
      const full = yield* makeClaudeFullCapabilitiesProbe({
        ...lane,
        cacheKey: "companion",
        prepareModelRoutes: () => Effect.succeed(Effect.void),
      });
      const provider = yield* makeProvider({
        initial,
        checkProvider: full.check(false, (probe) =>
          probe.capabilities.pipe(
            Effect.orDie,
            Effect.map((capabilities) => ({
              ...initial,
              usageLimits: capabilities?.usage
                ? claudeUsageResponseToLimits({
                    response: capabilities.usage,
                    checkedAt: measuredAt,
                  }).limits
                : makeUnavailableUsageLimits({ checkedAt: measuredAt, reason: "probeFailed" }),
            })),
          ),
        ),
        checkUsageLimits: checkClaudeUsageLimits({
          ...lane,
          enabled: true,
          readCurrentSnapshot: Effect.succeed(initial),
          discardAccountCaches: full.discardAccountCaches,
        }),
      });
      const barsAfter = Effect.fnUntraced(function* (
        run: Effect.Effect<unknown>,
        reading: ClaudeCompanionUsage,
      ) {
        yield* Ref.set(companion, reading);
        yield* run;
        return (yield* provider.getSnapshot).usageLimits?.windows.length;
      });
      for (const run of [provider.refreshUsage!().pipe(Effect.orDie), provider.refresh]) {
        assert.strictEqual(yield* barsAfter(run, good), 2);
        assert.strictEqual(
          yield* barsAfter(run, { usageScope: "a", unavailable: { reason: "probeFailed" } }),
          2,
        );
        assert.strictEqual(
          yield* barsAfter(run, { usageScope: null, unavailable: { reason: "unsupported" } }),
          0,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
