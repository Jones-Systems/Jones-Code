import { resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import { resolveClaudeLaunchOptions } from "../provider/claudeLaunchOptions.ts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  checkClaudeProviderStatus,
  CLAUDE_VERSION_CHECK_TIMED_OUT,
  parseClaudeEffortCapSources,
  probeClaudeCapabilities,
  type ClaudeCapabilitiesProbe,
} from "../../provider/ClaudeProvider.ts";
import {
  capClaudeCatalogEffort,
  normalizeClaudeCatalogEffort,
  resolveClaudeReportedModelSlug,
  type ClaudeModelCatalog,
} from "../../provider/ClaudeModelCatalog.ts";
import { windowLimitsModel } from "@t3tools/shared/usageLimits";
import {
  claudeLocalSettingsDirectory,
  resolveClaudeAccountFiles,
} from "../../provider/Drivers/ClaudeHome.ts";
import { classifyClaudeEvaluatorLaunchArgs } from "../../textGeneration/jones/claudeEvaluatorLaunch.ts";
import {
  claudeAllowance,
  currentObservation,
  admitsPaidSafety,
  isReportedUsagePercent,
  paidSafety,
  readRoutingEvidence,
  withRoutingEvidence,
  type AllowanceWindow,
  type AccountAllowance,
  type ObservedPaidSafety,
} from "./policy.ts";

import {
  billingAnswers,
  withoutAnswer,
  type LiveBilling,
  type ReportedBillingByAccount,
} from "./claudeBilling.ts";
import { matchingLimit, reconciledLimits, transientLimits } from "./reactiveAccountLimits.ts";
import type { RoutingPolicyStore } from "./routingPolicyStore.ts";
import { timestamp as routingTimestamp } from "./routingPolicy.ts";
import { accountIdentityDigest } from "./accountBinding.ts";
import type { PaidUsageEvidence } from "./accountObservation.ts";
import {
  currentKey,
  earlierKeys,
  linkAccounts,
  relink,
  spreadBlocks,
  type AccountLink,
  type AccountLinks,
  type makeAccountLinkStore,
} from "./accountLinks.ts";
import {
  claudeEmailDigest,
  claudeFleetLauncherAlias,
  claudeReceiptIdentity,
  readClaudeFleetIdentity,
} from "./claudeFleetIdentity.ts";

const SUBSCRIPTION_TYPES = new Set([
  "pro",
  "max",
  "maxplan",
  "max5",
  "max20",
  "team",
  "enterprise",
  "free",
  "claudeprosubscription",
  "claudemaxsubscription",
  "claudemax5xsubscription",
  "claudemax20xsubscription",
  "claudeteamsubscription",
  "claudeenterprisesubscription",
  "claudefreesubscription",
]);

type ClaudeSubscriptionAccount = Partial<
  Pick<
    ClaudeCapabilitiesProbe,
    "email" | "organization" | "apiProvider" | "tokenSource" | "apiKeySource" | "subscriptionType"
  >
>;

export function hasClaudeSubscription(probe: ClaudeSubscriptionAccount): boolean {
  const token = probe.tokenSource?.toLowerCase().replace(/[.\s_-]+/g, "");
  return (
    !!probe.email?.trim() &&
    !!probe.organization?.trim() &&
    (probe.apiProvider === "firstParty" || probe.apiProvider === undefined) &&
    (token === "oauth" || token === "claudeai") &&
    (!probe.apiKeySource || probe.apiKeySource === "none") &&
    SUBSCRIPTION_TYPES.has(probe.subscriptionType?.toLowerCase().replace(/[\s_-]+/g, "") ?? "")
  );
}

export function claudeAutoAccountIdentity(
  workspaceId: string | null | undefined,
  email: string | null | undefined,
  organizationName: string | null | undefined,
): string | undefined {
  const workspace = workspaceId?.trim().toLowerCase();
  const address = email?.trim().toLowerCase();
  const organization = organizationName?.trim();
  return workspace && address && organization
    ? JSON.stringify([workspace, address, organization])
    : undefined;
}

const ALTERNATE_CREDENTIALS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE",
  "CLAUDE_CODE_OAUTH_TOKEN_FD",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CCR_OAUTH_TOKEN_FILE",
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
];
const ALTERNATE_PROVIDERS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
];

function hasAlternateRoute(
  environment: Readonly<Record<string, unknown>>,
  configDirAllowed = false,
): boolean {
  if (
    ALTERNATE_CREDENTIALS.some(
      (key) => !(configDirAllowed && key === "CLAUDE_CONFIG_DIR") && Boolean(environment[key]),
    )
  )
    return true;
  if (
    ALTERNATE_PROVIDERS.some((key) => {
      const value = String(environment[key] ?? "")
        .trim()
        .toLowerCase();
      return value !== "" && value !== "0" && value !== "false";
    })
  )
    return true;
  const base = environment.ANTHROPIC_BASE_URL;
  if (base == null || base === "") return false;
  const url = typeof base === "string" ? URL.parse(base) : null;
  return url?.href.replace(/\/$/, "") !== "https://api.anthropic.com";
}

