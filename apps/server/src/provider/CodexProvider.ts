// oxlint-disable-next-line effecttsgo/node-builtin-import -- The probe creates a synchronous opaque observation ID without changing its service requirements.
import * as NodeCrypto from "node:crypto";
import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import * as Function from "effect/Function";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Types from "effect/Types";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as CodexClient from "effect-codex-app-server/client";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as CodexErrors from "effect-codex-app-server/errors";

import {
  type CustomModelSetting,
  type ModelCapabilities,
  type ProviderOptionDescriptor,
  PREFERRED_DEFAULT_CODEX_MODELS,
} from "@t3tools/contracts/model";
import {
  type ProviderInstanceId,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { QualifiedQuotaMap } from "@t3tools/contracts/providerQueue";
import type {
  ServerProvider,
  ServerProviderState,
  ServerProviderModel,
  ServerProviderSkill,
} from "@t3tools/contracts/server";
import { type CodexSettings, ServerSettingsError } from "@t3tools/contracts/settings";

import { codexModelFamily, createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { codexHomeLaunchArgs, type CodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";
import {
  codexAppServerArgs,
  codexUsesStrictConfig,
  resolveCodexLaunchArgs,
} from "./codexLaunchArgs.ts";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { beginQuotaProbe, makeQualifiedQuota } from "./qualifiedQuota.ts";
import { makeCodexRoutingQuota } from "../jones/accountRouting/codexEvidence.ts";
import {
  codexRateLimitsFailureMessage,
  codexRateLimitsToLimits,
  type CodexResetCreditsSummary,
} from "./codexUsageLimits.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import packageJson from "../../package.json" with { type: "json" };
const isCodexAppServerSpawnError = Schema.is(CodexErrors.CodexAppServerSpawnError);

type CodexRateLimitsProbe =
  | {
      readonly snapshot: QualifiedQuotaMap[string];
      readonly rateLimitsByLimitId?: QualifiedQuotaMap | null | undefined;
      readonly quotaReceivedAt?: string | undefined;
      readonly ordinaryUsageAllowed?: boolean | null | undefined;
      readonly resetCredits: CodexResetCreditsSummary | null | undefined;
      readonly accountId?: string | null | undefined;
    }
  | { readonly failure: string };

const CodexRoutingConfig = Schema.Struct({
  model_provider: Schema.optionalKey(Schema.NullOr(Schema.String)),
  openai_base_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model_providers: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ base_url: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
    ),
  ),
});
const decodeCodexRoutingConfig = Schema.decodeUnknownOption(CodexRoutingConfig);
const decodeCodexAutoRoute = Schema.decodeUnknownOption(
  Schema.Struct({
    model_provider: Schema.optionalKey(Schema.NullOr(Schema.String)),
    openai_base_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
    chatgpt_base_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
    forced_login_method: Schema.optionalKey(Schema.NullOr(Schema.String)),
    model_catalog_json: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

export function isNativeCodexAutoRoute(config: unknown, environment: NodeJS.ProcessEnv): boolean {
  const decoded = decodeCodexAutoRoute(config);
  if (
    Option.isNone(decoded) ||
    (decoded.value.model_provider ?? "openai") !== "openai" ||
    decoded.value.forced_login_method === "api" ||
    !!decoded.value.model_catalog_json ||
    !!environment.OPENAI_API_KEY ||
    !!environment.CODEX_API_KEY
  ) {
    return false;
  }
  const matchesDefault = (value: string | null | undefined, expected: string) => {
    if (value == null || value.trim() === "") return true;
    const url = URL.parse(value);
    return url?.href.replace(/\/$/, "") === expected;
  };
  return (
    matchesDefault(decoded.value.openai_base_url, "https://api.openai.com/v1") &&
    matchesDefault(environment.OPENAI_BASE_URL, "https://api.openai.com/v1") &&
    matchesDefault(decoded.value.chatgpt_base_url, "https://chatgpt.com/backend-api") &&
    matchesDefault(environment.CHATGPT_BASE_URL, "https://chatgpt.com/backend-api")
  );
}

// Match CodexTextGeneration's trailing overrides. The plugin feature also gates marketplace warmup.
const CODEX_AUTO_PROBE_CONFIG = [
  "features.connectors=false",
  "features.plugins=false",
  "features.apps=false",
  "features.codex_hooks=false",
  "features.hooks=false",
].flatMap((value) => ["--config", value]);

const CODEX_AUTO_PROBE_CONFIG_KEYS = new Set([
  "approval_policy",
  "chatgpt_base_url",
  "forced_chatgpt_workspace_id",
  "forced_login_method",
  "model",
  "model_provider",
  "model_reasoning_effort",
  "openai_base_url",
  "sandbox_mode",
  "service_tier",
]);

export function codexAutoProbeConfigArgs(launchArgs: string): ReadonlyArray<string> | undefined {
  const args = tokenizeCliArgs(launchArgs);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!.replace(/^(-[cp])(?=[^=])/u, "$1=");
    if (arg === "--strict-config") continue;
    const override = /^(--config|-c|--profile|-p)(?:=(.*))?$/u.exec(arg);
    if (!override) return undefined;
    const value = override[2] ?? args[++index];
    if (!value || value.startsWith("-")) return undefined;
    if (override[1] === "--profile" || override[1] === "-p") {
      if (!/^[\w][\w.-]*$/u.test(value)) return undefined;
    } else {
      const separator = value.indexOf("=");
      if (separator < 0 || !CODEX_AUTO_PROBE_CONFIG_KEYS.has(value.slice(0, separator).trim()))
        return undefined;
    }
  }
  return CODEX_AUTO_PROBE_CONFIG;
}

const CodexCyberAccessConfig = Schema.Struct({
  daybreak: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  features: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        api_key_cyber_access_programs: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
});
const decodeCodexCyberAccessConfig = Schema.decodeUnknownOption(CodexCyberAccessConfig);

// Null is Codex's auth-dependent OpenAI default; undefined is a route that cannot be read.
function codexRouteBaseUrl(config: unknown): string | null | undefined {
  const decoded = decodeCodexRoutingConfig(config);
  if (Option.isNone(decoded)) return undefined;
  const routing = decoded.value;
  const providerId = routing.model_provider ?? "openai";
  if (providerId === "openai") return routing.openai_base_url || null;
  const provider = routing.model_providers?.[providerId];
  return provider ? (provider.base_url ?? null) : undefined;
}

function routesToNativeOpenai(config: unknown): boolean {
  const baseUrl = codexRouteBaseUrl(config);
  if (baseUrl === undefined) return false;
  if (baseUrl === null) return true;
  if (!URL.canParse(baseUrl)) return false;
  const url = new URL(baseUrl);
  return (
    url.protocol === "https:" &&
    (url.hostname === "api.openai.com" || url.hostname === "chatgpt.com")
  );
}

/** The origin of the custom endpoint Codex sends model requests to, if it uses one. */
export function codexCustomEndpoint(config: unknown): string | undefined {
  const baseUrl = codexRouteBaseUrl(config);
  const url = baseUrl ? URL.parse(baseUrl) : null;
  return url && /^https?:$/.test(url.protocol) && !routesToNativeOpenai(config)
    ? url.origin
    : undefined;
}

// A stored login does not mean this provider's traffic spends that login's quota.
export const codexRoutesSpendNativeQuota = (
  account: CodexSchema.V2GetAccountResponse,
  config: unknown,
): boolean =>
  account.requiresOpenaiAuth && account.account?.type !== "apiKey" && routesToNativeOpenai(config);

const CODEX_APP_SERVER_PROBE_FORCE_KILL_AFTER = "2 seconds" as const;
const CODEX_CATALOG_REFRESH_TIMEOUT_MS = 3_000;
const CODEX_CONFIG_PROBE_TIMEOUT_MS = 3_000;
const CODEX_CATALOG_REFRESH_POLL = "100 millis" as const;
const CODEX_CLIENT_NAME = "T3 Code";
// Codex partitions catalogs only for these originators, starting with the listed releases.
const CODEX_CATALOG_PARTITION_VERSIONS = new Map([
  ["codex_work_cca", "0.165.0"],
  ["codex_work_web", "0.165.0"],
  ["codex_work_desktop", "0.165.0"],
  ["codex_work_mobile", "0.165.0"],
  ["chatgpt_cca", "0.165.0"],
  ["orbit_cca", "0.171.0"],
  ["orbit_cca_web", "0.171.0"],
  ["orbit_cca_desktop", "0.171.0"],
  ["orbit_cca_mobile", "0.171.0"],
]);
// Handshake plus account/models/skills requests can exceed the shared 10s probe budget.
const CODEX_AUTH_PROBE_TIMEOUT_MS = 20_000;
const CODEX_DISCOVERY_MARGIN_MS = 250;
// `codex-cli 0.159.0`, `codex-cli 0.160.0-alpha.1` or the npm CLI's bare `0.1.4161006`.
// Match the whole output so another binary's `name v1.2.3` or multi-line banner cannot supply a version.
// Keep a prerelease suffix so compatibility stays unknown for it, as it does for `initialize`.
const CODEX_CLI_VERSION_PATTERN =
  /^(?:codex-cli[ \t]+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)[ \t]*(?:\r?\n)?$/u;

const CODEX_PRESENTATION = {
  displayName: "Codex",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
} as const;

export interface CodexAppServerProviderSnapshot {
  readonly account: CodexSchema.V2GetAccountResponse;
  readonly endpoint?: string | undefined;
  readonly endpointUnknown?: boolean | undefined;
  readonly nativeUsage?: boolean;
  readonly rateLimits?: CodexRateLimitsProbe;
  readonly version: string | undefined;
  readonly models: ReadonlyArray<ServerProviderModel> | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly serviceTier?: string | undefined;
  /** Undefined when `config/read` failed, so T3 cannot know Codex's default program. */
  readonly daybreakEnabled?: boolean | undefined;
  readonly cyberAccessProgramsUnavailable?: boolean | undefined;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode> | undefined;
}

const CODEX_RUNTIME_MODE_SANDBOX_MODES = {
  "approval-required": "read-only",
  "auto-accept-edits": "workspace-write",
  auto: "workspace-write",
  "full-access": "danger-full-access",
} as const satisfies Record<RuntimeMode, CodexSchema.V2SandboxMode>;

/** The modes whose sandbox Codex's managed requirements (requirements.toml or MDM) allow. */
export function codexSupportedRuntimeModes(
  response: CodexSchema.V2ConfigRequirementsReadResponse | undefined,
): ReadonlyArray<RuntimeMode> | undefined {
  const allowed = response?.requirements?.allowedSandboxModes;
  if (!allowed) return undefined;
  const modes = RuntimeMode.literals.filter((mode) =>
    allowed.includes(CODEX_RUNTIME_MODE_SANDBOX_MODES[mode]),
  );
  return modes.length === 0 ? undefined : modes;
}

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

const DEFAULT_SERVICE_TIER_ID = "default";

const SERVICE_TIER_DESCRIPTIONS: Readonly<Record<string, string>> = {
  ultrafast: "Even faster, more expensive",
};

const CYBER_ACCESS_PROGRAM_LABELS: Readonly<Record<string, string>> = {
  standard: "Standard",
  daybreakBlue: "Daybreak Blue",
  daybreakRed: "Daybreak Red",
};

function reasoningEffortLabel(reasoningEffort: string): string {
  return REASONING_EFFORT_LABELS[reasoningEffort] ?? reasoningEffort;
}

function codexAccountAuthLabel(
  account: CodexSchema.V2GetAccountResponse["account"],
  usagePlanType: string | null | undefined,
) {
  if (!account) return undefined;
  if (account.type === "apiKey") return "OpenAI API Key";
  if (account.type === "amazonBedrock") return "Amazon Bedrock";
  if (account.type === "gcp") return "Google Cloud Vertex AI";
  if (account.type !== "chatgpt") return undefined;
  // account/read takes the plan from the cached login token; the usage read asks the backend.
  const usageLabel = usagePlanType === "unknown" ? undefined : codexPlanLabel(usagePlanType);
  return usageLabel ?? codexPlanLabel(account.planType);
}

export function codexPlanLabel(planType: string | null | undefined): string | undefined {
  switch (planType) {
    case "free":
      return "ChatGPT Free Subscription";
    case "go":
      return "ChatGPT Go Subscription";
    case "plus":
      return "ChatGPT Plus Subscription";
    case "pro":
      return "ChatGPT Pro 200 Subscription";
    case "prolite":
      return "ChatGPT Pro 100 Subscription";
    case "promax":
      return "ChatGPT Pro 500 Subscription";
    case "self_serve_business_prolite":
      return "ChatGPT Business Premium Subscription";
    case "team":
    case "self_serve_business_usage_based":
    case "business":
      return "ChatGPT Business Subscription";
    case "ent26":
    case "enterprise_cbp_automation":
    case "enterprise_cbp_usage_based":
    case "enterprise":
      return "ChatGPT Enterprise Subscription";
    case "edu":
    case "edu_plus":
    case "edu_pro":
      return "ChatGPT Edu Subscription";
    case "unknown":
      return "ChatGPT Subscription";
    default:
      return undefined;
  }
}

function codexAccountEmail(account: CodexSchema.V2GetAccountResponse["account"]) {
  if (!account || account.type !== "chatgpt") return undefined;
  return account.email;
}

export function codexDefaultReasoningEffortOverride(model: string): "medium" | undefined {
  const family = codexModelFamily(model);
  return family === "gpt-6.2-astra" || family === "gpt-6-astra" ? "medium" : undefined;
}

export function mapCodexModelCapabilities(model: CodexSchema.V2Model): ModelCapabilities {
  const supportsMedium = model.supportedReasoningEfforts.some(
    ({ reasoningEffort }) => reasoningEffort === "medium",
  );
  const preferredReasoning =
    supportsMedium &&
    (codexDefaultReasoningEffortOverride(model.model) !== undefined ||
      model.defaultReasoningEffort === "low")
      ? "medium"
      : model.defaultReasoningEffort;
  const reasoningOptions = model.supportedReasoningEfforts.map(({ reasoningEffort }) =>
    reasoningEffort === preferredReasoning
      ? {
          id: reasoningEffort,
          label: reasoningEffortLabel(reasoningEffort),
          isDefault: true,
        }
      : {
          id: reasoningEffort,
          label: reasoningEffortLabel(reasoningEffort),
        },
  );
  const defaultReasoning = reasoningOptions.find((option) => option.isDefault)?.id;
  const serviceTiers =
    model.serviceTiers && model.serviceTiers.length > 0
      ? model.serviceTiers
      : (model.additionalSpeedTiers ?? []).map((id) => ({
          id,
          name: id === "fast" ? "Fast" : id,
          description: "",
        }));
  const catalogDefaultServiceTier = serviceTiers.some(
    (tier) => tier.id === model.defaultServiceTier,
  )
    ? model.defaultServiceTier
    : null;
  const defaultServiceTier = catalogDefaultServiceTier ?? DEFAULT_SERVICE_TIER_ID;
  const optionDescriptors: ProviderOptionDescriptor[] = [];

  if (reasoningOptions.length > 0) {
    optionDescriptors.push({
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: reasoningOptions,
      ...(defaultReasoning ? { currentValue: defaultReasoning } : {}),
    });
  }
  if (serviceTiers.length > 0) {
    optionDescriptors.push({
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        {
          id: DEFAULT_SERVICE_TIER_ID,
          label: "Standard",
          ...(defaultServiceTier === DEFAULT_SERVICE_TIER_ID ? { isDefault: true } : {}),
        },
        ...serviceTiers.map((tier) => {
          const description = SERVICE_TIER_DESCRIPTIONS[tier.id] ?? tier.description;
          return {
            id: tier.id,
            label: tier.name,
            ...(description ? { description } : {}),
            ...(defaultServiceTier === tier.id ? { isDefault: true } : {}),
          };
        }),
      ],
      currentValue: defaultServiceTier,
    });
  }
  const cyberAccessPrograms = model.availableAccessPrograms?.cyber ?? [];
  if (cyberAccessPrograms.length > 0) {
    const hasStandard = cyberAccessPrograms.includes("standard");
    const defaultProgram = hasStandard ? "standard" : cyberAccessPrograms[0];
    optionDescriptors.push({
      id: "cyberAccessProgram",
      label: "Cyber Access",
      type: "select",
      // Standard stays selectable as an opt-out; Codex rejects it visibly when the login cannot use it.
      options: (hasStandard ? cyberAccessPrograms : ["standard", ...cyberAccessPrograms]).map(
        (program) => ({
          id: program,
          label: CYBER_ACCESS_PROGRAM_LABELS[program] ?? program,
          ...(program === defaultProgram ? { isDefault: true } : {}),
        }),
      ),
      ...(defaultProgram === undefined ? {} : { currentValue: defaultProgram }),
    });
  }

  return createModelCapabilities({
    optionDescriptors,
  });
}

function parseCodexModelListResponse(
  response: CodexSchema.V2ModelListResponse,
): ReadonlyArray<ServerProviderModel> {
  return response.data.map((model) => ({
    slug: model.model,
    name: model.displayName,
    isCustom: false,
    ...(model.isDefault ? { isDefault: true } : {}),
    ...(model.inputModalities?.includes("audio") ? { supportsAudioInput: true } : {}),
    capabilities: mapCodexModelCapabilities(model),
  }));
}

export function applyPreferredCodexDefaultModel(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  const preferredSlug = PREFERRED_DEFAULT_CODEX_MODELS.flatMap((slug) =>
    models.filter((model) => !model.isCustom && codexModelFamily(model.slug) === slug),
  )[0]?.slug;
  if (!preferredSlug) {
    return models;
  }
  return models.map((model) => {
    if (model.slug === preferredSlug) {
      return model.isDefault ? model : { ...model, isDefault: true };
    }
    if (!model.isDefault) {
      return model;
    }
    const { isDefault: _isDefault, ...rest } = model;
    return rest;
  });
}

function mapCodexOptionDescriptors(
  models: ReadonlyArray<ServerProviderModel>,
  update: (
    descriptors: ReadonlyArray<ProviderOptionDescriptor>,
    model: ServerProviderModel,
  ) => ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ServerProviderModel> {
  return models.map((model) => {
    if (!model.capabilities?.optionDescriptors) return model;
    return {
      ...model,
      capabilities: {
        ...model.capabilities,
        optionDescriptors: update(model.capabilities.optionDescriptors, model),
      },
    };
  });
}

function withConfiguredSelectDefault(
  models: ReadonlyArray<ServerProviderModel>,
  descriptorId: string,
  pick: (
    options: ReadonlyArray<{ readonly id: string }>,
    model: ServerProviderModel,
  ) => string | undefined,
): ReadonlyArray<ServerProviderModel> {
  return mapCodexOptionDescriptors(models, (descriptors, model) =>
    descriptors.map((descriptor) => {
      if (descriptor.id !== descriptorId || descriptor.type !== "select") return descriptor;
      const value = pick(descriptor.options, model);
      if (!value) return descriptor;
      return {
        ...descriptor,
        currentValue: value,
        options: descriptor.options.map(({ isDefault: _isDefault, ...option }) =>
          option.id === value ? { ...option, isDefault: true } : option,
        ),
      };
    }),
  );
}

export function applyConfiguredCodexReasoningEffort(
  models: ReadonlyArray<ServerProviderModel>,
  effort: string | undefined,
): ReadonlyArray<ServerProviderModel> {
  if (!effort) return models;
  // Custom slugs can borrow another model's options. Only the target model's
  // own catalog can confirm that Codex accepts the configured effort.
  return withConfiguredSelectDefault(models, "reasoningEffort", (options, model) =>
    model.isCustom ? undefined : options.find((option) => option.id === effort)?.id,
  );
}

function applyConfiguredCodexServiceTier(
  models: ReadonlyArray<ServerProviderModel>,
  serviceTier: string | undefined,
): ReadonlyArray<ServerProviderModel> {
  if (!serviceTier) return models;
  return withConfiguredSelectDefault(
    models,
    "serviceTier",
    (options) =>
      options.find(
        (option) =>
          option.id === serviceTier || (serviceTier === "fast" && option.id === "priority"),
      )?.id,
  );
}

/** Mirrors Codex: `daybreak = true` prefers a Daybreak program, Blue before Red. */
function applyConfiguredCodexCyberAccess(
  models: ReadonlyArray<ServerProviderModel>,
  snapshot: Pick<
    CodexAppServerProviderSnapshot,
    "daybreakEnabled" | "cyberAccessProgramsUnavailable"
  >,
): ReadonlyArray<ServerProviderModel> {
  // Without a descriptor no turn sends a program; without a default only an explicit choice goes.
  const offered = mapCodexOptionDescriptors(models, (descriptors, model) =>
    descriptors.flatMap((descriptor): ReadonlyArray<ProviderOptionDescriptor> => {
      if (descriptor.id !== "cyberAccessProgram" || descriptor.type !== "select") {
        return [descriptor];
      }
      if (model.isCustom || snapshot.cyberAccessProgramsUnavailable === true) return [];
      if (snapshot.daybreakEnabled !== undefined) return [descriptor];
      const { currentValue: _currentValue, ...withoutDefault } = descriptor;
      return [
        {
          ...withoutDefault,
          options: descriptor.options.map(({ isDefault: _isDefault, ...option }) => option),
        },
      ];
    }),
  );
  if (snapshot.daybreakEnabled !== true) return offered;
  return withConfiguredSelectDefault(offered, "cyberAccessProgram", (options) =>
    ["daybreakBlue", "daybreakRed"].find((program) =>
      options.some((option) => option.id === program),
    ),
  );
}

/**
 * Codex has no static default capability set, so a bare custom slug borrows
 * the first built-in's descriptors; an entry with its own capabilities keeps
 * them.
 */
function appendCustomCodexModels(
  models: ReadonlyArray<ServerProviderModel>,
  customModels: ReadonlyArray<CustomModelSetting>,
): ReadonlyArray<ServerProviderModel> {
  const fallbackCapabilities = models.find((model) => model.capabilities)?.capabilities ?? null;
  return providerModelsFromSettings(models, customModels, fallbackCapabilities);
}

// Remote plugins load after initialize. Even a forced skills/list can return only local
// skills until skills/changed arrives. Share the startup wait across scans on this process.
export const makeCodexPluginSkillsReady = Effect.fn("makeCodexPluginSkillsReady")(function* (
  client: CodexClient.CodexAppServerClient["Service"],
) {
  const changed = yield* Deferred.make<void>();
  yield* client.handleServerNotification("skills/changed", () =>
    Deferred.succeed(changed, undefined).pipe(Effect.asVoid),
  );
  return yield* Effect.cached(
    Effect.gen(function* () {
      if (yield* Deferred.isDone(changed)) return;
      const installed = yield* client.request("plugin/installed", {});
      if (
        installed.marketplaces.some(({ plugins }) =>
          plugins.some(
            (plugin) => plugin.source.type === "remote" && plugin.installed && plugin.enabled,
          ),
        )
      ) {
        yield* Deferred.await(changed);
      }
    }).pipe(Effect.timeoutOption("2 seconds"), Effect.ignore),
  );
});

function parseCodexSkillsListResponse(
  response: CodexSchema.V2SkillsListResponse,
  cwd: string,
): ReadonlyArray<ServerProviderSkill> {
  const matchingEntry = response.data.find((entry) => entry.cwd === cwd);
  const skills = matchingEntry
    ? matchingEntry.skills
    : response.data.flatMap((entry) => entry.skills);

  return skills.map((skill) => {
    const shortDescription =
      skill.shortDescription ?? skill.interface?.shortDescription ?? undefined;

    const parsedSkill: Types.Mutable<ServerProviderSkill> = {
      name: skill.name,
      path: skill.path,
      enabled: skill.enabled,
    };

    if (skill.description) {
      parsedSkill.description = skill.description;
    }
    if (skill.scope) {
      parsedSkill.scope = skill.scope;
    }
    if (skill.interface?.displayName) {
      parsedSkill.displayName = skill.interface.displayName;
    } else if (
      skill.pluginId === "audiogen@openai-curated-remote" &&
      skill.name === "audiogen:generate-audio"
    ) {
      parsedSkill.displayName = "Sound";
    }
    if (shortDescription) {
      parsedSkill.shortDescription = shortDescription;
    }

    return parsedSkill;
  });
}

const requestAllCodexModels = Effect.fn("requestAllCodexModels")(function* (
  client: CodexClient.CodexAppServerClient["Service"],
) {
  const models: ServerProviderModel[] = [];
  let cursor: string | null | undefined = undefined;

  do {
    const response: CodexSchema.V2ModelListResponse = yield* client.request(
      "model/list",
      cursor ? { cursor } : {},
    );
    models.push(...parseCodexModelListResponse(response));
    cursor = response.nextCursor;
  } while (cursor);

  return models;
});

const decodeCodexModelsCacheStamp = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ fetched_at: Schema.String })),
);

