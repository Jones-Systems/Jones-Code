import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";

/**
 * Keeps the provider configuration a running server last trusted while settings.json cannot be:
 * the instances, the secret providers behind them, and each project's enabled instances. Every
 * other setting keeps its restrictive fallback, and with nothing trusted yet the fallback is
 * returned as it is, so a cold start on a broken file stays restrictive.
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
     */
    settle: (settings: ServerSettings, fileTrusted: boolean) =>
      Effect.sync((): ServerSettings => {
        if (fileTrusted) {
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