const SettingsObject = Schema.Record(Schema.String, Schema.Unknown);
const decodeSettings = Schema.decodeUnknownEffect(fromLenientJson(SettingsObject));
const asSettings = Schema.decodeUnknownOption(SettingsObject);

function hasAlternateSettings(settings: Readonly<Record<string, unknown>>): boolean {
  if (
    settings.apiKeyHelper ||
    settings.awsAuthRefresh ||
    settings.awsCredentialExport ||
    settings.policyHelper
  )
    return true;
  if (settings.modelOverrides != null) {
    const overrides = asSettings(settings.modelOverrides);
    if (overrides._tag !== "Some" || Object.keys(overrides.value).length > 0) return true;
  }
  if (settings.env === undefined) return false;
  const env = asSettings(settings.env);
  return env._tag !== "Some" || hasAlternateRoute(env.value);
}

/** Inspect the same workspace-local and account settings that can supersede the spawn environment. */
const readNativeClaudeRoute = Effect.fn("AccountRouting.readNativeClaudeRoute")(function* (input: {
  readonly cwd: string;
  readonly configDir: string;
  readonly customHome: boolean;
  readonly environment: NodeJS.ProcessEnv;
}) {
  if (hasAlternateRoute(input.environment, true)) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const localRoot = yield* claudeLocalSettingsDirectory(input.cwd);
  const paths = [
    path.join(input.configDir, "settings.json"),
    path.join(input.configDir, "remote-settings.json"),
    path.join(input.cwd, ".claude", "settings.json"),
    path.join(input.cwd, ".claude", "settings.local.json"),
    ...(localRoot === input.cwd ? [] : [path.join(localRoot, ".claude", "settings.local.json")]),
  ];
  const localSettings = yield* Effect.forEach(paths, (file) =>
    fs.readFileString(file).pipe(
      Effect.flatMap(decodeSettings),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
      Effect.orElseSucceed(() => undefined),
    ),
  );
  if (localSettings.some((settings) => settings === undefined)) return undefined;
  return yield* Effect.tryPromise({
    try: () =>
      resolveSettings({
        cwd: input.cwd,
        settingSources: input.customHome ? ["project", "local"] : ["user", "project", "local"],
      }),
    catch: () => undefined,
  }).pipe(
    Effect.map(({ effective, sources }) => {
      const records = [
        ...localSettings.filter((settings) => settings != null),
        ...sources.map(({ settings }) => settings),
      ];
      return [effective, ...records].some(hasAlternateSettings) ? undefined : records;
    }),
    Effect.orElseSucceed(() => undefined),
  );
});

export const hasNativeClaudeRoute = Effect.fn("AccountRouting.hasNativeClaudeRoute")(function* (
  input: Parameters<typeof readNativeClaudeRoute>[0],
) {
  return (yield* readNativeClaudeRoute(input)) !== undefined;
});

const MetadataField = Schema.optional(Schema.NullOr(Schema.String));
const decodeClaudeAccountMetadata = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.Struct({
      oauthAccount: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            organizationUuid: MetadataField,
            organizationName: MetadataField,
            emailAddress: MetadataField,
          }),
        ),
      ),
    }),
  ),
);

/**
 * The account Claude saved at sign-in. A setup token never writes one, and an older Claude can
 * leave one without every field. A file that cannot be read or decoded is neither: it says nothing.
 */
const readClaudeAccountMetadata = Effect.fn("AccountRouting.readClaudeAccountMetadata")(function* (
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(path).pipe(
    Effect.flatMap(decodeClaudeAccountMetadata),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed({ oauthAccount: null })),
    Effect.map(({ oauthAccount }) => {
      const workspaceId = oauthAccount?.organizationUuid?.trim() || undefined;
      const email = oauthAccount?.emailAddress?.trim() || undefined;
      const organization = oauthAccount?.organizationName?.trim() || undefined;
      const identity = claudeAutoAccountIdentity(workspaceId, email, organization);
      return identity !== undefined && email !== undefined
        ? { status: "complete" as const, workspaceId, email, organization, identity }
        : {
            status: oauthAccount ? ("partial" as const) : ("absent" as const),
            email,
            organization,
          };
    }),
    Effect.orElseSucceed(() => ({ status: "unreadable" }) as const),
  );
});

/** The two names an account can go by. `earlierIdentity` is the one the fleet's receipt gives. */
interface VerifiedClaudeAccount {
  readonly identity: string;
  readonly earlierIdentity: string;
  readonly companionBinary: string | undefined;
}

