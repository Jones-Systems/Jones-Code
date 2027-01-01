// oxlint-disable effecttsgo/node-builtin-import -- Runs synchronously in boot before profile configuration.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import {
  dropScratchName,
  holdJonesNativeWriterFence,
  holdJonesDesktopOwner,
  asJonesNativeStartupRefusal,
  JonesNativeStartupRefusal,
  type JonesNativeWriterAdmission,
} from "@t3tools/shared/jones/nativeWriterFence";
import { jonesNativeHelperSource } from "./jonesNativeHelperSource.ts";
import { resolveDesktopHome } from "../../app/DesktopHome.ts";
import { resolveDesktopUserDataOverride } from "../../app/DesktopUserDataOverride.ts";

// Packaged boot.cjs and main.cjs each bundle a copy of this module. Boot admits the owner and
// main reads it, so the resolver lives in one process-global slot, like the fence's leases.
const desktopOwnerSlot = Symbol.for("jones.desktop-owner-resolver.v1");
const desktopOwnerRegistry = globalThis as unknown as {
  [key: symbol]: (() => JonesNativeWriterAdmission) | undefined;
};

/** Called only by primary backend configuration, after Clerk forwards secondary launches. */
export function currentJonesDesktopOwner(): (() => JonesNativeWriterAdmission) | undefined {
  return desktopOwnerRegistry[desktopOwnerSlot];
}

type StartupCommand = (
  command: string,
  args: readonly string[],
  options: NodeChildProcess.SpawnSyncOptionsWithStringEncoding,
) => Pick<NodeChildProcess.SpawnSyncReturns<string>, "status" | "signal" | "error" | "stdout">;

// The signing policy runs three checks at up to 120 seconds each.
const settlementTimeoutMs = 10_000 + 3 * 120_000;

function materializeHelper(home: string): string {
  const root = NodePath.join(home, "runtime", "jones-updates");
  const owner = NodeFS.lstatSync(root);
  if (
    !owner.isDirectory() ||
    owner.isSymbolicLink() ||
    owner.uid !== process.getuid?.() ||
    NodeFS.realpathSync(root) !== root
  )
    throw new Error("Native updater directory ownership is unknown.");
  const hash = NodeCrypto.createHash("sha256").update(jonesNativeHelperSource).digest("hex");
  const helper = NodePath.join(root, "activate-v1-" + hash + ".py");
  dropScratchName(helper);
  const found = NodeFS.lstatSync(helper, { throwIfNoEntry: false });
  // Only an interrupted write of this exact source can have left just its beginning.
  if (found?.isFile() && found.size < Buffer.byteLength(jonesNativeHelperSource))
    if (jonesNativeHelperSource.startsWith(NodeFS.readFileSync(helper, "utf8")))
      NodeFS.unlinkSync(helper);
  try {
    const fd = NodeFS.openSync(helper, "wx", 0o700);
    try {
      NodeFS.writeFileSync(fd, jonesNativeHelperSource, "utf8");
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
    const directory = NodeFS.openSync(root, "r");
    try {
      NodeFS.fsyncSync(directory);
    } finally {
      NodeFS.closeSync(directory);
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
  }
  const fd = NodeFS.openSync(helper, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    const info = NodeFS.fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o777) !== 0o700 ||
      info.size !== Buffer.byteLength(jonesNativeHelperSource) ||
      NodeFS.readFileSync(fd, "utf8") !== jonesNativeHelperSource
    )
      throw new Error("The embedded native helper differs; startup held.");
  } finally {
    NodeFS.closeSync(fd);
  }
  return helper;
}

interface InterruptedUpdate {
  readonly home: string;
  readonly transactionId: string;
  readonly env: Record<string, string | undefined>;
}

const spawnStartupCommand: StartupCommand = (command, args, options) =>
  NodeChildProcess.spawnSync(command, [...args], options);

function runHelper(
  input: InterruptedUpdate,
  args: readonly string[],
  run: StartupCommand,
): Record<string, unknown> {
  if (
    !/^[a-f0-9]{64}$/.test(input.transactionId) ||
    input.env.T3CODE_JONES_TRIAL_DESCRIPTOR !== undefined
  )
    throw new Error("Native startup settlement ownership is unknown.");
  const helper = materializeHelper(input.home);
  const result = run(
    "/usr/bin/python3",
    [
      helper,
      "--manifest",
      NodePath.join(input.home, "runtime", "jones-active-install.json"),
      ...args,
    ],
    {
      env: input.env,
      encoding: "utf8",
      timeout: settlementTimeoutMs,
      maxBuffer: 65536,
      windowsHide: true,
    },
  );
  if (
    result.error !== undefined ||
    result.signal !== null ||
    result.status !== 0 ||
    typeof result.stdout !== "string"
  )
    throw new Error("Native startup settlement did not complete.", { cause: result.error });
  const decoded: unknown = JSON.parse(result.stdout);
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded))
    throw new Error("Native startup settlement returned invalid evidence.");
  return decoded as Record<string, unknown>;
}