function codexModelsCacheFileName(
  environment: NodeJS.ProcessEnv | undefined,
  version: string | undefined,
) {
  const originator = codexAppServerEnvironment(environment).CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
  const partitionVersion =
    originator === undefined ? undefined : CODEX_CATALOG_PARTITION_VERSIONS.get(originator);
  if (partitionVersion === undefined) return "models_cache.json";
  return version !== undefined &&
    parseSemver(version) !== null &&
    compareSemverVersions(version, partitionVersion) < 0
    ? "models_cache.json"
    : `models_cache.${originator}.json`;
}

const readCodexModelsCacheFetchedAt = Effect.fn("readCodexModelsCacheFetchedAt")(function* (
  codexHome: string,
  fileName: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fileSystem.readFileString(path.join(codexHome, fileName)).pipe(Effect.option);
  return Option.flatMap(text, decodeCodexModelsCacheStamp).pipe(
    Option.flatMap((stamp) => DateTime.make(stamp.fetched_at)),
    Option.match({ onNone: () => Number.NaN, onSome: DateTime.toEpochMillis }),
  );
});

const withCodexDiscoveryDeadline = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  deadlineMs: number,
  timeoutMs = Infinity,
) {
  const remainingMs = Math.min(timeoutMs, deadlineMs - DateTime.toEpochMillis(yield* DateTime.now));
  if (remainingMs <= 0) return undefined;
  return yield* effect.pipe(
    Effect.timeoutOption(Duration.millis(remainingMs)),
    Effect.map(Option.getOrUndefined),
  );
});