const earlierClaudeIdentity = (email: string) => claudeReceiptIdentity(claudeEmailDigest(email));

/**
 * "timeout" means the fleet's receiver did not answer in time, so the account may still be fine.
 * "unreadable" means the local record could not be read, so it says nothing either way.
 * An account with a complete local record keeps the identity that record gives. Only a fleet
 * launcher can do without one, and then its receipt names the account.
 */
const verifyClaudeAccount = Effect.fn("AccountRouting.verifyClaudeAccount")(function* (input: {
  readonly accountConfigPath: string;
  readonly configDir: string;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly account: ClaudeSubscriptionAccount;
  readonly usageAccess: Effect.Effect<boolean>;
  readonly discoverCompanion?: boolean;
}): Effect.fn.Return<
  VerifiedClaudeAccount | "timeout" | "unreadable" | undefined,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  if (!input.usageAccess || !(yield* input.usageAccess)) return undefined;
  const record = yield* readClaudeAccountMetadata(input.accountConfigPath);
  if (!(yield* input.usageAccess)) return undefined;
  if (record.status === "unreadable") return record.status;

  const account = input.account;
  if (record.status === "complete" && hasClaudeSubscription(account)) {
    if (
      record.identity !==
      claudeAutoAccountIdentity(record.workspaceId, account.email, account.organization)
    )
      return undefined;
    const fleet = input.discoverCompanion
      ? yield* readClaudeFleetIdentity({ ...input, email: record.email })
      : undefined;
    return {
      identity: record.identity,
      earlierIdentity: earlierClaudeIdentity(record.email),
      companionBinary: typeof fleet === "object" ? fleet.companionBinary : undefined,
    };
  }
  if (claudeFleetLauncherAlias(input.binaryPath) === undefined) return undefined;
  const reportedEmail = account.email?.trim() || undefined;
  const reportedOrganization = account.organization?.trim() || undefined;
  const token = account.tokenSource?.toLowerCase().replace(/[.\s_-]+/g, "");
  if (
    (account.apiProvider !== undefined && account.apiProvider !== "firstParty") ||
    (account.apiKeySource && account.apiKeySource !== "none") ||
    (token && !["oauth", "claudeai", "oauthtoken", "claudecodeoauthtoken"].includes(token)) ||
    (account.subscriptionType &&
      !SUBSCRIPTION_TYPES.has(account.subscriptionType.toLowerCase().replace(/[\s_-]+/g, ""))) ||
    (record.email && reportedEmail && record.email.toLowerCase() !== reportedEmail.toLowerCase()) ||
    (record.organization && reportedOrganization && record.organization !== reportedOrganization)
  )
    return undefined;
  const fleet = yield* readClaudeFleetIdentity({ ...input, email: record.email ?? reportedEmail });
  if (fleet === undefined || fleet === "timeout") return fleet;
  const earlierIdentity = claudeReceiptIdentity(fleet.identity);
  return {
    identity: record.status === "complete" ? record.identity : earlierIdentity,
    earlierIdentity,
    companionBinary: fleet.companionBinary,
  };
});

export { verifyClaudeAccount };

const accountKey = (identity: string) => accountIdentityDigest("claudeAgent", identity);

const accountLink = (account: Pick<VerifiedClaudeAccount, "identity" | "earlierIdentity">) => ({
  key: accountKey(account.identity),
  earlierKey: accountKey(account.earlierIdentity),
});

type VerifyInput = Parameters<typeof verifyClaudeAccount>[0] & {
  /** Saves which full record this account had, in case the record is lost later. */
  readonly links: ReturnType<typeof makeAccountLinkStore> | undefined;
};

const verifyAndLink = (input: VerifyInput) =>
  verifyClaudeAccount(input).pipe(
    Effect.tap((account) =>
      typeof account === "object" && input.links
        ? input.links
            .learn([accountLink(account)])
            .pipe(Effect.catch(() => Effect.logWarning("Could not save a Claude account link.")))
        : Effect.void,
    ),
  );

export const verifyClaudeAutoIdentity = (input: VerifyInput) =>
  verifyAndLink(input).pipe(
    Effect.map((account) => (typeof account === "object" ? account.identity : undefined)),
  );

/** A fleet thread keeps the key it was bound with after its account gains a full local record. */
const answersTo = (account: VerifiedClaudeAccount, binaryPath: string, digest: string) =>
  accountKey(account.identity) === digest ||
  (claudeFleetLauncherAlias(binaryPath) !== undefined &&
    accountKey(account.earlierIdentity) === digest);

