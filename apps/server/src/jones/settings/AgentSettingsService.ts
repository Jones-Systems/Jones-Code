import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  isNullableProjectSettingsOverride,
  ProjectSettingsOverrides,
  ServerSettings,
  ServerSettingsError,
  ServerSettingsPatch,
  type ProjectScopedServerSettingKey,
} from "@t3tools/contracts/settings";
import { redactConfiguredUrl } from "@t3tools/shared/httpObservability";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Theme from "../../environmentTheme.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as Settings from "../../serverSettings.ts";
import { AgentSettingsEntries } from "./AgentSettingsProtocol.ts";
import { agentSettingsPolicy, isProjectSetting, settingAccess } from "./AgentSettingsPolicy.ts";
import {
  agentRedactedSettings,
  CredentialSettingsError,
  isRecord,
  prepareDeviceHosts,
  prepareProviderMap,
} from "./AgentSettingsSecrets.ts";

export class AgentSettingsError extends Schema.TaggedError<AgentSettingsError>()(
  "AgentSettingsError",
  {
    code: Schema.Literals([
      "unknown_setting",
      "excluded_setting",
      "read_only",
      "not_project_scoped",
      "project_not_found",
      "invalid_value",
      "invalid_update",
      "protected_field",
      "credential_in_use",
      "invalid_theme",
      "settings_unavailable",
    ]),
    key: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    const name = this.key === undefined ? "Setting" : `Setting ${this.key}`;
    switch (this.code) {
      case "unknown_setting":
        return "Unknown settings key.";
      case "excluded_setting":
        return `${name} is excluded from agent settings.`;
      case "read_only":
        return `${name} is read-only.`;
      case "not_project_scoped":
        return `${name} is unavailable at project scope.`;
      case "project_not_found":
        return "The project was not found.";
      case "invalid_value":
        return `${name} has an invalid value.`;
      case "invalid_update":
        return "Provide a nonempty set or reset. A key can appear in only one.";
      case "protected_field":
        return `${name} includes a protected field. Use the corresponding Settings screen to change credentials or provider launch configuration.`;
      case "credential_in_use":
        return `${name} would remove a stored credential or change its destination.`;
      case "invalid_theme":
        return "Choose a built-in or published theme.";
      case "settings_unavailable":
        return "The server could not complete the settings operation.";
    }
  }
}

type Scope = { readonly projectId?: ProjectId };
type Read = Scope & { readonly keys?: ReadonlyArray<string>; readonly writableOnly?: boolean };
type Update = Scope & {
  readonly set?: Readonly<Record<string, unknown>>;
  readonly reset?: ReadonlyArray<string>;
};
type Entries = typeof AgentSettingsEntries.Type;

export class AgentSettingsService extends Context.Service<
  AgentSettingsService,
  {
    readonly read: (input: Read) => Effect.Effect<Entries, AgentSettingsError>;
    readonly update: (input: Update) => Effect.Effect<Entries, AgentSettingsError>;
  }
>()("t3/jones/settings/AgentSettingsService") {}

const policyKeys = Object.keys(agentSettingsPolicy);
const projectKeys = Object.keys(ProjectSettingsOverrides.fields);
const encodeSettings = Schema.encodeSync(ServerSettings);
const decodeProjectId = Schema.decodeEffect(ProjectId);
const decodePatch = Schema.decodeUnknownEffect(ServerSettingsPatch);
const decodeOverrides = Schema.decodeUnknownEffect(ProjectSettingsOverrides);
const isAgentSettingsError = Schema.is(AgentSettingsError);
const isCredentialSettingsError = Schema.is(CredentialSettingsError);
const encodeDefaults = encodeSettings(DEFAULT_SERVER_SETTINGS);
const defaults: Readonly<Record<string, unknown>> = {
  ...encodeDefaults,
  defaultThreadEnvMode: DEFAULT_SERVER_SETTINGS.defaultThreadEnvMode,
  idleCompaction: globalIdleCompaction(DEFAULT_SERVER_SETTINGS),
  usageModelFilter: null,
};

const readOwn = (record: Readonly<Record<string, unknown>> | undefined, key: string): unknown =>
  record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;

const nullableProjectKeys = new Set(
  projectKeys.filter(
    (key) =>
      key !== "providerInstances" &&
      key !== "repoFreshnessCadenceSeconds" &&
      isNullableProjectSettingsOverride(key as ProjectScopedServerSettingKey),
  ),
);