/**
 * The backend tailors catalogs to clients. App-server refreshes its catalog
 * at startup, so wait for a write after this process started and then list again.
 */
const requestCodexChatGptModels = Effect.fn("requestCodexChatGptModels")(function* (input: {
  readonly client: CodexClient.CodexAppServerClient["Service"];
  readonly codexHome: string;
  readonly catalogFileName: string;
  readonly spawnedAtMs: number;
  readonly deadlineMs: number;
  readonly requireFresh?: boolean;
}) {
  const models = input.requireFresh
    ? undefined
    : yield* withCodexDiscoveryDeadline(requestAllCodexModels(input.client), input.deadlineMs);
  if (!input.requireFresh && models === undefined) return undefined;
  const readStamp = readCodexModelsCacheFetchedAt(input.codexHome, input.catalogFileName);
  const readValidStamp = input.requireFresh
    ? Effect.zipWith(readStamp, DateTime.now, (fetchedAtMs, now) =>
        fetchedAtMs <= DateTime.toEpochMillis(now) ? fetchedAtMs : Number.NaN,
      )
    : readStamp;
  const refreshed = yield* withCodexDiscoveryDeadline(
    readValidStamp.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(CODEX_CATALOG_REFRESH_POLL),
        until: (fetchedAtMs) => fetchedAtMs >= input.spawnedAtMs,
      }),
    ),
    input.deadlineMs,
    CODEX_CATALOG_REFRESH_TIMEOUT_MS,
  );
  if (refreshed === undefined) {
    if (input.requireFresh) return undefined;
    yield* Effect.logWarning(
      "Codex did not refresh its model catalog in time; using the cached catalog.",
    );
    return models;
  }
  return (
    (yield* withCodexDiscoveryDeadline(requestAllCodexModels(input.client), input.deadlineMs)) ??
    models
  );
});