/** Whether the running Claude still uses the account a thread was bound to, or why it is unknown. */
export const checkClaudeAutoAccount = Effect.fn("AccountRouting.checkClaudeAutoAccount")(function* (
  input: Omit<VerifyInput, "account"> & {
    readonly account: ClaudeSubscriptionAccount | undefined;
    readonly digest: string;
  },
) {
  if (!(yield* input.usageAccess)) return "usage_access" as const;
  const { account } = input;
  if (account === undefined) return "unanswered" as const;
  const verified = yield* verifyAndLink({ ...input, account });
  if (verified === "timeout") return verified;
  if (!(yield* input.usageAccess)) return "usage_access" as const;
  if (verified === undefined) return false;
  if (verified === "unreadable") return "record_unreadable" as const;
  // Otherwise the sign-in works, but its local record no longer names this thread's account.
  return answersTo(verified, input.binaryPath, input.digest) || ("record_changed" as const);
});

export function claudeAutoModels(
  catalog: ClaudeModelCatalog,
  models: ReadonlyArray<ServerProviderModel>,
  capabilities: ClaudeCapabilitiesProbe,
): ReadonlyArray<ServerProviderModel> {
  // The display helper needs a level at or below the cap in order to relabel an option.
  // Supply a low option only to the cap calculation for models without a low effort.
  const capInputs = models.map((model) => {
    if (!model.capabilities?.optionDescriptors) return model;
    return {
      ...model,
      capabilities: {
        ...model.capabilities,
        optionDescriptors: model.capabilities.optionDescriptors.map((descriptor) =>
          descriptor.id === "effort" &&
          descriptor.type === "select" &&
          !descriptor.options.some(({ id }) => id === "low")
            ? { ...descriptor, options: [...descriptor.options, { id: "low", label: "Low" }] }
            : descriptor,
        ),
      },
    };
  });
  const capped = new Map(
    capClaudeCatalogEffort(catalog, capInputs, capabilities.effortCapSources ?? []).map((model) => [
      model.slug,
      model,
    ]),
  );
  return models.flatMap((model) => {
    if (model.isCustom) return [];
    const native = (capabilities.models ?? []).filter(
      ({ value, resolvedModel }) =>
        value !== "default" &&
        resolveClaudeReportedModelSlug(catalog, resolvedModel ?? value) === model.slug,
    );
    if (native.length === 0) return [];
    const descriptors = model.capabilities?.optionDescriptors;
    if (!descriptors || !model.capabilities) return [model];
    const effectiveEffort = capped
      .get(model.slug)
      ?.capabilities?.optionDescriptors?.find((descriptor) => descriptor.id === "effort");
    return [
      {
        ...model,
        capabilities: {
          ...model.capabilities,
          optionDescriptors: descriptors.map((descriptor) => {
            if (descriptor.id !== "effort" || descriptor.type !== "select") return descriptor;
            const options = descriptor.options.filter((option) => {
              if (option.id === "default") return true;
              const nativeEffort = normalizeClaudeCatalogEffort(catalog, option.id, model.slug);
              return (
                effectiveEffort?.type === "select" &&
                effectiveEffort.options.some(
                  ({ id, label }) => id === option.id && label === option.label,
                ) &&
                native.every(
                  ({ supportsEffort, supportedEffortLevels }) =>
                    supportsEffort !== false &&
                    supportedEffortLevels?.some((effort) => effort === nativeEffort),
                )
              );
            });
            return { ...descriptor, options };
          }),
        },
      },
    ];
  });
}

/** Reads the companion. "unverified" means it answered, but not as this account's subscription. */
export const readClaudeCompanion = Effect.fn("AccountRouting.probeCompanion")(function* (
  input: {
    readonly accountConfigPath: string;
    readonly configDir: string;
    readonly settings: ClaudeSettings;
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string;
  },
  account: VerifiedClaudeAccount & { readonly companionBinary: string },
  usageAccess: Effect.Effect<boolean>,
) {
  const { companionBinary: binaryPath, identity } = account;
  if (!(yield* usageAccess)) return;
  const probe = yield* probeClaudeCapabilities(
    { ...input.settings, binaryPath },
    input.environment,
    input.cwd,
    true,
    usageAccess,
  ).pipe(Effect.orElseSucceed(() => undefined));
  if (!probe) return;
  if (
    hasClaudeSubscription(probe) &&
    probe.settingsForRouting?.every((settings) => !hasAlternateSettings(settings)) &&
    // Without a full local record, the email is all the receipt can confirm.
    (identity === account.earlierIdentity
      ? probe.email && earlierClaudeIdentity(probe.email)
      : yield* verifyClaudeAutoIdentity({
          ...input,
          usageAccess,
          binaryPath,
          account: probe,
          links: undefined,
        })) === identity
  )
    return probe;
  return "unverified" as const;
});

export const hasCompanion = (
  account: Effect.Success<ReturnType<typeof verifyClaudeAccount>>,
): account is VerifiedClaudeAccount & { readonly companionBinary: string } =>
  typeof account === "object" && account.companionBinary !== undefined;

