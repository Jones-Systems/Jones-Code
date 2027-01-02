// oxlint-disable effecttsgo/node-builtin-import -- Imported by the detached launcher: keep this boundary on Node built-ins.
// The two Mac desktop builds a service host can run, and what proves the Developer ID signed one.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const AD_HOC_MAC_WORKFLOW = ".github/workflows/artifact-desktop-mac.yml" as const;
export const SIGNED_MAC_WORKFLOW = ".github/workflows/jones-desktop-signing.yml" as const;
export const SIGNED_MAC_ARTIFACT = "desktop-mac-production-arm64";
export const SIGNED_MAC_BUNDLE_ID = "com.jonessystems.jonescode";
export const SIGNED_MAC_TEAM_ID = "2CUPSQS986";

/** The same designated requirement the signing workflow and the laptop's native helper enforce. */
export const SIGNED_MAC_REQUIREMENT =
  `identifier "${SIGNED_MAC_BUNDLE_ID}" and anchor apple generic ` +
  "and certificate 1[field.1.2.840.113635.100.6.2.6] exists " +
  "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists " +
  `and certificate leaf[subject.OU] = "${SIGNED_MAC_TEAM_ID}"`;

export type DesktopMacWorkflow = typeof AD_HOC_MAC_WORKFLOW | typeof SIGNED_MAC_WORKFLOW;

export const isDesktopMacWorkflow = (workflow: unknown): workflow is DesktopMacWorkflow =>
  workflow === AD_HOC_MAC_WORKFLOW || workflow === SIGNED_MAC_WORKFLOW;

export const isSignedMacWorkflow = (workflow: unknown): workflow is typeof SIGNED_MAC_WORKFLOW =>
  workflow === SIGNED_MAC_WORKFLOW;

/** What a build's own ARTIFACT.json must claim. The app's signature is checked separately. */
export const claimsSignedMacBuild = (manifest: Readonly<Record<string, unknown>>): boolean =>
  manifest.signed === true &&
  manifest.notarized === true &&
  manifest.bundleIdentifier === SIGNED_MAC_BUNDLE_ID &&
  manifest.teamId === SIGNED_MAC_TEAM_ID;

/**
 * Proves an app on disk is the notarized production build. `run` rejects when a command fails.
 *
 * `xcrun stapler` would need developer tools on the host, and without them macOS opens an install
 * dialog nobody at a headless Mac answers. The stapled ticket is the bundle's own
 * `Contents/CodeResources`; Gatekeeper reads it, and `notarized` holds only for an accepted ticket.
 */
export async function verifySignedMacApp(
  app: string,
  run: (command: string, args: ReadonlyArray<string>) => Promise<unknown>,
): Promise<void> {
  const ticket = await NodeFSP.lstat(NodePath.join(app, "Contents", "CodeResources")).catch(
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return undefined;
      throw cause;
    },
  );
  if (ticket === undefined || !ticket.isFile() || ticket.size === 0)
    throw new Error("The production app has no stapled notarization ticket.");
  await run("/usr/sbin/spctl", ["--assess", "--type", "execute", app]);
  await run("/usr/bin/codesign", [
    "--verify",
    "--deep",
    "--strict",
    "-R",
    `=${SIGNED_MAC_REQUIREMENT} and notarized`,
    app,
  ]);
}