/** Set originator at spawn; the pre-initialize refresh otherwise overwrites shared cache with plain-CLI models. */
export const codexAppServerEnvironment = (
  environment: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv => ({
  CODEX_INTERNAL_ORIGINATOR_OVERRIDE: CODEX_CLIENT_NAME,
  ...environment,
});

export function buildCodexInitializeParams(): CodexSchema.InitializeParams {
  return {
    clientInfo: {
      name: CODEX_CLIENT_NAME,
      title: CODEX_CLIENT_NAME,
      version: packageJson.version,
    },
    capabilities: {
      experimentalApi: true,
    },
  };
}

const codexProcessEnvironment = Effect.fn("codexProcessEnvironment")(function* (input: {
  readonly homePath?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}) {
  // Expand CODEX_HOME explicitly: spawn passes a literal ~ that Codex rejects.
  const resolvedHomePath = input.homePath
    ? expandHomePath(input.homePath, yield* HostProcess.HomeDirectory)
    : undefined;
  return {
    ...codexAppServerEnvironment(input.environment),
    ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
  };
});

export const withCodexAppServerClient = Effect.fn("withCodexAppServerClient")(function* (input: {
  readonly binaryPath: string;
  readonly homePath?: string | undefined;
  readonly launchArgs?: string | undefined;
  readonly trailingArgs?: ReadonlyArray<string> | undefined;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const CodexClient = yield* Effect.tryPromise({
    try: () => import("effect-codex-app-server/client"),
    catch: (cause) => new CodexErrors.CodexAppServerSpawnError({ cause }),
  });
  const environment = yield* codexProcessEnvironment(input);
  const spawnCommand = yield* resolveSpawnCommand(
    input.binaryPath,
    [...(yield* resolveCodexAppServerArgs(input)), ...(input.trailingArgs ?? [])],
    { env: environment, extendEnv: true },
  );
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: input.cwd,
        env: environment,
        extendEnv: true,
        forceKillAfter: CODEX_APP_SERVER_PROBE_FORCE_KILL_AFTER,
        shell: spawnCommand.shell,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new CodexErrors.CodexAppServerSpawnError({
            command: `${input.binaryPath} app-server`,
            cause,
          }),
      ),
    );
  const clientContext = yield* Layer.build(CodexClient.layerChildProcess(child));
  const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
    Effect.provide(clientContext),
  );
  const pluginSkillsReady = yield* makeCodexPluginSkillsReady(client);
  const initialize = yield* client.request("initialize", buildCodexInitializeParams());
  yield* client.notify("initialized", undefined);
  const listSkills = (cwd: string, forceReload = false) =>
    pluginSkillsReady.pipe(
      Effect.andThen(
        client.request("skills/list", { cwds: [cwd], ...(forceReload ? { forceReload } : {}) }),
      ),
      Effect.map((response) => parseCodexSkillsListResponse(response, cwd)),
    );
  return { client, initialize, pid: child.pid, listSkills };
});

