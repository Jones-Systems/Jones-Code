import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerInstallation,
  ServerSelfUpdateCapability,
} from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import { APP_BUILD_STARTED_AT, APP_SOURCE_SHA, APP_VERSION } from "./branding";
import {
  isJonesPreviewBuildPair,
  resolveJonesClientUpdateNotice,
} from "./jones/updates/versionSkew";
import {
  resolveJonesSourceCurrency,
  type JonesSourceCurrency,
} from "./jones/fleetUpdates/sourceCurrency";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "./hooks/useLocalStorage";
import type { MessageResolver } from "./i18n/messages";

export interface VersionMismatch {
  readonly clientVersion: string;
  readonly serverVersion: string;
  readonly hint: string;
  readonly clientBuildStartedAt?: string | undefined;
  readonly serverBuildStartedAt?: string | undefined;
  readonly clientSourceSha?: string | undefined;
  readonly serverSourceSha?: string | undefined;
}

const VERSION_MISMATCH_DISMISSALS_STORAGE_KEY = "t3code:version-mismatch-dismissals:v1";

const dismissedServerUpdateFailures = new WeakSet<ServerUpdateState>();

export function isServerUpdateFailureDismissed(state: ServerUpdateState): boolean {
  return state.status === "failed" && dismissedServerUpdateFailures.has(state);
}

export function dismissServerUpdateFailure(state: ServerUpdateState): void {
  if (state.status === "failed") dismissedServerUpdateFailures.add(state);
}

const VersionMismatchDismissalsSchema = Schema.Struct({
  keys: Schema.Array(Schema.String),
});

type VersionMismatchDismissals = typeof VersionMismatchDismissalsSchema.Type;

export function useVersionMismatchDismissals() {
  return useLocalStorage(
    VERSION_MISMATCH_DISMISSALS_STORAGE_KEY,
    { keys: [] },
    VersionMismatchDismissalsSchema,
  );
}

function normalizeVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function versionCore(version: string): string {
  return version.replace(/[-+].*$/, "");
}

const versionMismatchHint = msg(
  "Version mismatch. Try syncing the client and server to the same T3 Code version.",
);

export function resolveVersionMismatch(
  serverVersion: string | null | undefined,
  clientVersion: string = APP_VERSION,
  jonesCurrency: JonesSourceCurrency = "unknown",
  resolve: MessageResolver = mSource,
): VersionMismatch | null {
  const normalizedClientVersion = normalizeVersion(clientVersion);
  const normalizedServerVersion = normalizeVersion(serverVersion);
  if (!normalizedClientVersion || !normalizedServerVersion) {
    return null;
  }

  if (isJonesPreviewBuildPair(normalizedClientVersion, normalizedServerVersion)) {
    return jonesCurrency === "behind"
      ? {
          clientVersion: normalizedClientVersion,
          serverVersion: normalizedServerVersion,
          hint: "A newer Jones source is available. Use the qualified update controls for this host.",
        }
      : null;
  }

  const clientCore = versionCore(normalizedClientVersion);
  const serverCore = versionCore(normalizedServerVersion);
  const compareBuildVersions =
    parseSemver(normalizedClientVersion)?.prerelease[0] === "nightly" &&
    parseSemver(normalizedServerVersion)?.prerelease[0] === "nightly";
  const serverIsBehind =
    parseSemver(clientCore) && parseSemver(serverCore)
      ? compareSemverVersions(
          compareBuildVersions ? normalizedServerVersion : serverCore,
          compareBuildVersions ? normalizedClientVersion : clientCore,
        ) < 0
      : normalizedServerVersion !== normalizedClientVersion;
  if (!serverIsBehind) {
    return null;
  }

  return {
    clientVersion: normalizedClientVersion,
    serverVersion: normalizedServerVersion,
    hint: resolve(versionMismatchHint),
  };
}

export function resolveServerConfigClientUpdateNotice(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
) {
  const notice = resolveJonesClientUpdateNotice(
    serverConfig?.environment.serverVersion,
    APP_VERSION,
    {
      clientBuildStartedAt: APP_BUILD_STARTED_AT,
      serverBuildStartedAt: serverConfig?.environment.jonesBuildStartedAt,
      clientSourceSha: APP_SOURCE_SHA,
      serverSourceSha: serverConfig?.environment.jonesSource?.sha,
    },
  );
  return notice === null
    ? null
    : {
        ...notice,
        clientBuildStartedAt: APP_BUILD_STARTED_AT,
        serverBuildStartedAt: serverConfig?.environment.jonesBuildStartedAt,
      };
}