/** C1 remains the only journal writer and takes its own nonblocking activation lock. */
export function settleInterruptedJonesActivation(
  input: InterruptedUpdate,
  run: StartupCommand = spawnStartupCommand,
): void {
  const value = runHelper(input, ["--settle-interrupted-activation", input.transactionId], run);
  if (
    value.protocol !== 1 ||
    !["settled", "refused", "uncertain"].includes(String(value.status)) ||
    Object.keys(value).some((key) => !["protocol", "status", "reason"].includes(key)) ||
    ("reason" in value && typeof value.reason !== "string")
  )
    throw new Error("Native startup settlement returned invalid evidence.");
  if (value.status !== "settled")
    throw new Error(
      "Native startup settlement " +
        String(value.status) +
        (typeof value.reason === "string" ? ": " + value.reason.slice(0, 512) : "."),
    );
}

/**
 * The primary desktop holds this lease while it runs, so a busy lease means it is still open.
 * Keeping it until `act` is done stops another Jones Code from preparing the same update meanwhile.
 */
function whileNoDesktopRuns(home: string, act: () => void): void {
  const path = NodePath.join(home, "runtime", "jones-desktop-owner.sqlite");
  if (!NodeFS.existsSync(path)) return act();
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const lease = new DatabaseSync(path);
  try {
    try {
      lease.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    } catch (cause) {
      throw new Error("Another Jones Code is preparing this update.", { cause });
    }
    act();
  } finally {
    // Also ends the transaction, so this app can take the lease itself once it is admitted.
    lease.close();
  }
}

/**
 * An app that stopped while preparing an update leaves a claim without an activation intent, so
 * nothing was replaced. The helper withdraws the claim first: no late reply can then use it.
 */
function retireInterruptedPreparation(input: InterruptedUpdate, claimPath: string): void {
  const raw = NodeFS.readFileSync(claimPath, "utf8");
  const claim = JSON.parse(raw) as Record<string, unknown>;
  const step = (operation: string, args: readonly string[], ...accepted: readonly string[]) => {
    const value = runHelper(
      input,
      ["--" + operation, input.transactionId, ...args],
      spawnStartupCommand,
    );
    if (
      value.protocol !== 1 ||
      value.operation !== operation ||
      value.transactionId !== input.transactionId ||
      !accepted.includes(String(value.status))
    )
      throw new Error("Native preparation recovery refused: " + operation);
    return value;
  };
  if (claim.preparationClaimProtocol === 3) {
    const claimSha256 = NodeCrypto.createHash("sha256").update(raw).digest("hex");
    const binding = {
      "--staged-handle": claim.stagedHandle,
      "--selection": claim.selectionPath,
      "--selection-sha256": claim.selectionSha256,
      "--claim-sha256": claimSha256,
    };
    step(
      "withdraw-preparation",
      Object.entries(binding).flatMap(([name, value]) => [name, String(value)]),
      "withdrawn",
    );
  }
  const plan = step("inspect-preparation", [], "ready", "retired");
  if (plan.status === "ready")
    step("retire-preparation", ["--plan-sha256", String(plan.planSha256)], "retired");
}

function settleInterruptedJonesUpdate(input: InterruptedUpdate): void {
  const updates = NodePath.join(input.home, "runtime", "jones-updates");
  const directory = NodePath.join(updates, "transactions", input.transactionId);
  const names = NodeFS.readdirSync(directory);
  if (names.includes("intent.json") || names.includes("journal.json"))
    settleInterruptedJonesActivation(input);
  else
    whileNoDesktopRuns(input.home, () =>
      retireInterruptedPreparation(input, NodePath.join(directory, "prepare-intent.json")),
    );
}

/** Any of these can name an update that was cut off before it changed anything. */
const provableRefusals: ReadonlySet<string> = new Set([
  "transaction-settleable",
  "transaction-unsettled",
  "unstarted-activation",
  "ownership-unknown",
]);