// Codex runs git (ssh for ssh URLs) for plugin marketplaces at launch and exits without waiting
// for it, so stopping a short probe mid-fetch strands ssh in an SSH-agent request.
const CODEX_STARTUP_WORK_GRACE = Duration.minutes(1);

const codexProcessGroupIsBusy = Effect.fn("codexProcessGroupIsBusy")(
  function* (pid: number) {
    // Windows has no process groups or pgrep; closing the scope there kills the whole tree.
    if (yield* HostProcess.isWindows) return false;
    const { stdout } = yield* spawnAndCollect(
      "pgrep",
      ChildProcess.make("pgrep", ["-g", `${pid}`]),
    );
    return stdout.split("\n").some((line) => line.trim() !== "" && Number(line) !== pid);
  },
  Effect.orElseSucceed(() => false),
);

const stopCodexAfterStartupWork = (pid: number, processScope: Scope.Closeable) =>
  codexProcessGroupIsBusy(pid).pipe(
    Effect.repeat({ schedule: Schedule.spaced("500 millis"), while: (busy) => busy }),
    Effect.timeoutOption(CODEX_STARTUP_WORK_GRACE),
    Effect.ensuring(Scope.close(processScope, Exit.void)),
  );

// Usage is an enrichment: a failure or a slow answer degrades to "no usage this
// probe" rather than costing the account and models.
const readCodexRateLimits = (
  client: CodexClient.CodexAppServerClient["Service"],
  deadlineMs: number,
) =>
  Effect.zipWith(
    withCodexDiscoveryDeadline(client.request("account/rateLimits/read", null), deadlineMs),
    DateTime.now,
    (response, receivedAt): CodexRateLimitsProbe =>
      response
        ? {
            snapshot: response.rateLimits,
            rateLimitsByLimitId: response.rateLimitsByLimitId,
            resetCredits: response.rateLimitResetCredits,
            accountId: response.accountId,
            ordinaryUsageAllowed: response.ordinaryUsageAllowed,
            quotaReceivedAt: DateTime.formatIso(receivedAt),
          }
        : { failure: "Codex did not answer the usage request." },
  ).pipe(
    Effect.catch((error) =>
      Effect.logDebug("Codex rate-limit read failed.", { cause: error }).pipe(
        Effect.as<CodexRateLimitsProbe>({ failure: codexRateLimitsFailureMessage(error) }),
      ),
    ),
  );

export const probeCodexAppServerProvider = Effect.fn("probeCodexAppServerProvider")(
  function* (input: {
    readonly probeTimeoutMs: number;
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly launchArgs?: string;
    readonly trailingArgs?: ReadonlyArray<string>;
    readonly cwd: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly skipNativeUsage?: boolean;
    readonly routingCwd?: string;
    readonly startupWorkScope: Scope.Scope;
  }) {
    const spawnedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // Returning the snapshot must not wait for Codex's own startup work. Codex belongs to the
    // provider's scope, so closing the provider stops it even mid-probe, when the wait below
    // can no longer start in the already-closing scope.
    const processScope = yield* Scope.fork(input.startupWorkScope);
    let pid: number | undefined;
    yield* Effect.addFinalizer(() =>
      pid === undefined || input.routingCwd !== undefined
        ? Scope.close(processScope, Exit.void)
        : stopCodexAfterStartupWork(pid, processScope).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.forkIn(input.startupWorkScope),
            Effect.asVoid,
          ),
    );
    const opened = yield* withCodexAppServerClient(input).pipe(Scope.provide(processScope));
    pid = opened.pid;
    const { client, initialize } = opened;

    const versionMatch = initialize.userAgent.match(/\/([^\s]+)/);
    const version = versionMatch ? versionMatch[1] : undefined;
    const catalogFileName = codexModelsCacheFileName(input.environment, version);

    const accountResponse = yield* client.request("account/read", {});
    if (!accountResponse.account && accountResponse.requiresOpenaiAuth) {
      const signedOut: CodexAppServerProviderSnapshot = {
        account: accountResponse,
        version,
        models: [],
        skills: [],
      };
      return signedOut;
    }

    // Optional discovery must finish before the outer timeout can discard the account result.
    const deadlineMs = spawnedAtMs + input.probeTimeoutMs - CODEX_DISCOVERY_MARGIN_MS;
    const readConfig = (cwd?: string) =>
      withCodexDiscoveryDeadline(
        client.request("config/read", {
          includeLayers: false,
          ...(cwd === undefined ? {} : { cwd }),
        }),
        deadlineMs,
        CODEX_CONFIG_PROBE_TIMEOUT_MS,
      ).pipe(
        Effect.catch(() => Effect.logDebug("Codex config read failed.").pipe(Effect.as(undefined))),
      );
    const autoRouting = input.routingCwd !== undefined;
    const probeConfig = readConfig(input.routingCwd).pipe(
      Effect.flatMap((config) =>
        autoRouting && input.routingCwd !== input.cwd
          ? readConfig(input.cwd).pipe(Effect.map((startup) => ({ config, startup })))
          : Effect.succeed({ config, startup: config }),
      ),
    );
    const discovery = yield* Effect.all(
      [
        // Only account, config and model RPCs are issued by Auto. Opening a thread or
        // asking for MCP/skill discovery can load workspace integrations.
        autoRouting
          ? Effect.undefined
          : withCodexDiscoveryDeadline(opened.listSkills(input.cwd), deadlineMs),
        autoRouting
          ? Effect.undefined
          : accountResponse.account?.type === "chatgpt"
            ? requestCodexChatGptModels({
                client,
                codexHome: initialize.codexHome,
                catalogFileName,
                spawnedAtMs,
                deadlineMs,
              })
            : withCodexDiscoveryDeadline(requestAllCodexModels(client), deadlineMs),
        // The shared catalog must exclude config from the server's launch project.
        probeConfig.pipe(
          Effect.flatMap(({ config, startup }) => {
            // Only a confirmed native route may probe or publish the login's quota.
            const nativeUsage =
              !input.skipNativeUsage &&
              config !== undefined &&
              codexRoutesSpendNativeQuota(accountResponse, config.config) &&
              (!autoRouting ||
                (accountResponse.account?.type === "chatgpt" &&
                  isNativeCodexAutoRoute(startup?.config, input.environment ?? {}) &&
                  isNativeCodexAutoRoute(config.config, input.environment ?? {})));
            const readUsage: Effect.Effect<CodexRateLimitsProbe | undefined> = nativeUsage
              ? readCodexRateLimits(client, deadlineMs)
              : Effect.undefined;
            return readUsage.pipe(
              Effect.map((rateLimits) => ({
                config: config?.config,
                nativeUsage,
                rateLimits,
              })),
            );
          }),
        ),
        withCodexDiscoveryDeadline(
          client.request("configRequirements/read", undefined),
          deadlineMs,
          CODEX_CONFIG_PROBE_TIMEOUT_MS,
        ).pipe(
          Effect.catch(() =>
            Effect.logDebug("Codex config requirements read failed.").pipe(Effect.as(undefined)),
          ),
        ),
      ],
      { concurrency: "unbounded" },
    );
    const [skillsResponse, discoveredModels, { config, nativeUsage, rateLimits }, requirements] =
      discovery;

    // Auto uses a post-refresh model list on the same native connection that observed the quota.
    const models =
      autoRouting && nativeUsage
        ? yield* requestCodexChatGptModels({
            client,
            codexHome: initialize.codexHome,
            catalogFileName,
            spawnedAtMs,
            deadlineMs,
            requireFresh: true,
          })
        : discoveredModels;

    const cyberAccess = Option.getOrUndefined(decodeCodexCyberAccessConfig(config));
    return {
      account: accountResponse,
      endpoint: config ? codexCustomEndpoint(config) : undefined,
      // A config that could not be read cannot rule out a custom endpoint.
      endpointUnknown: config === undefined,
      nativeUsage,
      ...(rateLimits ? { rateLimits } : {}),
      version,
      models,
      reasoningEffort: config?.model_reasoning_effort ?? undefined,
      serviceTier: config?.service_tier ?? undefined,
      daybreakEnabled: config === undefined ? undefined : cyberAccess?.daybreak === true,
      // An unread config cannot rule out an API key with the programs turned off.
      cyberAccessProgramsUnavailable:
        accountResponse.account?.type === "apiKey" &&
        (config === undefined || cyberAccess?.features?.api_key_cyber_access_programs === false),
      skills: skillsResponse ?? [],
      supportedRuntimeModes: codexSupportedRuntimeModes(requirements),
    } satisfies CodexAppServerProviderSnapshot;
  },
);