const probeCompanion = (...input: Parameters<typeof readClaudeCompanion>) =>
  readClaudeCompanion(...input).pipe(
    Effect.map((companion) => (companion === "unverified" ? undefined : companion)),
  );

// Re-discover the controlled launcher and re-bind the companion immediately
// before prompt offer. Missing or negative evidence never authorizes a wrapper.
export const claudeCompanionVeto = Effect.fn("AccountRouting.claudeCompanionVeto")(
  function* (
    input: Parameters<typeof probeCompanion>[0],
    digest: string,
    model: string,
    usageAccess: Effect.Effect<boolean>,
  ) {
    const binaryPath = input.settings.binaryPath;
    if (!claudeFleetLauncherAlias(binaryPath) || !(yield* usageAccess)) return;
    const wrapper = yield* verifyClaudeAccount({
      ...input,
      usageAccess,
      binaryPath,
      account: {},
      discoverCompanion: true,
    });
    if (!hasCompanion(wrapper) || !answersTo(wrapper, binaryPath, digest) || !(yield* usageAccess))
      return;
    const observedAt = yield* Clock.currentTimeMillis;
    const probe = yield* probeCompanion(input, wrapper, usageAccess);
    const now = yield* Clock.currentTimeMillis;
    const checkedAt = Date.parse(probe?.usageCheckedAt ?? "");
    if (!probe || !currentObservation(checkedAt, now)) return;
    const safety = claudeObservedPaidSafety(probe.usage, checkedAt);
    if (safety.status === "on") return { safety, refusal: "paid_on" as const };
    const allowance = claudeProbeAllowance(probe, model, observedAt, now);
    // Admission reserves can be relaxed by a drain phase or an expiring week.
    // Only actual exhaustion vetoes a launch that already passed selection.
    if (allowance && readRoutingEvidence(allowance)?.zeroAllowance?.status === "blocked")
      return { safety, refusal: "exhausted" as const };
    return { safety };
  },
  Effect.timeout("10 seconds"),
  Effect.orElseSucceed(() => undefined),
);

interface ClaudeAutoGuard {
  readonly launch: Parameters<typeof probeCompanion>[0] | undefined;
  readonly digest: string;
  readonly model: string;
  readonly usageAccess: Effect.Effect<boolean>;
  readonly store: RoutingPolicyStore["Service"] | undefined;
}

/**
 * The key a bound thread's launcher can prove now, and every link saved for its account. Undefined
 * when a saved veto cannot be ruled out: the links cannot be read, or the local record cannot and
 * no link says which account it held.
 */
const readBoundAccount = Effect.fn("AccountRouting.readBoundAccount")(
  function* ({ launch, digest, store }: Pick<ClaudeAutoGuard, "launch" | "digest" | "store">) {
    const record = launch && (yield* readClaudeAccountMetadata(launch.accountConfigPath));
    const found =
      record?.status === "complete"
        ? accountLink({
            identity: record.identity,
            earlierIdentity: earlierClaudeIdentity(record.email),
          })
        : undefined;
    // The record can also name an account that signed in here after this thread was bound.
    const own = found?.key === digest || found?.earlierKey === digest ? found : undefined;
    const verified: ReadonlyArray<AccountLink> = own ? [own] : [];
    const links = store ? yield* store.links.learn(verified) : linkAccounts(verified);
    if (
      record?.status === "unreadable" &&
      !links.has(digest) &&
      earlierKeys(links, digest).length === 0
    )
      return undefined;
    const proven = launch === undefined || own !== undefined;
    return { key: own?.key ?? digest, links, proven };
  },
  Effect.orElseSucceed(() => undefined),
);

/** Undefined when saved readings exist but cannot be read, so a veto cannot be ruled out. */
const readReportedBilling = Effect.fn("AccountRouting.readReportedBilling")(function* (
  store: ClaudeAutoGuard["store"],
  links: AccountLinks,
  answers?: ReturnType<typeof billingAnswers>,
) {
  if (store === undefined) return new Map() as ReportedBillingByAccount;
  return yield* store.billing
    .read(yield* Clock.currentTimeMillis, links, answers)
    .pipe(Effect.orElseSucceed(() => undefined));
});

