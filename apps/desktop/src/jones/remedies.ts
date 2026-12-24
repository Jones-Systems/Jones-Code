/**
 * Jones recovery guidance for desktop startup failures. Upstream's releases page, `t3 update`
 * and `npx t3@latest` all act on upstream T3 Code, whose DMG shares Jones's bundle ID and
 * would replace it. See docs/user/install.md and docs/user/updating.md.
 */

interface HomeOwnerDescription {
  readonly pid: number;
  readonly port: number;
  readonly serviceManaged?: boolean | undefined;
  readonly serverVersion?: string | undefined;
}

const SEPARATE_HOME = "You can also set a separate T3CODE_HOME and pair with the running server.";

const NO_UPSTREAM_COMMANDS =
  "Do not run `t3 update` or `npx t3@latest`: they act on upstream T3 Code, not Jones Code.";

/** Window text that replaces the upstream "get a different version from the releases page" offer. */
export function startupRecoveryHelpSummary(input: {
  readonly previousVersion?: string | null | undefined;
}): string {
  const previous =
    input.previousVersion === undefined || input.previousVersion === null
      ? ""
      : ` Version ${input.previousVersion} started correctly on this computer, but Jones Code does not reinstall it from this window.`;
  return `Jones Code has no public download page.${previous} Copy the install help for the recovery steps. Do not install an upstream T3 Code build: it uses the same bundle ID and would replace Jones Code.`;
}

/** The text copied by the recovery window's install-help button. */
export function startupRecoveryHelpDetails(input: {
  readonly appVersion: string;
  readonly previousVersion?: string | null | undefined;
}): string {
  return [
    `Jones Code ${input.appVersion} could not start.`,
    "",
    "- Keep the failure details from this window (Copy details) for diagnosis.",
    '- Recovery steps: docs/user/updating.md, "If Jones Code refuses to start", and docs/user/install.md.',
    "- Do not drag a different DMG over an installed copy; startup refuses it.",
    "- Do not install an upstream T3 Code build or open its releases page. It shares this app's bundle ID and would replace Jones Code.",
    "- Preview Mac builds come from the Mac desktop artifact workflow (docs/operations/build-artifacts.md).",
    "- Background service: run `t3 jones host status --base-dir <T3 home>` to inspect it.",
    `- ${NO_UPSTREAM_COMMANDS}`,
    ...(input.previousVersion === undefined || input.previousVersion === null
      ? []
      : [
          `- Version ${input.previousVersion} started correctly on this computer before. Read the last update attempt with \`t3 jones updates plan status --json\` and docs/user/updating.md, "If an update fails", before trying another build.`,
        ]),
  ].join("\n");
}

/**
 * The text copied by the "Manual update required" menu dialog. Upstream opens its public
 * download page there; Jones Code has none, and an upstream build would replace this app.
 */
export function manualUpdateHelpDetails(input: {
  readonly appVersion: string;
  readonly availableVersion: string;
}): string {
  return [
    `Jones Code ${input.appVersion} found version ${input.availableVersion}, but this copy cannot install updates itself.`,
    "",
    "- Update steps: docs/user/updating.md and docs/user/install.md.",
    "- Do not install an upstream T3 Code build or open its download page. It shares this app's bundle ID and would replace Jones Code.",
    `- ${NO_UPSTREAM_COMMANDS}`,
  ].join("\n");
}

/**
 * Remedy for a T3 home that another server owns. Returns `undefined` for owners that
 * need no Jones-specific wording (a foreground `t3 serve` or an SSH-started server).
 * `baseDir` is the T3 home itself (not its `userdata`), or null when it is not known here.
 */
export function homeOwnedRemedyMessage(
  owner: HomeOwnerDescription | undefined,
  baseDir: string | null = null,
): string | undefined {
  const baseDirFlag = baseDir === null ? null : `--base-dir "${baseDir}"`;
  if (owner === undefined) {
    const status =
      baseDirFlag === null
        ? "`t3 jones host status --base-dir <T3 home>`"
        : `\`t3 jones host status\`, passing \`${baseDirFlag}\``;
    return `Another Jones Code server, such as the background service, is using this data directory, or a \`t3code.service\` unit (\`com.t3tools.t3code.service\` on macOS) is set up for it. That unit can be an upstream T3 Code service or a Jones host adopted under the legacy name. First run ${status}; if it reports a Jones host, or an update restart is pending, let that finish instead of stopping it. Stop and disable only a confirmed upstream unit, with its service manager (\`systemctl --user\` or \`launchctl\`); \`t3 service uninstall\` from the Jones CLI manages the Jones unit only. ${NO_UPSTREAM_COMMANDS} Then reopen Jones Code. ${SEPARATE_HOME}`;
  }
  if (!owner.serviceManaged) return undefined;
  const details =
    owner.serverVersion === undefined || owner.serverVersion === ""
      ? `PID ${owner.pid}, port ${owner.port}`
      : `PID ${owner.pid}, port ${owner.port}, version ${owner.serverVersion}`;
  const stop =
    baseDirFlag === null
      ? "`t3 service uninstall` from the matching Jones CLI, passing `--base-dir` with this T3 home,"
      : `\`t3 service uninstall ${baseDirFlag}\` from the matching Jones CLI,`;
  return `The Jones Code background service is using this T3 home (${details}). Inspect it with \`t3 jones host status\` and stop it with ${stop} then reopen Jones Code. ${NO_UPSTREAM_COMMANDS} ${SEPARATE_HOME}`;
}

/** WSL is unsupported for Jones Code; the message only keeps the preflight refusal from naming upstream commands. */
export const WSL_HOME_OWNED_MESSAGE =
  "Another Jones Code server is using this distro's T3 home, or an older background service is set up for it. Stop that server or pair with it. Windows and WSL are unsupported for Jones Code, so no upstream T3 Code command is a remedy here.";