/** Read native subscription allowance and its model catalog in the launch directory. */
export const probeCodexAutoRouting = Effect.fn("probeCodexAutoRouting")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: CodexSettings;
  readonly homeLayout?: CodexHomeLayout;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
}) {
  const { instanceId, settings, environment, cwd } = input;
  if (!settings.enabled || settings.setupMode === "managed") return undefined;
  const userArgs = resolveCodexLaunchArgs(settings.launchArgs, environment);
  const trailingArgs = codexAutoProbeConfigArgs(userArgs);
  if (!trailingArgs || !isNativeCodexAutoRoute({}, environment)) return undefined;
  // The server's shadow-home override is generated only after qualifying user flags.
  const launchArgs = input.homeLayout
    ? codexHomeLaunchArgs(yield* Path.Path, input.homeLayout, userArgs)
    : userArgs;
  const attemptedAt = DateTime.formatIso(yield* DateTime.now);
  const probeTimeoutMs = Math.min(
    CODEX_AUTH_PROBE_TIMEOUT_MS,
    resolveProviderProbeTimeoutMs("codex", CODEX_AUTH_PROBE_TIMEOUT_MS, environment),
  );
  const result = yield* Effect.gen(function* () {
    // A routed workspace probe stops Codex with its own scope instead of awaiting startup work.
    const startupWorkScope = yield* Scope.Scope;
    return yield* probeCodexAppServerProvider({
      probeTimeoutMs,
      binaryPath: settings.binaryPath,
      homePath: input.homeLayout?.effectiveHomePath ?? settings.homePath,
      launchArgs,
      trailingArgs,
      cwd: process.cwd(),
      routingCwd: cwd,
      environment: providerProbeEnvironment(environment),
      startupWorkScope,
    });
  }).pipe(
    Effect.timeoutOption(probeTimeoutMs),
    Effect.scoped,
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isNone(result)) return undefined;
  const { nativeUsage, account, rateLimits, models, serviceTier } = result.value;
  const accountIdentity =
    rateLimits && "accountId" in rateLimits ? rateLimits.accountId?.trim() : undefined;
  if (
    !nativeUsage ||
    account.account?.type !== "chatgpt" ||
    !rateLimits ||
    "failure" in rateLimits ||
    !accountIdentity ||
    typeof rateLimits.ordinaryUsageAllowed !== "boolean" ||
    models === undefined
  ) {
    return undefined;
  }
  const map = rateLimits.rateLimitsByLimitId;
  const hasMap = !!map && Object.keys(map).length > 0;
  const quota = makeCodexRoutingQuota({
    instanceId,
    probeId: NodeCrypto.randomUUID(),
    attemptedAt,
    probeCompletedAt: DateTime.formatIso(yield* DateTime.now),
    quotaReceivedAt: rateLimits.quotaReceivedAt,
    rateLimitsByLimitId: map,
    legacyRateLimit: rateLimits.snapshot,
    ordinaryUsageAllowed: rateLimits.ordinaryUsageAllowed,
    accountId: accountIdentity,
    models,
    // The legacy bucket can prove a block but cannot certify a complete set of model limits.
    ...(hasMap ? {} : { failureCode: "missing_map" as const }),
  });
  return {
    accountIdentity,
    quota,
    models: applyConfiguredCodexCyberAccess(
      applyConfiguredCodexServiceTier(models, serviceTier),
      result.value,
    ),
  };
});

// Old CLIs can exit before initialize reports the version needed for compatibility advice.
export const probeCodexCliVersion = Effect.fn("probeCodexCliVersion")(
  function* (input: {
    readonly binaryPath: string;
    readonly homePath?: string | undefined;
    readonly cwd: string;
    readonly environment?: NodeJS.ProcessEnv | undefined;
  }) {
    const environment = yield* codexProcessEnvironment(input);
    const spawnCommand = yield* resolveSpawnCommand(input.binaryPath, ["--version"], {
      env: environment,
      extendEnv: true,
    });
    const result = yield* spawnAndCollect(
      input.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: input.cwd,
        env: environment,
        extendEnv: true,
        forceKillAfter: CODEX_APP_SERVER_PROBE_FORCE_KILL_AFTER,
        shell: spawnCommand.shell,
      }),
    );
    if (result.code !== 0) return null;
    return CODEX_CLI_VERSION_PATTERN.exec(result.stdout)?.[1] ?? null;
  },
  (effect, input) =>
    effect.pipe(
      Effect.timeoutOption(
        resolveProviderProbeTimeoutMs("codex", DEFAULT_TIMEOUT_MS, input.environment),
      ),
    ),
  Effect.map(Option.getOrNull),
  Effect.catch((cause) =>
    Effect.logDebug("Codex --version fallback failed.", { cause }).pipe(Effect.as(null)),
  ),
);

export const resolveCodexAppServerArgs = Effect.fn("resolveCodexAppServerArgs")(function* (input: {
  readonly binaryPath: string;
  readonly homePath?: string | undefined;
  readonly launchArgs?: string | undefined;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}) {
  const version = codexUsesStrictConfig(input.launchArgs)
    ? yield* probeCodexCliVersion(input)
    : undefined;
  return codexAppServerArgs(input.launchArgs, version);
});

export const probeCodexSkillsForCwd = Effect.fn("probeCodexSkillsForCwd")(function* (input: {
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly launchArgs?: string;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv;
}) {
  const { listSkills } = yield* withCodexAppServerClient({
    ...input,
    environment: providerProbeEnvironment(input.environment ?? process.env),
  });
  return yield* listSkills(input.cwd);
});

// Long enough for a burst of workspace switches; short because the helper holds the user's
// binary open, and Windows refuses to overwrite or delete a running executable.
const CODEX_SKILLS_HELPER_IDLE_TTL = "30 seconds";

/** Reuses one app-server per launch identity; each read runs on the warm process. */
export const makeCodexAppServerHelper = Effect.fn("makeCodexAppServerHelper")(function* () {
  const helpers = yield* RcMap.make({
    lookup: (launch: {
      readonly binaryPath: string;
      readonly homePath?: string | undefined;
      readonly launchArgs?: string | undefined;
      readonly environment: NodeJS.ProcessEnv;
    }) => withCodexAppServerClient({ ...launch, cwd: process.cwd() }),
    idleTimeToLive: CODEX_SKILLS_HELPER_IDLE_TTL,
  });
  const invalidateAll = Effect.gen(function* () {
    const keys = Array.from(yield* RcMap.keys(helpers));
    yield* Effect.forEach(keys, (key) => RcMap.invalidate(helpers, key), { discard: true });
  });
  const withClient = Effect.fn("CodexAppServerHelper.withClient")(function* <A, E>(
    input: {
      readonly binaryPath: string;
      readonly homePath?: string | undefined;
      readonly launchArgs?: string | undefined;
      readonly environment?: NodeJS.ProcessEnv | undefined;
    },
    use: (
      opened: Effect.Success<ReturnType<typeof withCodexAppServerClient>>,
    ) => Effect.Effect<A, E>,
  ) {
    const launch = {
      binaryPath: input.binaryPath,
      ...(input.homePath !== undefined ? { homePath: input.homePath } : {}),
      ...(input.launchArgs !== undefined ? { launchArgs: input.launchArgs } : {}),
      environment: providerProbeEnvironment(input.environment ?? process.env),
    };
    // Retire helpers for a previous binary, home, credentials, or launch options.
    const stale = Array.from(yield* RcMap.keys(helpers)).filter(
      (key) => !Equal.equals(key, launch),
    );
    yield* Effect.forEach(stale, (key) => RcMap.invalidate(helpers, key), { discard: true });
    return yield* RcMap.get(helpers, launch).pipe(
      Effect.flatMap(use),
      Effect.scoped,
      // RcMap keeps a failed spawn, and a dead helper keeps failing; drop it so the retry respawns.
      Effect.onError(() => RcMap.invalidate(helpers, launch)),
      Effect.retry({ times: 1 }),
    );
  });
  return { withClient, invalidateAll };
});