export const claudeAutoAllowanceRefusal = Effect.fn("AccountRouting.claudeAutoAllowanceRefusal")(
  function* (
    input: ClaudeAutoGuard & {
      readonly readUsage: Effect.Effect<ClaudeCapabilitiesProbe["usage"]> | undefined;
    },
  ) {
    const { launch, digest, model, usageAccess, store } = input;
    if (!usageAccess || !(yield* usageAccess)) return "usage_access" as const;
    const companion = launch && (yield* claudeCompanionVeto(launch, digest, model, usageAccess));
    if (!(yield* usageAccess)) return "usage_access" as const;
    const checkedAt = yield* Clock.currentTimeMillis;
    const observed = claudeObservedPaidSafety(
      yield* input.readUsage ?? Effect.undefined,
      checkedAt,
    );
    if (!(yield* usageAccess)) return "usage_access" as const;
    const bound = yield* readBoundAccount(input);
    if (bound === undefined) return "billing" as const;
    const { key, links, proven } = bound;
    const answers = billingAnswers(
      links,
      [observed, ...(companion ? [companion.safety] : [])].map((safety): LiveBilling => ({
        accountKey: key,
        safety: proven ? safety : withoutAnswer(safety),
      })),
    );
    const reported = yield* readReportedBilling(store, links, answers);
    if (reported === undefined) return "billing" as const;
    const safety = paidSafety(observed, reported.get(key)?.state);
    if (companion?.refusal === "paid_on" || safety === "on" || safety === "reported_limited")
      return "paid_on" as const;
    if (!admitsPaidSafety(safety)) return "billing" as const;
    if (companion?.refusal === "exhausted") return "exhausted" as const;
    // If this fails, the report stays and the last check below refuses.
    if (store)
      for (const [accountKey, checkedOffAt] of answers)
        yield* store.billing.clear(accountKey, checkedOffAt, links).pipe(Effect.ignore);

    return yield* claudeAutoOfferRefusal(input);
  },
);

// Also run after the last asynchronous start admission, without repeating the
// native controls. A read here must never clear a rejection or advance a phase.
export const claudeAutoOfferRefusal = Effect.fn("AccountRouting.claudeAutoOfferRefusal")(
  function* ({ launch, digest, model, usageAccess, store }: ClaudeAutoGuard) {
    if (!usageAccess || !(yield* usageAccess)) return "usage_access" as const;
    const family = ProviderDriverKind.make("claudeAgent");
    const now = yield* Clock.currentTimeMillis;
    const limits = store
      ? yield* store.limits.read(family, now).pipe(Effect.orElseSucceed(() => undefined))
      : transientLimits(family, now);
    if (!(yield* usageAccess)) return "usage_access" as const;
    if (!limits) return "limits_unavailable" as const;
    const bound = yield* readBoundAccount({ launch, digest, store });
    if (bound === undefined) return "billing" as const;
    const { key, links } = bound;
    // Another session can report paid usage on after this one's native check.
    const reported = yield* readReportedBilling(store, links);
    if (reported === undefined) return "billing" as const;
    if (!admitsPaidSafety(paidSafety({ status: "verified_off" }, reported.get(key)?.state)))
      return "paid_on" as const;
    if (
      matchingLimit(spreadBlocks(links, reconciledLimits(relink(links, limits), [], now)), {
        accountIdentityDigest: currentKey(links, key),
        allowanceKey: model,
      })
    )
      return "exhausted" as const;
  },
);