export function resolveServerConfigVersionMismatch(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
  resolve: MessageResolver = mSource,
): VersionMismatch | null {
  const mismatch = resolveVersionMismatch(
    serverConfig?.environment.serverVersion,
    APP_VERSION,
    resolveJonesSourceCurrency({
      installedSource: serverConfig?.environment.jonesSource?.sha,
      targetSource: APP_SOURCE_SHA,
    }),
  );
  return mismatch === null
    ? null
    : {
        ...mismatch,
        hint: resolve(versionMismatchHint),
        clientBuildStartedAt: APP_BUILD_STARTED_AT,
        serverBuildStartedAt: serverConfig?.environment.jonesBuildStartedAt,
        clientSourceSha: APP_SOURCE_SHA,
        serverSourceSha: serverConfig?.environment.jonesSource?.sha,
      };
}

export function resolveServerSelfUpdateCapability(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
): ServerSelfUpdateCapability | null {
  return serverConfig?.environment.capabilities.serverSelfUpdate ?? null;
}

export function supportsDesktopAppUpdate(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
): boolean {
  return serverConfig?.environment.capabilities.desktopAppUpdate === true;
}

export function supportsServerUpdateThreadContinuation(
  serverConfig: Pick<ServerConfig, "environment"> | null | undefined,
): boolean {
  return serverConfig?.environment.capabilities.serverUpdateThreadContinuation === true;
}

export function manualServerUpdateCommand(
  targetVersion: string,
  installation?: ServerInstallation,
): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  if (installation?.kind === "npm-global") {
    return `npm install --global --prefix ${quote(installation.prefix)} t3@${targetVersion}`;
  }
  if (installation?.kind === "t3-launcher") {
    // An inherited T3CODE_HOME would otherwise send the update to a home the launcher is not in.
    return `${quote(installation.launcher)} update --base-dir ${quote(installation.baseDir)} ${targetVersion}`;
  }
  const runner =
    installation?.kind === "pnpm-dlx" ? "pnpm dlx" : installation?.kind === "bunx" ? "bunx" : "npx";
  return `${runner} t3@${targetVersion}`;
}

export function serverUpdateGuidance(capability: ServerSelfUpdateCapability): string {
  return capability === "desktop-managed" ? "Update the desktop app" : "Update to stay in sync";
}

export function buildVersionMismatchDismissalKey(
  environmentId: EnvironmentId,
  mismatch: Pick<VersionMismatch, "clientVersion" | "serverVersion">,
): string {
  return `${environmentId}:${mismatch.clientVersion}:${mismatch.serverVersion}`;
}

function readVersionMismatchDismissals(): VersionMismatchDismissals {
  try {
    return (
      getLocalStorageItem(
        VERSION_MISMATCH_DISMISSALS_STORAGE_KEY,
        VersionMismatchDismissalsSchema,
      ) ?? { keys: [] }
    );
  } catch (error) {
    console.error("Could not read version-mismatch dismissals.", error);
    return { keys: [] };
  }
}

function writeVersionMismatchDismissals(document: VersionMismatchDismissals): void {
  try {
    setLocalStorageItem(
      VERSION_MISMATCH_DISMISSALS_STORAGE_KEY,
      document,
      VersionMismatchDismissalsSchema,
    );
  } catch (error) {
    console.error("Could not persist version-mismatch dismissals.", error);
  }
}

export function isVersionMismatchDismissed(dismissalKey: string | null | undefined): boolean {
  if (!dismissalKey) {
    return false;
  }
  return readVersionMismatchDismissals().keys.includes(dismissalKey);
}

export function dismissVersionMismatch(dismissalKey: string | null | undefined): void {
  if (!dismissalKey) {
    return;
  }
  const document = readVersionMismatchDismissals();
  if (document.keys.includes(dismissalKey)) {
    return;
  }
  writeVersionMismatchDismissals({
    keys: [...document.keys, dismissalKey],
  });
}