/** Reuses one app-server per launch identity; each read passes its cwd and rescans from disk. */
export const makeCodexSkillsProbe = Effect.fn("makeCodexSkillsProbe")(function* (
  existingHelper?: Effect.Success<ReturnType<typeof makeCodexAppServerHelper>>,
) {
  const helper = existingHelper ?? (yield* makeCodexAppServerHelper());
  return Effect.fn("CodexSkillsProbe.probe")(function* (input: {
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly launchArgs?: string;
    readonly cwd: string;
    readonly environment?: NodeJS.ProcessEnv;
  }) {
    const { cwd, ...rest } = input;
    return yield* helper.withClient(rest, ({ listSkills }) => listSkills(cwd, true));
  });
});

export const probeCodexUsageLimits = Effect.fn("probeCodexUsageLimits")(function* (input: {
  readonly helper: Effect.Success<ReturnType<typeof makeCodexAppServerHelper>>;
  readonly codexSettings: CodexSettings;
  readonly environment?: NodeJS.ProcessEnv;
}) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!input.codexSettings.enabled) return undefined;
  const resolvedEnvironment = providerProbeEnvironment(input.environment ?? process.env);
  const probeTimeoutMs = resolveProviderProbeTimeoutMs(
    "codex",
    CODEX_AUTH_PROBE_TIMEOUT_MS,
    resolvedEnvironment,
  );
  const startedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
  const deadlineMs = startedAtMs + probeTimeoutMs - CODEX_DISCOVERY_MARGIN_MS;
  const launch = {
    binaryPath: input.codexSettings.binaryPath,
    homePath: input.codexSettings.homePath,
    launchArgs: resolveCodexLaunchArgs(input.codexSettings.launchArgs, resolvedEnvironment),
    environment: resolvedEnvironment,
  };
  return yield* input.helper
    .withClient(launch, ({ client }) =>
      Effect.gen(function* () {
        const [accountResponse, configResponse] = yield* Effect.all(
          [
            client.request("account/read", {}),
            withCodexDiscoveryDeadline(
              client.request("config/read", { includeLayers: false }),
              deadlineMs,
              CODEX_CONFIG_PROBE_TIMEOUT_MS,
            ).pipe(Effect.orElseSucceed(() => undefined)),
          ],
          { concurrency: 2 },
        );
        if (!accountResponse.account && accountResponse.requiresOpenaiAuth) {
          return undefined;
        }
        const email = codexAccountEmail(accountResponse.account);
        const baseAuth = email ? { email } : undefined;
        if (configResponse === undefined) {
          return {
            usageLimits: makeUnavailableUsageLimits({
              checkedAt,
              reason: "probeFailed",
              message: "Codex did not answer the config request.",
            }),
            ...(baseAuth ? { auth: baseAuth } : {}),
          };
        }
        if (!codexRoutesSpendNativeQuota(accountResponse, configResponse.config)) {
          return {
            usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
            ...(baseAuth ? { auth: baseAuth } : {}),
          };
        }
        const rateLimits = yield* readCodexRateLimits(client, deadlineMs);
        if ("failure" in rateLimits) {
          return {
            usageLimits: makeUnavailableUsageLimits({
              checkedAt,
              reason: "probeFailed",
              message: rateLimits.failure,
            }),
            ...(baseAuth ? { auth: baseAuth } : {}),
          };
        }
        const workspaceId = rateLimits.accountId?.trim() || undefined;
        const label = codexAccountAuthLabel(accountResponse.account, rateLimits.snapshot.planType);
        return {
          usageLimits: codexRateLimitsToLimits({
            snapshot: rateLimits.snapshot,
            rateLimitsByLimitId: rateLimits.rateLimitsByLimitId,
            resetCredits: rateLimits.resetCredits,
            checkedAt,
          }),
          auth: {
            ...(email ? { email } : {}),
            ...(workspaceId ? { workspaceId } : {}),
            ...(label ? { label } : {}),
          },
        };
      }),
    )
    .pipe(
      Effect.timeoutOption(Duration.millis(probeTimeoutMs)),
      Effect.map(
        Option.getOrElse(() =>
          makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: "Codex did not answer the usage request.",
          }),
        ),
      ),
      Effect.catch((error) =>
        Effect.succeed(
          makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: codexRateLimitsFailureMessage(error),
          }),
        ),
      ),
    );
});

const emptyCodexModelsFromSettings = (codexSettings: CodexSettings): ServerProvider["models"] =>
  appendCustomCodexModels([], codexSettings.customModels);

const CODEX_SLASH_COMMANDS: ServerProvider["slashCommands"] = [
  COMPACT_SLASH_COMMAND,
  {
    name: "goal",
    description: "Set a goal Codex keeps working toward until it is done",
    input: { hint: "Objective, or pause, resume, clear" },
  },
  {
    name: "feedback",
    description: "Send this thread and Codex logs to OpenAI",
    input: { hint: "Describe the issue (optional)" },
  },
];

const makePendingCodexProvider = Effect.fn("CodexProvider.makePendingCodexProvider")(function* (
  codexSettings: CodexSettings,
): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const models = emptyCodexModelsFromSettings(codexSettings);

  if (!codexSettings.enabled) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex is disabled in T3 Code settings.",
      },
    });
  }

  return buildServerProvider({
    presentation: CODEX_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    skills: [],
    slashCommands: CODEX_SLASH_COMMANDS,
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Codex provider status has not been checked in this session yet.",
    },
  });
});

const quotePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));