export const observeClaudeNativeAccount = Effect.fn("AccountRouting.observeClaudeNativeAccount")(
  function* (input: {
    readonly cwd: string;
    readonly configDir: string;
    readonly customHome: boolean;
    readonly settings: ClaudeSettings;
    readonly environment: NodeJS.ProcessEnv;
    readonly catalog: ClaudeModelCatalog;
    readonly usageAccess: Effect.Effect<boolean>;
    readonly recordPaid?: (evidence: PaidUsageEvidence) => void;
  }) {
    if (!input.settings.enabled) return "providerUnavailable" as const;
    const { usageAccess } = input;
    if (!usageAccess || !(yield* usageAccess)) return "usageAccessOff" as const;
    const args = classifyClaudeEvaluatorLaunchArgs(input.settings);
    // Auto's promptless probe owns its setting sources and model selection.
    const modelOverridden = resolveClaudeLaunchOptions(input.settings).tokens.some((arg) =>
      /^--(?:fallback-)?model(?:=|$)/.test(arg),
    );
    if (!args.qualified || args.args.length > 0 || modelOverridden)
      return "settingsOverride" as const;
    const { configDir, accountConfigPath } = yield* resolveClaudeAccountFiles(input);
    const routeSettings = yield* readNativeClaudeRoute({ ...input, configDir });
    if (!routeSettings) return "settingsOverride" as const;
    if (!(yield* usageAccess)) return "usageAccessOff" as const;
    const prior = yield* readClaudeAccountMetadata(accountConfigPath);
    if (prior.status === "unreadable") return "recordUnreadable" as const;
    if (
      prior.status !== "complete" &&
      claudeFleetLauncherAlias(input.settings.binaryPath) === undefined
    )
      return "identityMissing" as const;
    if (!(yield* usageAccess)) return "usageAccessOff" as const;
    const identityInput = {
      usageAccess,
      configDir,
      accountConfigPath,
      binaryPath: input.settings.binaryPath,
      environment: input.environment,
    };
    const observedAt = yield* Clock.currentTimeMillis;
    const verified = yield* probeClaudeCapabilities(
      input.settings,
      input.environment,
      input.cwd,
      true,
      usageAccess,
    ).pipe(
      Effect.catchTags({ TimeoutError: () => Effect.succeed("timeout" as const) }),
      Effect.orElseSucceed(() => undefined),
    );
    if (verified === "timeout") return "probeTimeout" as const;
    if (!verified) return "probeError" as const;
    if (!verified.settingsForRouting?.every((settings) => !hasAlternateSettings(settings)))
      return "settingsOverride" as const;
    const account = yield* verifyClaudeAccount({
      ...identityInput,
      account: verified,
      discoverCompanion:
        verified.usage?.rate_limits_available === false && verified.usage.rate_limits === null,
    });
    if (!(yield* usageAccess)) return "usageAccessOff" as const;
    if (account === "timeout") return "probeTimeout" as const;
    if (account === "unreadable") return "recordUnreadable" as const;
    if (
      account === undefined ||
      (prior.status === "complete" && account.identity !== prior.identity) ||
      (prior.email !== undefined && account.earlierIdentity !== earlierClaudeIdentity(prior.email))
    )
      return "identityUnverified" as const;
    const { identity: accountIdentity, earlierIdentity } = account;
    // A failed or stalled --version check disqualifies this launcher, but cannot
    // erase fresh paid usage already bound to its verified subscription.
    const nativeBilling = (now: number): ObservedPaidSafety =>
      currentObservation(observedAt, now) &&
      currentObservation(Date.parse(verified.usageCheckedAt ?? ""), now)
        ? claudeObservedPaidSafety(verified.usage, Date.parse(verified.usageCheckedAt ?? ""))
        : { status: "unknown", attestationAllowed: false };
    if (nativeBilling(yield* Clock.currentTimeMillis).status === "on")
      input.recordPaid?.({ accountIdentity, earlierIdentity, billingSafety: nativeBilling });
    const { effortCapSources: managedCaps, ...uncapped } = verified;
    const draft = yield* checkClaudeProviderStatus(
      input.settings,
      () => Effect.succeed(uncapped),
      input.environment,
      input.cwd,
      input.catalog,
    );
    if (!draft.installed) return "probeError" as const;
    if (draft.message === CLAUDE_VERSION_CHECK_TIMED_OUT) return "probeTimeout" as const;
    if (draft.auth.endpoint) return "settingsOverride" as const;
    if (draft.auth.status !== "authenticated") return "identityUnverified" as const;
    const companion = hasCompanion(account)
      ? yield* probeCompanion(
          { ...identityInput, settings: input.settings, cwd: input.cwd },
          account,
          usageAccess,
        )
      : undefined;
    if (!(yield* usageAccess)) return "usageAccessOff" as const;
    const launchCaps = parseClaudeEffortCapSources({
      sources: routeSettings.map((settings) => ({ settings })),
    });
    return {
      accountIdentity,
      earlierIdentity,
      billingSafety: (now: number): ObservedPaidSafety => {
        const checkedAt = Date.parse(companion?.usageCheckedAt ?? "");
        const paired =
          currentObservation(observedAt, now) && currentObservation(checkedAt, now)
            ? claudeObservedPaidSafety(companion?.usage, checkedAt)
            : undefined;
        if (paired?.status === "on") return paired;
        // The running wrapper still has to pass its own pre-prompt billing check.
        return paired?.offAt === undefined
          ? nativeBilling(now)
          : { offAt: paired.offAt, ...nativeBilling(now) };
      },
      models: claudeAutoModels(input.catalog, draft.models, {
        ...verified,
        effortCapSources: [...(launchCaps ?? []), ...(managedCaps ?? [])],
      }),
      allowance: (model: string, now: number) =>
        claudeProbeAllowance(companion ?? verified, model, observedAt, now),
    };
  },
);

/** `checkedAt` is when the usage read began. Without it, a check cannot outrank a saved report. */
export function claudeObservedPaidSafety(
  usage: ClaudeCapabilitiesProbe["usage"],
  checkedAt?: number,
): ObservedPaidSafety {
  const limits = usage?.rate_limits as
    | (NonNullable<NonNullable<ClaudeCapabilitiesProbe["usage"]>["rate_limits"]> & {
        readonly spend?: unknown;
      })
    | null
    | undefined;
  const spend = asSettings(limits?.spend);
  const extra = limits?.extra_usage?.is_enabled;
  const spending = spend._tag === "Some" ? spend.value.enabled : undefined;
  if (extra === true || spending === true) return { status: "on" };
  if (
    usage?.rate_limits_available === true &&
    (extra === false || spending === false) &&
    (limits?.extra_usage == null || extra === false) &&
    (limits?.spend == null || spending === false)
  )
    return { status: "verified_off", ...(checkedAt === undefined ? {} : { offAt: checkedAt }) };
  return {
    status: "unknown",
    attestationAllowed: usage?.rate_limits_available === false && limits === null,
  };
}

