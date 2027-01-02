// oxlint-disable effecttsgo/node-builtin-import -- These checks run the system's own read-only tools before a native install.
import * as NodeChildProcess from "node:child_process";

/** Why this laptop must not install with nobody watching. A guard that cannot tell also refuses. */
export interface UnattendedRefusal {
  readonly guard: string;
  readonly reason: string;
}

export interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}
export type RunCommand = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<CommandResult>;

export const runCommand: RunCommand = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      command,
      [...args],
      { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: timeoutMs },
      (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : (child.exitCode ?? null), stdout, stderr }),
    );
  });

const QUICK_MS = 10_000;
const SIGNATURE_MS = 120_000;

/** On AC power. `pmset` names the source it draws from; any other answer refuses. */
export async function powerRefusal(run: RunCommand): Promise<UnattendedRefusal | undefined> {
  const result = await run("/usr/bin/pmset", ["-g", "batt"], QUICK_MS);
  if (result.code === 0 && /^Now drawing from 'AC Power'\s*$/mu.test(result.stdout))
    return undefined;
  const battery = result.code === 0 && /^Now drawing from '/mu.test(result.stdout);
  return {
    guard: battery ? "on-battery" : "power-unknown",
    reason: battery
      ? "The laptop was not on AC power."
      : "The laptop's power source could not be read.",
  };
}

/** Fully awake. A maintenance wake runs the CPU without graphics and can end at any moment. */
export async function awakeRefusal(run: RunCommand): Promise<UnattendedRefusal | undefined> {
  const result = await run("/usr/bin/pmset", ["-g", "systemstate"], QUICK_MS);
  const capabilities = /^Current System Capabilities are:(.*)$/mu.exec(result.stdout)?.[1];
  if (result.code === 0 && capabilities !== undefined)
    return /\bGraphics\b/u.test(capabilities)
      ? undefined
      : { guard: "not-awake", reason: "The laptop was asleep or only briefly awake." };
  return { guard: "wake-unknown", reason: "Whether the laptop was awake could not be read." };
}

/**
 * Reads the login keychain's lock state and nothing in it. Interaction is switched off for this
 * process before the keychain is named, so the system returns an error where it would otherwise
 * ask. `security show-keychain-info` is not used because it can ask for the password.
 */
export const LOGIN_KEYCHAIN_STATUS_SOURCE = `
import ctypes, os, sys
security = ctypes.CDLL('/System/Library/Frameworks/Security.framework/Security')
security.SecKeychainSetUserInteractionAllowed.argtypes = [ctypes.c_ubyte]
security.SecKeychainSetUserInteractionAllowed.restype = ctypes.c_int32
security.SecKeychainOpen.argtypes = [ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p)]
security.SecKeychainOpen.restype = ctypes.c_int32
security.SecKeychainGetStatus.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
security.SecKeychainGetStatus.restype = ctypes.c_int32
if security.SecKeychainSetUserInteractionAllowed(0) != 0:
    sys.exit(3)
path = os.path.expanduser('~/Library/Keychains/login.keychain-db')
keychain = ctypes.c_void_p()
if not os.path.isfile(path) or security.SecKeychainOpen(os.fsencode(path), ctypes.byref(keychain)) != 0:
    sys.exit(4)
status = ctypes.c_uint32(0)
if security.SecKeychainGetStatus(keychain, ctypes.byref(status)) != 0:
    sys.exit(5)
print('unlocked' if status.value & 1 else 'locked')
`;

const KEYCHAIN_UNKNOWN: UnattendedRefusal = {
  guard: "keychain-unknown",
  reason: "Whether the login keychain was unlocked could not be confirmed.",
};

/**
 * `/usr/bin/python3` is a stub that opens an install dialog on a Mac without the developer tools,
 * so this runs the interpreter inside them and refuses when there is none.
 */