function accountProbeStatus(
  { account, rateLimits }: CodexAppServerProviderSnapshot,
  codexHome: string | undefined,
): {
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProvider["auth"];
  readonly message?: string;
} {
  const authLabel = codexAccountAuthLabel(
    account.account,
    rateLimits && "snapshot" in rateLimits ? rateLimits.snapshot.planType : undefined,
  );
  const authEmail = codexAccountEmail(account.account);
  const workspaceId =
    rateLimits && "accountId" in rateLimits ? rateLimits.accountId?.trim() : undefined;
  const auth = {
    status: account.account ? ("authenticated" as const) : ("unknown" as const),
    ...(account.account?.type ? { type: account.account?.type } : {}),
    ...(authLabel ? { label: authLabel } : {}),
    ...(authEmail ? { email: authEmail } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  } satisfies ServerProvider["auth"];

  if (account.account) {
    return { status: "ready", auth };
  }

  if (account.requiresOpenaiAuth) {
    return {
      status: "error",
      auth: { status: "unauthenticated" },
      message: codexHome
        ? `Codex CLI is not signed in. Sign in from Codex's provider settings, or run \`codex login\` with CODEX_HOME set to ${quotePath(codexHome)}.`
        : "Codex CLI is not signed in. Sign in from Codex's provider settings, or run `codex login`.",
    };
  }

  return { status: "ready", auth };
}

export const checkCodexProviderStatus = Effect.fn("checkCodexProviderStatus")(function* (
  codexSettings: CodexSettings,
  probe: (input: {
    readonly probeTimeoutMs: number;
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly launchArgs?: string;
    readonly cwd: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly skipNativeUsage?: boolean;
    readonly startupWorkScope: Scope.Scope;
  }) => Effect.Effect<
    CodexAppServerProviderSnapshot,
    CodexErrors.CodexAppServerError,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope
  > = probeCodexAppServerProvider,
  environment?: NodeJS.ProcessEnv,
  managedAuth?: ServerProvider["auth"],
  instanceId: ProviderInstanceId = defaultInstanceIdForDriver(ProviderDriverKind.make("codex")),
): Effect.fn.Return<
  ServerProviderDraft,
  ServerSettingsError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const resolvedEnvironment = providerProbeEnvironment(environment ?? process.env);
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const emptyModels = emptyCodexModelsFromSettings(codexSettings);
  const probeId = NodeCrypto.randomUUID();
  const probeBinding = beginQuotaProbe(instanceId, probeId);
  const failedQuota = (
    failureCode: "disabled" | "probe_failed" | "probe_timeout",
    completedAt: string,
  ) =>
    makeQualifiedQuota({
      instanceId,
      probeId,
      probeBinding,
      attemptedAt: checkedAt,
      probeCompletedAt: completedAt,
      failureCode: managedAuth ? "unsupported_account" : failureCode,
    });

  if (!codexSettings.enabled) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: false,
      checkedAt,
      models: emptyModels,
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex is disabled in T3 Code settings.",
        qualifiedQuota: failedQuota("disabled", checkedAt),
      },
    });
  }

  const probeTimeoutMs = resolveProviderProbeTimeoutMs(
    "codex",
    CODEX_AUTH_PROBE_TIMEOUT_MS,
    resolvedEnvironment,
  );
  const probeResult = yield* probe({
    probeTimeoutMs,
    binaryPath: codexSettings.binaryPath,
    homePath: codexSettings.homePath,
    launchArgs: resolveCodexLaunchArgs(codexSettings.launchArgs, resolvedEnvironment),
    cwd: process.cwd(),
    environment: resolvedEnvironment,
    ...(managedAuth ? { skipNativeUsage: true } : {}),
    // The provider's scope, not the probe's: it outlives this check and closes on shutdown.
    startupWorkScope: yield* Scope.Scope,
  }).pipe(
    // Process teardown can outlast the work budget without discarding a completed snapshot.
    Effect.timeoutOption(Duration.millis(probeTimeoutMs)),
    Effect.scoped,
    Effect.result,
  );

  if (Result.isFailure(probeResult)) {
    const error = probeResult.failure;
    const installed = !isCodexAppServerSpawnError(error);
    const version = installed
      ? yield* probeCodexCliVersion({
          binaryPath: codexSettings.binaryPath,
          homePath: codexSettings.homePath,
          cwd: process.cwd(),
          environment: resolvedEnvironment,
        })
      : null;
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: emptyModels,
      skills: [],
      slashCommands: CODEX_SLASH_COMMANDS,
      probe: {
        installed,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: installed
          ? `Codex app-server provider probe failed: ${error.message}.`
          : `Could not start Codex CLI (\`${codexSettings.binaryPath}\`). Check Settings → Providers → Codex → Command.` +
            (codexSettings.binaryPath === "codex"
              ? " Installing ChatGPT or Codex desktop may not add codex to PATH."
              : " Make sure the configured executable exists and can be run."),
        qualifiedQuota: failedQuota("probe_failed", DateTime.formatIso(yield* DateTime.now)),
      },
    });
  }

  if (Option.isNone(probeResult.success)) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: emptyModels,
      skills: [],
      slashCommands: CODEX_SLASH_COMMANDS,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Timed out while checking Codex app-server provider status.",
        qualifiedQuota: failedQuota("probe_timeout", DateTime.formatIso(yield* DateTime.now)),
      },
    });
  }

  const snapshot = probeResult.success.value;
  const accountStatus = managedAuth
    ? { status: "ready" as const, auth: managedAuth, message: undefined }
    : accountProbeStatus(
        snapshot,
        codexSettings.homePath
          ? expandHomePath(codexSettings.homePath, yield* HostProcess.HomeDirectory)
          : undefined,
      );
  // Sign-in guidance still applies when Codex itself says it needs an OpenAI login.
  const usageLimits =
    !snapshot.nativeUsage && !accountStatus.message
      ? makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" })
      : snapshot.rateLimits === undefined || "failure" in snapshot.rateLimits
        ? makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            ...(accountStatus.message ? { message: accountStatus.message } : {}),
            ...(snapshot.rateLimits ? { message: snapshot.rateLimits.failure } : {}),
          })
        : codexRateLimitsToLimits({
            snapshot: snapshot.rateLimits.snapshot,
            rateLimitsByLimitId: snapshot.rateLimits.rateLimitsByLimitId,
            resetCredits: snapshot.rateLimits.resetCredits,
            checkedAt,
          });

  return buildServerProvider({
    presentation: snapshot.supportedRuntimeModes
      ? { ...CODEX_PRESENTATION, supportedRuntimeModes: snapshot.supportedRuntimeModes }
      : CODEX_PRESENTATION,
    enabled: codexSettings.enabled,
    checkedAt,
    models: Function.pipe(
      appendCustomCodexModels(snapshot.models ?? [], codexSettings.customModels),
      applyPreferredCodexDefaultModel,
      (models) => applyConfiguredCodexReasoningEffort(models, snapshot.reasoningEffort),
      (models) => applyConfiguredCodexServiceTier(models, snapshot.serviceTier),
      (models) => applyConfiguredCodexCyberAccess(models, snapshot),
    ),
    skills: snapshot.skills,
    slashCommands: CODEX_SLASH_COMMANDS,
    probe: {
      installed: true,
      version: snapshot.version ?? null,
      status: snapshot.models === undefined ? "warning" : accountStatus.status,
      auth: {
        ...accountStatus.auth,
        ...(snapshot.endpoint ? { endpoint: snapshot.endpoint } : {}),
        ...(snapshot.endpointUnknown ? { endpointUnknown: true } : {}),
      },
      ...(accountStatus.message
        ? { message: accountStatus.message }
        : snapshot.models === undefined
          ? { message: "Codex did not return its model catalog in time." }
          : {}),
      ...(managedAuth ? {} : { usageLimits }),
      qualifiedQuota: makeQualifiedQuota({
        instanceId,
        probeId,
        probeBinding,
        attemptedAt: checkedAt,
        probeCompletedAt: DateTime.formatIso(yield* DateTime.now),
        ...(snapshot.models === undefined ? {} : { models: snapshot.models }),
        ...(managedAuth || snapshot.account.account?.type !== "chatgpt"
          ? { failureCode: "unsupported_account" as const }
          : snapshot.rateLimits === undefined || "failure" in snapshot.rateLimits
            ? { failureCode: "quota_unavailable" as const }
            : {
                rateLimitsByLimitId: snapshot.rateLimits.rateLimitsByLimitId,
                quotaReceivedAt: snapshot.rateLimits.quotaReceivedAt,
                ordinaryUsageAllowed: snapshot.rateLimits.ordinaryUsageAllowed,
                accountId: snapshot.rateLimits.accountId,
              }),
      }),
    },
  });
});

// Each check starts a codex app-server whose startup work outlives the probe. Healthy and
// signed-out instances update from turns, auth watches and explicit refreshes instead.
export const shouldRefreshCodexProviderOnInterval = (snapshot: ServerProvider): boolean =>
  snapshot.auth.status !== "unauthenticated" &&
  (snapshot.status !== "ready" || snapshot.usageLimits?.unavailable?.reason === "probeFailed");

export { makePendingCodexProvider };