export function claudeProbeAllowance(
  capabilities: ClaudeCapabilitiesProbe,
  model: string,
  observedAt: number,
  now: number,
): AccountAllowance | undefined {
  if (!currentObservation(observedAt, now)) return undefined;
  const checkedAt = Date.parse(capabilities.usageCheckedAt ?? "");
  if (!currentObservation(checkedAt, now)) return { status: "unknown" };
  const limits = capabilities.usage?.rate_limits;
  if (capabilities.usage?.rate_limits_available !== true || !limits) return { status: "unknown" };
  const modelNames = [model];
  for (const reported of capabilities.models ?? []) {
    if (reported.value === model && reported.resolvedModel) modelNames.push(reported.resolvedModel);
  }
  const hour = 3_600_000;
  const week = 7 * 24 * hour;
  const session = readWindow(limits.five_hour, 5 * hour);
  const overallWeek = readWindow(limits.seven_day, week);
  const scoped = limits as {
    readonly model_scoped?: unknown;
    readonly seven_day_sonnet?: unknown;
  };
  const applicable = [
    { id: "seven_day_opus", value: limits.seven_day_opus },
    { id: "seven_day_sonnet", value: scoped.seven_day_sonnet },
    ...readScopedWindows(scoped.model_scoped),
  ].filter(
    ({ id, value }) =>
      id === undefined ||
      (value != null && modelNames.some((name) => windowLimitsModel({ id }, name))),
  );
  const scopedWindows = applicable.map(({ id, value }) =>
    id === undefined ? undefined : readWindow(value, week),
  );
  const windowsById = [
    { id: "five_hour", window: session },
    { id: "seven_day", window: overallWeek },
    ...applicable.map(({ id }, index) => ({ id, window: scopedWindows[index] })),
  ];
  // A legacy field and a named bucket may describe the same allowance.
  // Contradictory or unreadable duplicates cannot clear a rejection.
  const headroom = [
    ...new Set(windowsById.map(({ id }) => id).filter((id) => id !== undefined)),
  ].filter((key) =>
    windowsById.every(
      ({ id, window }) =>
        id !== key ||
        (window !== undefined &&
          window.usedPercent < 100 &&
          (window.resetsAt === null ? window.usedPercent === 0 : window.resetsAt > now)),
    ),
  );
  const weekly = [overallWeek, ...scopedWindows].filter((window) => window !== undefined);
  const allowanceInput = {
    session,
    weekly,
    hasOverallWeek: !!overallWeek,
    hasUnreadableWindows: scopedWindows.some((window) => window === undefined),
    now,
  };
  return withRoutingEvidence(claudeAllowance(allowanceInput), {
    observedAt: checkedAt,
    headroom,
    windows: [
      ...(overallWeek ? [{ ...overallWeek, scope: "weekly" as const }] : []),
      ...(session ? [{ ...session, scope: "account" as const }] : []),
    ],
    expiringWeeklyAllowance: claudeAllowance({ ...allowanceInput, relaxExpiringWeekly: true }),
    zeroAllowance: claudeAllowance({ ...allowanceInput, drainToZero: true }),
  });
}

function readWindow(raw: unknown, durationMs: number): AllowanceWindow | undefined {
  const result = asSettings(raw);
  if (result._tag !== "Some" || !isReportedUsagePercent(result.value.utilization)) return undefined;
  const rawReset = result.value.resets_at;
  const reset = typeof rawReset === "string" ? routingTimestamp(rawReset, NaN) : NaN;
  // Only an explicit null means idle. Keep positive readings so a bad date cannot hide a cap.
  if (result.value.utilization === 0 && rawReset !== null && !Number.isFinite(reset))
    return undefined;
  return {
    usedPercent: result.value.utilization,
    resetsAt: Number.isFinite(reset) ? reset : null,
    durationMs,
  };
}

function readScopedWindows(
  raw: unknown,
): ReadonlyArray<{ readonly id?: string; readonly value: unknown }> {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return [{ value: raw }];
  return raw.map((entry: unknown) => {
    const value = asSettings(entry);
    if (value._tag !== "Some" || typeof value.value.display_name !== "string")
      return { value: entry };
    const name = value.value.display_name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_");
    return /[a-z0-9]/.test(name)
      ? { id: `seven_day_${name}`, value: value.value }
      : { value: entry };
  });
}