// Project scripts can contain inline credentials, and preview URLs can carry signed parameters.
function redactScripts(value: unknown) {
  if (!Array.isArray(value)) return value;
  return value.map((script: unknown) => {
    if (!isRecord(script)) return script;
    const { command: _command, previewUrl, ...metadata } = script;
    return {
      ...metadata,
      ...(typeof previewUrl === "string" ? { previewUrl: redactConfiguredUrl(previewUrl) } : {}),
    };
  });
}

function filteredOverrides(value: unknown) {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([id, entry]) => {
      if (!isRecord(entry)) return [];
      const allowed = Object.entries(entry).flatMap(([key, value]) => {
        const access = settingAccess(key, true);
        if (!isProjectSetting(key) || access === undefined || access === "excluded") return [];
        if (key === "providerInstances" && isRecord(value) && Object.keys(value).length === 0)
          return [];
        return [[key, key === "defaultProjectScripts" ? redactScripts(value) : value]];
      });
      return allowed.length > 0 ? [[id, Object.fromEntries(allowed)]] : [];
    }),
  );
}

function view(settings: ServerSettings) {
  const redacted = encodeSettings(agentRedactedSettings(settings));
  return {
    ...redacted,
    defaultProjectScripts: redactScripts(redacted.defaultProjectScripts),
    projectScriptOverrides: Object.fromEntries(
      Object.entries(redacted.projectScriptOverrides ?? {}).map(([id, scripts]) => [
        id,
        redactScripts(scripts),
      ]),
    ),
    projectSettingsOverrides: filteredOverrides(redacted.projectSettingsOverrides),
  };
}

function comparableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    isRecord(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

function entriesFor(
  settings: ServerSettings,
  keys: ReadonlyArray<string>,
  projectId?: ProjectId,
): Entries {
  const redacted = view(settings);
  const override =
    projectId === undefined ? undefined : redacted.projectSettingsOverrides[projectId];
  return {
    ...(projectId === undefined ? {} : { projectId }),
    entries: keys.flatMap((key) => {
      const access = settingAccess(key, projectId !== undefined);
      if (access !== "read_write" && access !== "read_only") return [];
      const value = readOwn(projectId === undefined ? redacted : override, key);
      return [
        {
          key,
          access,
          projectScopable: isProjectSetting(key),
          value: value ?? null,
          state:
            projectId === undefined
              ? comparableJson(value ?? null) === comparableJson(defaults[key] ?? null)
                ? "default"
                : "overridden"
              : value === undefined
                ? "inherited"
                : "overridden",
        },
      ];
    }),
  };
}

function accessError(
  key: string,
  project: boolean,
  write: boolean,
): AgentSettingsError | undefined {
  const access = settingAccess(key, project);
  if (access === undefined) return new AgentSettingsError({ code: "unknown_setting" });
  if (access === "excluded") return new AgentSettingsError({ code: "excluded_setting", key });
  if (write && access === "read_only") return new AgentSettingsError({ code: "read_only", key });
  if (project && !isProjectSetting(key))
    return new AgentSettingsError({ code: "not_project_scoped", key });
  return undefined;
}

// These transformations run within the service operation's span and the settings write lock.
const checkKeys = Effect.fnUntraced(function* (
  keys: ReadonlyArray<string>,
  project: boolean,
  write: boolean,
) {
  for (const key of keys) {
    const problem = accessError(key, project, write);
    if (problem !== undefined) return yield* problem;
  }
});

const writableProjectKeys = projectKeys.filter((key) => accessError(key, true, true) === undefined);

const projectEntry = Effect.fnUntraced(function* (
  stored: unknown,
  set: Readonly<Record<string, unknown>>,
  reset: ReadonlyArray<string>,
) {
  yield* checkKeys([...Object.keys(set), ...reset], true, true);
  const next = isRecord(stored) ? { ...stored } : {};
  const cleared = new Set(reset);
  const updates = Object.fromEntries(
    Object.entries(set).filter(([key, value]) => {
      if (value !== null || nullableProjectKeys.has(key)) return true;
      cleared.add(key);
      return false;
    }),
  );
  const decoded = yield* decodeOverrides(updates, { onExcessProperty: "error" }).pipe(
    Effect.mapError(
      (cause) =>
        new AgentSettingsError({ code: "invalid_value", key: "projectSettingsOverrides", cause }),
    ),
  );
  if (Object.keys(updates).some((key) => readOwn(decoded, key) === undefined))
    return yield* new AgentSettingsError({
      code: "invalid_value",
      key: "projectSettingsOverrides",
    });
  for (const key of cleared) delete next[key];
  // An explicit empty provider map clears the value; absent is a legacy client omitting it.
  if (
    cleared.has("providerInstances") &&
    isRecord(stored) &&
    Object.hasOwn(stored, "providerInstances")
  )
    next.providerInstances = {};
  return { ...next, ...decoded };
});

const mergeReplacementKeys = [
  "offeredSourceControlProviders",
  "sourceControlWritingStyle",
] as const;

const make = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const themes = yield* Theme.EnvironmentThemeService;

  const requireProject = Effect.fn("AgentSettingsService.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .get(projectId)
      .pipe(
        Effect.mapError((cause) => new AgentSettingsError({ code: "settings_unavailable", cause })),
      );
    if (Option.isNone(project)) return yield* new AgentSettingsError({ code: "project_not_found" });
  });

  // Alias and canonical updates use the same per-project patch, preserving unrelated keys.
  const preparePatch = Effect.fn("AgentSettingsService.preparePatch")(function* (
    current: ServerSettings,
    { projectId, set = {}, reset = [] }: Update,
    keys: ReadonlyArray<string>,
  ) {
    const raw = encodeSettings(current);
    const resetting = new Set(reset);
    const patch: Record<string, unknown> = {};
    const replace: Array<
      "favorites" | "providerModelPreferences" | (typeof mergeReplacementKeys)[number]
    > = mergeReplacementKeys.filter((key) => resetting.has(key));
    const projectPatches = new Map<string, Record<string, unknown>>();
    const applyProject = Effect.fnUntraced(function* (
      id: string,
      values: Record<string, unknown>,
      clears: ReadonlyArray<string>,
      verify: boolean,
    ) {
      if (verify) {
        const parsed = yield* decodeProjectId(id).pipe(
          Effect.mapError((cause) => new AgentSettingsError({ code: "project_not_found", cause })),
        );
        yield* requireProject(parsed);
      }
      const saved = projectPatches.get(id) ?? readOwn(raw.projectSettingsOverrides, id);
      projectPatches.set(id, yield* projectEntry(saved, values, clears));
    });

    if (projectId !== undefined) {
      yield* applyProject(projectId, set, reset, true);
    } else {
      // Canonical overrides take precedence when a patch also carries a legacy map.
      const ordered = keys.includes("projectSettingsOverrides")
        ? [...keys.filter((key) => key !== "projectSettingsOverrides"), "projectSettingsOverrides"]
        : keys;
      for (const key of ordered) {
        const doReset = resetting.has(key);
        const value = doReset ? defaults[key] : set[key];
        switch (key) {
          case "projectSettingsOverrides": {
            const entries = doReset ? (raw.projectSettingsOverrides ?? {}) : value;
            if (!isRecord(entries))
              return yield* new AgentSettingsError({ code: "invalid_value", key });
            for (const [id, entry] of Object.entries(entries)) {
              if (doReset || entry === null)
                yield* applyProject(id, {}, writableProjectKeys, !doReset);
              else if (isRecord(entry)) yield* applyProject(id, entry, [], true);
              else return yield* new AgentSettingsError({ code: "invalid_value", key });
            }
            break;
          }
          case "projectAutoPullOverrides":
          case "projectAgentBrowserAccessOverrides": {
            const target =
              key === "projectAutoPullOverrides" ? "defaultAutoPull" : "enableAgentBrowserAccess";
            const entries = doReset ? raw[key] : value;
            if (!isRecord(entries))
              return yield* new AgentSettingsError({ code: "invalid_value", key });
            for (const [id, entry] of Object.entries(entries)) {
              if (doReset || entry === null) yield* applyProject(id, {}, [target], !doReset);
              else yield* applyProject(id, { [target]: entry }, [], true);
            }
            break;
          }
          case "providerInstances":
          case "textGenerators":
          case "easDeviceHosts":
          case "simlockDeviceHosts":
            patch[key] = yield* Effect.try({
              try: () =>
                key === "providerInstances" || key === "textGenerators"
                  ? prepareProviderMap(key, raw[key], value, doReset)
                  : prepareDeviceHosts(key, raw[key], value),
              catch: (cause) =>
                isCredentialSettingsError(cause)
                  ? new AgentSettingsError({ code: cause.code, key })
                  : new AgentSettingsError({ code: "invalid_value", key, cause }),
            });
            break;
          // Only a person using Settings can activate a proposal or change existing holds.
          case "usagePauseRules":
            if (
              !doReset &&
              (!isRecord(value) || Object.keys(value).length !== 1 || !("proposal" in value))
            )
              return yield* new AgentSettingsError({ code: "invalid_value", key });
            patch[key] = {
              rules: current.usagePauseRules.rules,
              proposal: doReset ? null : isRecord(value) ? value.proposal : null,
            };
            break;
          case "usagePriceOverrides":
          case "usageModelAliases":
            patch[key] = doReset
              ? Object.fromEntries(Object.keys(raw[key] ?? {}).map((name) => [name, null]))
              : value;
            break;
          case "favorites":
          case "providerModelPreferences":
            if (value === null) replace.push(key);
            else patch[key] = value;
            break;
          case "compactIdleThreads":
            if (doReset && !keys.includes("idleCompaction"))
              patch.idleCompaction = defaults.idleCompaction;
            else if (!doReset) patch[key] = value;
            break;
          default:
            patch[key] = value;
        }
      }
    }
    if (projectPatches.size > 0)
      patch.projectSettingsOverrides = Object.fromEntries(projectPatches);
    const decoded = yield* decodePatch(patch, { onExcessProperty: "error" }).pipe(
      Effect.mapError(
        (cause) =>
          new AgentSettingsError({
            code: "invalid_value",
            cause,
            ...(keys.length === 1 && keys[0] !== undefined ? { key: keys[0] } : {}),
          }),
      ),
    );
    return { patch: decoded, replace };
  });

  const read = Effect.fn("AgentSettingsService.read")(function* (input: Read) {
    const project = input.projectId !== undefined;
    const keys =
      input.keys === undefined ? (project ? projectKeys : policyKeys) : [...new Set(input.keys)];
    if (input.keys !== undefined) yield* checkKeys(keys, project, false);
    if (input.projectId !== undefined) yield* requireProject(input.projectId);
    const selected = keys.filter((key) => {
      const access = settingAccess(key, project);
      return access === "read_write" || (access === "read_only" && input.writableOnly !== true);
    });
    const current = yield* settings.getSettings.pipe(
      Effect.catchTags({
        ServerSettingsError: (cause) =>
          Effect.fail(new AgentSettingsError({ code: "settings_unavailable", cause })),
      }),
    );
    return entriesFor(current, selected, input.projectId);
  });

  const update = Effect.fn("AgentSettingsService.update")(function* (input: Update) {
    const set = Object.keys(input.set ?? {});
    const reset = [...new Set(input.reset ?? [])];
    const keys = [...set, ...reset];
    if (keys.length === 0 || reset.some((key) => set.includes(key)))
      return yield* new AgentSettingsError({ code: "invalid_update" });
    yield* checkKeys(keys, input.projectId !== undefined, true);
    // Theme validation and persistence share the publisher's lock and timestamp ordering.
    const save = (themePatch: ServerSettingsPatch = {}) =>
      settings
        .updateSettings({}, (current) =>
          preparePatch(current, input, keys).pipe(
            Effect.map((plan) => ({ ...plan, patch: { ...plan.patch, ...themePatch } })),
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath: "settings.json",
                  operation: "write-file",
                  cause,
                }),
            ),
          ),
        )
        .pipe(
          Effect.catchTags({
            ServerSettingsError: (cause) =>
              Effect.fail(
                isAgentSettingsError(cause.cause)
                  ? cause.cause
                  : new AgentSettingsError({ code: "settings_unavailable", cause }),
              ),
          }),
        );
    let saved: ServerSettings;
    if (keys.includes("defaultTheme") || keys.includes("defaultAppearance")) {
      const themeInputs = {
        ...(set.includes("defaultTheme") ? { defaultTheme: input.set?.defaultTheme } : {}),
        ...(set.includes("defaultAppearance")
          ? { defaultAppearance: input.set?.defaultAppearance }
          : {}),
      };
      const decoded = yield* decodePatch(themeInputs).pipe(
        Effect.mapError((cause) => new AgentSettingsError({ code: "invalid_value", cause })),
      );
      saved = yield* themes
        .withSelection(
          {
            themeId: reset.includes("defaultTheme") ? "" : decoded.defaultTheme,
            appearance: reset.includes("defaultAppearance") ? "" : decoded.defaultAppearance,
          },
          save,
        )
        .pipe(
          Effect.catchTags({
            EnvironmentThemeRefusedError: (cause) =>
              Effect.fail(new AgentSettingsError({ code: "invalid_theme", cause })),
          }),
        );
    } else {
      saved = yield* save();
    }
    return entriesFor(saved, keys, input.projectId);
  });
  return AgentSettingsService.of({ read, update });
});

export const layer = Layer.effect(AgentSettingsService, make);