export async function keychainRefusal(run: RunCommand): Promise<UnattendedRefusal | undefined> {
  const tools = await run("/usr/bin/xcode-select", ["-p"], QUICK_MS);
  const directory = tools.stdout.trim();
  if (tools.code !== 0 || !directory.startsWith("/")) return KEYCHAIN_UNKNOWN;
  const result = await run(
    `${directory}/usr/bin/python3`,
    ["-I", "-c", LOGIN_KEYCHAIN_STATUS_SOURCE],
    QUICK_MS,
  );
  const status = result.code === 0 ? result.stdout.trim() : "unknown";
  if (status === "unlocked") return undefined;
  return status === "locked"
    ? {
        guard: "keychain-locked",
        reason:
          "The login keychain was locked, so the restarted app would have asked to unlock it.",
      }
    : KEYCHAIN_UNKNOWN;
}

export interface SigningIdentity {
  readonly bundleId: string;
  readonly team: string;
}

/** The identity a bundle claims. Nothing here is trusted until the requirement below holds. */
async function claimedIdentity(run: RunCommand, app: string): Promise<SigningIdentity | undefined> {
  const result = await run("/usr/bin/codesign", ["-d", "--verbose=2", app], SIGNATURE_MS);
  if (result.code !== 0) return undefined;
  // `codesign -d` writes its description to stderr.
  const field = (name: string) =>
    new RegExp(`^${name}=(.+)$`, "mu").exec(`${result.stderr}\n${result.stdout}`)?.[1]?.trim();
  const bundleId = field("Identifier");
  const team = field("TeamIdentifier");
  // Both go into a requirement string, so only their own plain alphabets pass.
  return bundleId !== undefined &&
    team !== undefined &&
    /^[A-Za-z0-9.-]{1,155}$/u.test(bundleId) &&
    /^[A-Z0-9]{10}$/u.test(team)
    ? { bundleId, team }
    : undefined;
}

/** Apple's chain for a Developer ID application, pinned to one bundle ID and one Team. */
export const developerIdRequirement = ({ bundleId, team }: SigningIdentity): string =>
  `identifier "${bundleId}" and anchor apple generic ` +
  "and certificate 1[field.1.2.840.113635.100.6.2.6] exists " +
  "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists " +
  `and certificate leaf[subject.OU] = "${team}"`;

/**
 * Both bundles must carry a valid Developer ID signature with one bundle ID and Team. macOS ties
 * the owner's keychain and privacy approvals to that identity. An ad-hoc build gets a new one each
 * time, so it would leave the restarted app waiting on prompts, and it never installs unattended.
 */
export async function identityRefusal(
  run: RunCommand,
  apps: { readonly installed: string; readonly staged: string },
): Promise<UnattendedRefusal | undefined> {
  const installed = await claimedIdentity(run, apps.installed);
  const staged = await claimedIdentity(run, apps.staged);
  if (installed === undefined || staged === undefined)
    return {
      guard: "not-developer-id",
      reason: `The ${installed === undefined ? "installed" : "new"} app is not signed with a Developer ID.`,
    };
  if (installed.bundleId !== staged.bundleId || installed.team !== staged.team)
    return {
      guard: "identity-changed",
      reason: "The new app is signed with a different bundle ID or Team than the installed app.",
    };
  const requirement = `=${developerIdRequirement(installed)}`;
  for (const [name, app] of [
    ["installed", apps.installed],
    ["new", apps.staged],
  ] as const) {
    const verified = await run(
      "/usr/bin/codesign",
      ["--verify", "--deep", "--strict", "-R", requirement, app],
      SIGNATURE_MS,
    );
    if (verified.code !== 0)
      return {
        guard: "not-developer-id",
        reason: `The ${name} app did not pass its Developer ID signature check.`,
      };
  }
  return undefined;
}

/** Longer than the helper's own limits, and short enough to let the laptop sleep by morning. */
export const AWAKE_HOLD_SECONDS = 45 * 60;

/**
 * Keeps the laptop from sleeping while the helper swaps the app. The hold outlives this process
 * and ends by itself; it wakes nothing and needs no privilege. Undefined when it could not start.
 */
export function holdAwake(
  spawn: typeof NodeChildProcess.spawn = NodeChildProcess.spawn,
): Promise<(() => void) | undefined> {
  return new Promise((resolve) => {
    const child = spawn("/usr/bin/caffeinate", ["-i", "-s", "-t", String(AWAKE_HOLD_SECONDS)], {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", () => resolve(undefined));
    child.once("spawn", () => {
      child.unref();
      resolve(() => {
        child.kill();
      });
    });
  });
}
