import type { ServerSettings } from "@t3tools/contracts/settings";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { decodePersistedServerSettings } from "../../ServerSettingsPersistence.ts";

const parseJson = Schema.decodeUnknownOption(fromLenientJson(Schema.Unknown));
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/**
 * The provider configuration a refused settings file still states, when that part reads on
 * its own. One bad value anywhere refuses the whole file, and a server starting on it would
 * otherwise run the built-in instances on their default homes: another account than the one
 * saved under the same name. Undefined when the providers themselves cannot be read.
 */
export const readableProviders = (
  raw: string,
  managed: Parameters<typeof decodePersistedServerSettings>[1],
):
  | Pick<ServerSettings, "providerInstances" | "secretProviders" | "projectSettingsOverrides">
  | undefined => {
  const file = Option.getOrUndefined(parseJson(raw));
  if (!Predicate.isObject(file)) return undefined;
  const projects = file.projectSettingsOverrides;
  const stated = {
    providerInstances: file.providerInstances,
    secretProviders: file.secretProviders,
    projectSettingsOverrides: Predicate.isObject(projects)
      ? Object.fromEntries(
          Object.entries(projects).flatMap(([id, overrides]) =>
            Predicate.isObject(overrides) && overrides.providerInstances !== undefined
              ? [[id, { providerInstances: overrides.providerInstances }]]
              : [],
          ),
        )
      : undefined,
  };
  const { settings, settingsFileTrusted } = decodePersistedServerSettings(
    encodeJson(stated),
    managed,
  );
  if (!settingsFileTrusted) return undefined;
  const { providerInstances, secretProviders, projectSettingsOverrides } = settings;
  return { providerInstances, secretProviders, projectSettingsOverrides };
};

/**
 * Keeps the provider configuration a running server last trusted while settings.json cannot be:
 * the instances, the secret providers behind them, and each project's enabled instances. Every
 * other setting keeps its restrictive fallback. With nothing trusted yet, a cold start runs on
 * the providers the broken file still states, or on the fallback when it states none.
 */
export const makeProviderContinuity = () => {
  let trusted: ServerSettings | undefined;
  return {
    /** A settings revision read from a trusted file, or just saved. */
    remember: (settings: ServerSettings) =>
      Effect.sync(() => {
        trusted = settings;
      }),
    /**
     * The settings to hand out for a load: a trusted load is remembered and returned, and an
     * untrusted one gets the last trusted provider configuration laid over its fallback.
     * `providersRead` marks an untrusted load whose providers were still readable: a server
     * that has nothing better runs on them, and keeps them if the file gets worse.
     */
    settle: (settings: ServerSettings, fileTrusted: boolean, providersRead = false) =>
      Effect.sync((): ServerSettings => {
        if (fileTrusted || (providersRead && trusted === undefined)) {
          trusted = settings;
          return settings;
        }
        if (trusted === undefined) return settings;
        const projectSettingsOverrides = { ...settings.projectSettingsOverrides };
        for (const [projectId, overrides] of Object.entries(trusted.projectSettingsOverrides)) {
          if (overrides?.providerInstances === undefined) continue;
          Object.assign(projectSettingsOverrides, {
            [projectId]: {
              ...projectSettingsOverrides[projectId as keyof typeof projectSettingsOverrides],
              providerInstances: overrides.providerInstances,
            },
          });
        }
        return {
          ...settings,
          providerInstances: trusted.providerInstances,
          secretProviders: trusted.secretProviders,
          projectSettingsOverrides,
        };
      }),
  };
};
export type ProviderContinuity = ReturnType<typeof makeProviderContinuity>;