/** A successful settlement permits one fresh fence check, never a retry loop. */
export function recoverJonesNativeStartup(
  admit: () => JonesNativeWriterAdmission | undefined,
  settle: (transactionId: string) => void,
): JonesNativeWriterAdmission | undefined {
  try {
    return admit();
  } catch (cause) {
    const refusal = asJonesNativeStartupRefusal(cause);
    if (refusal.transactionId === undefined || !provableRefusals.has(refusal.code)) throw refusal;
    try {
      settle(refusal.transactionId);
    } catch (failure) {
      // The helper proved nothing, so the original refusal still describes the update best.
      if (refusal.code !== "transaction-settleable") throw refusal;
      const detail = failure instanceof Error ? failure.message : "Unknown settlement failure";
      throw new JonesNativeStartupRefusal(refusal.code, detail, refusal.transactionId, {
        cause: failure,
      });
    }
  }
  return admit();
}

export function reportJonesNativeStartupRefusal(
  cause: unknown,
  output: {
    readonly showErrorBox: (title: string, content: string) => void;
    readonly exit: (code: number) => void;
    readonly writeStderr?: (line: string) => void;
  },
): void {
  const refusal = asJonesNativeStartupRefusal(cause);
  try {
    output.showErrorBox(
      "Jones Code could not start safely",
      "Startup refused (" +
        refusal.code +
        ")." +
        (refusal.transactionId === undefined ? "" : "\nTransaction: " + refusal.transactionId) +
        "\nRecovery help: https://github.com/Jones-Systems/Jones-Code/blob/main/docs/user/updating.md#if-an-update-fails",
    );
  } catch {
    /* Reporting must not keep an inadmissible writer alive. */
  }
  try {
    const line =
      "Jones Code refused native startup: " +
      refusal.message.slice(0, 512).replace(/[\x00-\x1f\x7f]/g, " ") +
      "\n";
    if (output.writeStderr === undefined) NodeFS.writeSync(2, line);
    else output.writeStderr(line);
  } catch {
    /* A closed stderr must not prevent process-lifetime lease release. */
  }
  output.exit(1);
}

/** CLI file launches may have no app-root manifest; packaged metadata must always be readable. */
export function readDesktopPackageMetadata(input: {
  readonly isPackaged: boolean;
  readonly readPackage: () => string;
}): unknown {
  let raw: string;
  try {
    raw = input.readPackage();
  } catch (error) {
    if (
      !input.isPackaged &&
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return {};
    throw error;
  }
  return JSON.parse(raw);
}

export function holdJonesDesktopNativeWriterFence(input: {
  readonly platform: string;
  readonly env: Record<string, string | undefined>;
  readonly homeDirectory: string;
  readonly appDataDirectory: string;
  readonly version: string;
  readonly metadata: unknown;
}): void {
  desktopOwnerRegistry[desktopOwnerSlot] = undefined;
  if (input.platform !== "darwin") return;
  const explicitHome = input.env.T3CODE_HOME?.trim();
  const home = resolveDesktopHome(explicitHome, input.homeDirectory, NodePath.join);
  const development = Boolean(input.env.VITE_DEV_SERVER_URL?.trim());
  const legacy = NodePath.join(input.appDataDirectory, "T3 Code (Dev)");
  const profile =
    resolveDesktopUserDataOverride(input.env.T3CODE_DESKTOP_USER_DATA_DIR, NodePath) ??
    (development && NodeFS.existsSync(legacy)
      ? legacy
      : NodePath.join(input.appDataDirectory, development ? "t3code-dev" : "t3code-v2"));
  const writerInput = {
    home,
    databasePath: NodePath.join(
      home,
      development && !explicitHome ? "dev" : "userdata",
      "statev2.sqlite",
    ),
    profile,
    descriptorPath: input.env.T3CODE_JONES_TRIAL_DESCRIPTOR,
    version: input.version,
    buildMetadata: input.metadata,
  };
  const admission = recoverJonesNativeStartup(
    () => holdJonesNativeWriterFence(writerInput),
    (transactionId) => settleInterruptedJonesUpdate({ home, transactionId, env: input.env }),
  );
  if (admission === undefined && writerInput.descriptorPath === undefined) return;
  let owner: JonesNativeWriterAdmission | undefined;
  desktopOwnerRegistry[desktopOwnerSlot] = () => {
    if (owner === undefined) {
      const ordinary = holdJonesNativeWriterFence({ ...writerInput, descriptorPath: undefined });
      if (ordinary === undefined)
        throw new Error("Desktop ownership requires ordinary native admission.");
      owner = holdJonesDesktopOwner(ordinary);
    }
    owner.assertCurrent();
    return owner;
  };
}
