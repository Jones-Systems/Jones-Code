import {
  SERVICE_LAUNCHER_PROTOCOL,
  type ServiceLauncherContext,
} from "../../cloud/serviceProtocol.ts";

const isJonesPreview = (version: string) => version.includes("-preview.");

/**
 * Jones main previews install only through the qualified flow, whose launcher restores its paired
 * backup while it owns the stopped home. Upstream's launcher-version floor covers the unqualified
 * rollback, so it must not refuse a qualified install.
 */
export const rollsBackQualified = (input: {
  readonly launcher: ServiceLauncherContext;
  readonly launcherProtocol: number;
  readonly targetVersion: string;
}): boolean =>
  isJonesPreview(input.targetVersion) &&
  input.launcherProtocol === SERVICE_LAUNCHER_PROTOCOL &&
  input.launcher.protocol === SERVICE_LAUNCHER_PROTOCOL &&
  input.launcher.qualifiedUpdatesProtocol === 1 &&
  input.launcher.qualifiedRecoveryProtocol === 1;

const APP_LAUNCHER =
  /^(.*)\/Jones Code\.app\/Contents\/MacOS\/[^/]+ \1\/Jones Code\.app\/Contents\/Resources\/app\.asar\/apps\/server\/dist\/bin\.mjs$/;
const APP_IMAGE = /\/runtime\/versions\/([^/]+)\/Jones Code\.app\/Contents\/MacOS\/[^/]+$/;

/**
 * The version of a running Mac launcher whose `t3` opened the Jones app, so that neither its
 * command nor its files name `t3`. `files` are the ones the process maps, by physical path.
 * Undefined for any other launcher, and null unless both agree on one runtime.
 */
export function appLauncherVersion(
  launchedAs: string,
  files: ReadonlyArray<string>,
): string | null | undefined {
  const root = APP_LAUNCHER.exec(launchedAs)?.[1];
  if (root === undefined) return launchedAs.includes("/Jones Code.app/") ? null : undefined;
  const versions = new Set(files.flatMap((file) => APP_IMAGE.exec(file)?.[1] ?? []));
  const [version] = versions;
  if (version === undefined || versions.size > 1) return null;
  // The launch agent's copy opens the app through a link, so only the mapped file names its runtime.
  return root.endsWith(`/runtime/versions/${version}`) || root.endsWith("/runtime/service-launcher")
    ? version
    : null;
}

/** Why the running launcher cannot install a Jones build; null when its version is unknown. */
export const unsafeLauncher = (running: string | null): string =>
  running === null
    ? "Could not verify that the running service launcher can safely roll back this update."
    : `The running t3@${running} service launcher can damage the database if an update rolls back.`;

/**
 * What to do when a Jones build cannot install under the running launcher. Upstream's steps name
 * its own service, and `t3 update` refuses Jones builds. Undefined for upstream's builds.
 */
export function launcherRefreshSteps(
  targetVersion: string,
  serviceUnit: string | undefined,
): ReadonlyArray<string> | undefined {
  if (!isJonesPreview(targetVersion)) return undefined;
  const service = serviceUnit?.replace(/\.plist$/, "");
  return [
    "Nothing was stopped or changed.",
    `First refresh the launcher of ${service ? `\`${service}\`` : "this server"} to ${targetVersion}, then install this update again.`,
    'Follow "Refresh an old launcher" in docs/operations/persistent-hosts.md, from a terminal outside Jones Code.',
    "Do not use `t3 update` or `t3 service install` for this.",
  ];
}
