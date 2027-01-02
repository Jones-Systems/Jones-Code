// oxlint-disable effecttsgo/node-builtin-import -- the launcher must survive unloadable server versions, so it uses Node built-ins without Effect
// oxlint-disable effecttsgo/global-timers -- the launcher has no Effect runtime; its kill grace, lock retries and polls are plain timers
// oxlint-disable effecttsgo/global-date -- the launcher has no Effect clock for its deadlines and timestamps
// The launcher supervises the server child for the boot service and must keep
// working across server versions, so it stays on Node built-ins with no Effect
// runtime: it is the one part of the executable that cannot depend on the
// rest of it being loadable.
import * as NodeChildProcess from "node:child_process";
import { SERVER_CHILD_SHUTDOWN_GRACE_MS } from "./jones/cloud/shutdownBudget.ts";
import { runRuntimeRetention } from "./jones/cloud/runtimeStagingRetention.ts";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import packageJson from "../package.json" with { type: "json" };
import {
  publishLauncherCapabilityReceipt,
  readLauncherCapabilityReceipt,
  retractLauncherCapabilityReceipt,
} from "./jones/cloud/launcherCapability.ts";
import {
  readLauncherPointer,
  readLauncherHandoff,
  requestLauncherHandoff,
  settleLauncherHandoff,
  linkLauncherApp,
  runtimeOpensMacApp,
} from "./jones/cloud/launcherPointer.ts";
import { launcherHandoffProcessesQuiet } from "./jones/cloud/launcherHandoffProcesses.ts";
import {
  launcherFailureMessage,
  launcherDriftNotice,
  QualifiedCommitFailure,
  qualifiedRollbackRefusal,
  type QualifiedCommitAttempt,
} from "./jones/cloud/qualifiedCommitAttempt.ts";
import { BootServiceLog } from "./jones/cloud/serviceLog.ts";
import {
  verifyStagedQualifiedRuntime,
  readStagedQualifiedReceipt,
  stagedRuntimeDirectory,
  promotePrivateStagedRuntime,
  readQualifiedRuntimeReceipt,
  QUALIFIED_RUNTIME_RECEIPT,
  withQualifiedRuntimeLock,
  QUALIFIED_UPDATES_PROTOCOL,
  QUALIFIED_RECOVERY_PROTOCOL,
  RECOVERED_QUALIFIED_STAGE_PROTOCOL,
  qualifiedStagingTiming,
  retainQualifiedAttemptTimings,
  type QualifiedDigestOptions,
  type QualifiedDigestTiming,
  type StagedQualifiedRuntime,
} from "./jones/cloud/qualifiedRuntime.ts";

import {
  StateDirOwnedError,
  withStoppedServerOwnership,
} from "./jones/cloud/stoppedServerOwnership.ts";
import {
  assertQualifiedTrialBinding,
  readJonesStartupGateProtocol,
  type QualifiedTrialReceipt,
} from "./jones/cloud/qualifiedStartup.ts";
import {
  QUALIFIED_STARTUP_STATE_FILES,
  copyQualifiedBackupFile,
  discardQualifiedSnapshotStaging,
  readQualifiedBackupReceipt,
  preflightQualifiedBackup,
  removeQualifiedRecoveryPayload,
  retainQualifiedAdvancedState,
  retainQualifiedAdvancedStateThroughCleanup,
  restoreQualifiedBackupFile,
  writeQualifiedBackupReceipt,
  type QualifiedBackupAdapter,
} from "./jones/cloud/qualifiedBackup.ts";
import {
  assessInterruptedQualifiedTrial,
  attestQualifiedTrialEnded,
} from "./jones/cloud/qualifiedTrialEvidence.ts";

import {
  decodeServicePreflightResult,
  qualifiedServicePreflightFailure,
} from "./jones/cloud/servicePreflightResult.ts";
import type { MigrationPlan } from "./jones/updates/migrationPlan.ts";
import {
  archiveUpdateOperation,
  assertNoUnreconciledUpdateOperations,
  evaluateLegacyUpdateSettlement,
  FailedOperationUnsettledError,
  operationBinding,
  publishUpdateOperationSettlement,
  readOperationReservation,
  readUpdateOperationCause,
  readUpdateOperationSettlement,
  reconcileUpdateOperation,
  reserveUpdateOperation,
  resolveUpdateOperation,
  settleAbandonedUpdateOperations,
  verifyRetiredUpdateOperation,
  writeFailedUpdateOperation,
  writeUpdateOperationCause,
  type UpdateOperationCause,
  type UpdateOperationSettlement,
} from "./jones/updates/launcherOperation.ts";

import { confirmRetainedStagedSelection } from "./jones/updates/stagedSelection.ts";
import { assertStageNotRevoked, retireNativeStage } from "./jones/updates/stageRevocation.ts";
import * as NodeUtil from "node:util";
import { acquireServiceSelectionLock } from "./cloud/serviceSelectionLock.ts";
import { RESTORE_OOMD_WATCH_SCRIPT } from "./cloud/userManagerOom.ts";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { fileSystemBlockSize } from "./fileSystemBlockSize.ts";
import { isNoCopyOnWrite, markNoCopyOnWrite, onBtrfs, setNoCopyOnWrite } from "./noCopyOnWrite.ts";

import type {
  PendingServiceUpdate,
  ServiceLauncherChildMessage,
  ServiceLauncherContext,
  ServiceLauncherParentMessage,
  ServiceState,
  ServiceUpdateRecord,
  ServiceUpdateReconciliationResult,
} from "./cloud/serviceProtocol.ts";
import {
  compareExactServiceVersions,
  decodeServiceLauncherChildMessage,
  isExactServiceVersion,
  parseLegacyServiceState,
  decodeServiceUnit,
  disabledServiceTask,
  encodeServiceTask,
  parseServiceState,
  serviceTaskIsDisabled,
  serviceUnitBaseDirOf,
  serviceUnitLogPathOf,
  serviceUnitProgramOf,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_LOCK_FILE,
  SERVICE_SERVING_LOCK_FILE,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STOP_MARKER_FILE,
  SERVICE_UNIT_ENV,
  systemdUnitDirectoryOf,
} from "./cloud/serviceProtocol.ts";
import {
  legacyOwnerStartedBeforeRecord,
  legacyOwnerStartTimeCommand,
} from "./legacyServerOwner.ts";

import {
  advanceNativeStoreAuthorityForBaseDir,
  fenceNativeStoreAuthorityForBaseDir,
  nativeStoreAuthorityPaths,
} from "./environment/nativeStoreAuthorityPersistence.ts";

const HANDOFF_DELAY_MS = 2_000;
// The client stops listening after 30s. Leave time to persist the selection and send acceptance.
const UPDATE_REPLY_TIMEOUT_MS = 30_000;
const UPDATE_SELECTION_BUDGET_MS = UPDATE_REPLY_TIMEOUT_MS - 5_000;
/**
 * Restarts whenever the trial reports it is still migrating: migrations scale with the database,
 * and a missed window rolls back the database, so the next attempt would pay the same cost.
 */
export const PREPARED_TIMEOUT_MS = 30 * 60_000;
// Keep SQLite startup and journaling from turning a full filesystem into a restart loop.
const MIN_SERVICE_START_FREE_BYTES = 64 * 1024 ** 2;
const DISK_SPACE_RETRY_MS = 30_000;
// A CLI command that has the database open finishes within the busy timeout servers use.
const DATABASE_LOCK_WAIT_MS = 5_000;
// A replacement started by a handoff waits up to two minutes for the stopping launcher.
const LOCK_RETRY_MS = 500;
const LOCK_ATTEMPTS = 240;
// Match contracts' SERVER_EXIT_CODE_STATE_DIR_OWNED without depending on Effect.
const STATE_DIR_OWNED_EXIT_CODE = 78;
const STATE_DIR_OWNER_POLL_MS = 30_000;
// Reason recorded when an Install's trial child was refused by another server's ownership.
const STATE_DIR_OWNED_REASON = "state-dir-owned";
// The server abandons a launcher exchange after 30 seconds (serviceLauncherClient).
// Past this fence, measured from message receipt, a qualified Install is not
// accepted and a qualified pointer is not committed. The margin covers the
// durable write and reply on a responsive host; it is not a guarantee.
const QUALIFIED_EXCHANGE_FENCE_MS = 25_000;

type TerminalStatus = "committed" | "rolled-back" | "failed";
type ChildRole = "active" | "trial";

interface ManagedChild {
  readonly version: string;
  role: ChildRole;
  readonly process: NodeChildProcess.ChildProcess;
}

const runtimePaths = (baseDir: string, version: string) => {
  const versionDir = NodePath.join(baseDir, "runtime", "versions", version);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const executableName = process.platform === "win32" ? "t3.exe" : "t3";
  return {
    versionDir,
    entryPath: NodePath.join(versionDir, executableName),
    sentinelPath: NodePath.join(versionDir, ".install-complete"),
  };
};

// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
class QualifiedCandidatePreflightError extends Error {}

const runRuntimeServicePreflight = (
  entryPath: string,
  databasePath: string,
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  limits: { readonly timeout?: number; readonly signal?: AbortSignal } = {},
): Promise<{ readonly code: number; readonly stdout: string }> => {
  const env = { ...environment };
  delete env[SERVICE_LAUNCHER_CONTEXT_ENV];
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      entryPath,
      [
        "__service-preflight",
        "--database-path",
        databasePath,
        "--launcher-protocol",
        String(SERVICE_LAUNCHER_PROTOCOL),
      ],
      { env, timeout: 30_000, maxBuffer: 64 * 1024, encoding: "utf8", ...limits },
      (error, stdout) => {
        if (
          error !== null &&
          (typeof error.code !== "number" ||
            error.killed ||
            (error.signal !== null && error.signal !== undefined))
        ) {
          reject(error);
          return;
        }
        resolve({ code: error === null ? 0 : Number(error.code), stdout });
      },
    );
  });
};

const preflightQualifiedCandidate = async (
  staged: StagedQualifiedRuntime,
): Promise<MigrationPlan | undefined> => {
  const entryPath = NodePath.join(await stagedRuntimeDirectory(staged), "t3");
  const result = await runRuntimeServicePreflight(entryPath, staged.binding.dbPath).catch(
    (cause: unknown) => {
      throw new Error("startup-gate-unavailable: Could not preflight the qualified candidate.", {
        cause,
      });
    },
  );
  const reason = qualifiedServicePreflightFailure({
    ...result,
    version: staged.receipt.version,
    ...(staged.protocol === RECOVERED_QUALIFIED_STAGE_PROTOCOL
      ? { requiredQualifiedRecoveryProtocol: QUALIFIED_RECOVERY_PROTOCOL }
      : {}),
  });
  if (reason !== undefined) throw new QualifiedCandidatePreflightError(reason);
  const preflight = decodeServicePreflightResult(JSON.parse(result.stdout.trim()) as unknown);
  return preflight?.status === "ready" ? preflight.migrationPlan : undefined;
};

const isInterveningWriterHold = (update: ServiceUpdateRecord | undefined): boolean =>
  update?.status === "failed" && update.reason === "intervening-writer";

const runtimeSpawnArguments = (paths: ReturnType<typeof runtimePaths>) => ({
  command: paths.entryPath,
  args: ["serve"],
});

function isRegularFile(fd: number): boolean {
  try {
    return NodeFS.fstatSync(fd).isFile();
  } catch {
    return false;
  }
}

const MAX_PENDING_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * Node writes to a regular file synchronously, so a server whose output is the log file freezes
 * while the filesystem stalls one append. It gets a pipe instead, drained here without backpressure;
 * output beyond the cap is dropped while a write is stuck.
 */
function appendOutput(source: NodeJS.ReadableStream, fd: number): void {
  let pending: Array<Buffer> = [];
  let pendingBytes = 0;
  let writing = false;
  const flush = (): void => {
    writing = pending.length > 0;
    if (!writing) return;
    const chunk = Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    // Best effort, like the launcher's own diagnostics: a failed append drops that output.
    NodeFS.write(fd, chunk, flush);
  };
  source.on("data", (chunk: Buffer) => {
    if (pendingBytes + chunk.length > MAX_PENDING_OUTPUT_BYTES) return;
    pending.push(chunk);
    pendingBytes += chunk.length;
    if (!writing) flush();
  });
}

/**
 * The unit or launch agent that `t3 service install` wrote. Its program names
 * the runtime that ran the install, and a remote update never replaces it, so
 * after a commit the launcher points it at the committed runtime. Otherwise the
 * next start lands on a runtime that nothing in the service state records.
 */
export interface ServiceUnit {
  readonly path: string;
  /** systemd and Task Scheduler keep a loaded copy; launchd re-reads the plist at bootstrap. */
  readonly reload: () => Promise<void>;
}

const SCHTASKS = () => windowsSystem32Path(process.env, "schtasks.exe");

const runSchtasks = (...args: ReadonlyArray<string>) =>
  NodeUtil.promisify(NodeChildProcess.execFile)(SCHTASKS(), args, {
    windowsHide: true,
    timeout: 30_000,
  });

/**
 * Registering replaces the task, so one the CLI disabled to keep the service stopped is
 * registered disabled. The caller holds the unit lease, as the CLI does to disable it.
 */
export async function registerServiceTask(
  unitPath: string,
  taskName: string,
  schtasks: (...args: ReadonlyArray<string>) => Promise<{ readonly stdout: string }> = runSchtasks,
): Promise<void> {
  const register = (xmlPath: string) => schtasks("/Create", "/XML", xmlPath, "/TN", taskName, "/F");
  const registered = await schtasks("/Query", "/TN", taskName, "/XML");
  if (!serviceTaskIsDisabled(registered.stdout)) {
    await register(unitPath);
    return;
  }
  const disabledPath = `${unitPath}.${process.pid}.disabled`;
  try {
    const unit = decodeServiceUnit(await NodeFSP.readFile(unitPath));
    await NodeFSP.writeFile(disabledPath, encodeServiceTask(disabledServiceTask(unit)));
    await register(disabledPath);
  } finally {
    await NodeFSP.rm(disabledPath, { force: true });
  }
}

// The manager's environment can differ from the one it gives services (environment.d).
async function readSystemdUnitDirectory(): Promise<string | undefined> {
  try {
    const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
      "busctl",
      [
        "--user",
        "--json=short",
        "get-property",
        "org.freedesktop.systemd1",
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "UnitPath",
      ],
      { timeout: 5_000 },
    );
    const { data } = JSON.parse(stdout) as { readonly data?: unknown };
    return Array.isArray(data) && data.every((entry) => typeof entry === "string")
      ? systemdUnitDirectoryOf(data)
      : undefined;
  } catch {
    return undefined;
  }
}

async function serviceUnitFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ServiceUnit | undefined> {
  const unitName = env[SERVICE_UNIT_ENV]?.trim();
  if (!unitName) return undefined;
  if (unitName.endsWith(".xml")) {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (!localAppData) return undefined;
    const path = NodePath.win32.join(localAppData, "t3code", unitName);
    const taskName = serviceTaskName(env.USERDOMAIN ?? "", env.USERNAME ?? "");
    return { path, reload: () => registerServiceTask(path, taskName) };
  }
  const home = env.HOME?.trim();
  if (!home) return undefined;
  if (unitName.endsWith(".plist")) {
    return {
      path: NodePath.join(home, "Library", "LaunchAgents", unitName),
      reload: () => Promise.resolve(),
    };
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const unitDir =
    (await readSystemdUnitDirectory()) ??
    NodePath.join(
      xdgConfigHome && NodePath.isAbsolute(xdgConfigHome)
        ? xdgConfigHome
        : NodePath.join(home, ".config"),
      "systemd",
      "user",
    );
  return {
    path: NodePath.join(unitDir, unitName),
    reload: async () => {
      await new Promise<void>((resolve, reject) => {
        NodeChildProcess.spawn("systemctl", ["--user", "daemon-reload"], {
          stdio: "ignore",
          timeout: 30_000,
        })
          .once("error", reject)
          .once("exit", (code, signal) =>
            code === 0
              ? resolve()
              : reject(new Error(`systemctl --user daemon-reload exited with ${code ?? signal}`)),
          );
      });
      await new Promise<void>((resolve) => {
        NodeChildProcess.spawn("/bin/sh", ["-c", RESTORE_OOMD_WATCH_SCRIPT], {
          stdio: "ignore",
          timeout: 30_000,
        })
          .once("error", () => resolve())
          .once("exit", () => resolve());
      });
    },
  };
}

// systemd's ExecStart value, or the plist string or task argument before __service-launcher.
// Only the version segment changes, so quoted or escaped paths stay as rendered.
// The launch agent's PATH names a versions directory without the executable; leave it.
const SERVICE_UNIT_PROGRAMS = [
  /^(ExecStart=.*?[\\/]runtime[\\/]versions[\\/])([^\\/\s"]+)([\\/]t3)(?=["\s])/m,
  /(<string>[^<]*?[\\/]runtime[\\/]versions[\\/])([^\\/<]+)([\\/]t3<\/string>\s*<string>__service-launcher<\/string>)/,
  /(<Arguments>--headless "[^"<]*?[\\/]runtime[\\/]versions[\\/])([^\\/"<]+)([\\/]t3\.exe" "__service-launcher")/,
] as const;
// Jones: upstream's copy lives in runtime/service-launcher; runtime/launcher is the Jones launcher pointer.
const SERVICE_UNIT_LAUNCHER_COPY =
  /[\\/]runtime[\\/]service-launcher[\\/]t3<\/string>\s*<string>__service-launcher<\/string>/;

/**
 * The unit contents with their program pointed at `version`'s runtime. A unit
 * already at that version or a newer one is returned unchanged: `t3 update`
 * may have repointed it to a later version while this commit was in flight.
 */
function repointServiceUnit(contents: string, version: string, qualified = false): string {
  for (const program of SERVICE_UNIT_PROGRAMS) {
    const match = program.exec(contents);
    if (match === null) continue;
    const [, prefix = "", current = "", suffix = ""] = match;
    if (
      current === version ||
      (!qualified &&
        isExactServiceVersion(current) &&
        compareExactServiceVersions(current, version) >= 0)
    ) {
      return contents;
    }
    return contents.replace(program, () => `${prefix}${version}${suffix}`);
  }
  return contents;
}

/**
 * A launch agent's contents with its program on the fixed launcher copy, or `undefined` for
 * any other unit. TCC keys the agent's privacy grants to that path, so a versioned program
 * moves there once instead of changing with every update.
 */
function launcherCopyServiceUnit(contents: string, version: string): string | undefined {
  const program = SERVICE_UNIT_PROGRAMS[1];
  const match = program.exec(contents);
  if (match === null) return SERVICE_UNIT_LAUNCHER_COPY.test(contents) ? contents : undefined;
  const [, prefix = "", current = "", suffix = ""] = match;
  if (isExactServiceVersion(current) && compareExactServiceVersions(current, version) > 0) {
    return undefined;
  }
  return contents.replace(
    program,
    () => `${prefix.replace(/versions[\\/]$/, "service-launcher")}${suffix}`,
  );
}

export const SERVICE_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const SERVICE_LOG_CHECK_INTERVAL_MS = 10 * 60_000;

/**
 * The service manager holds the log open for appending, so it is copied aside and emptied in
 * place rather than renamed. The copy is best effort: on a full disk the truncate frees space.
 */
export async function boundServiceLog(logPath: string): Promise<void> {
  const size = await NodeFSP.stat(logPath).then(
    (stats) => stats.size,
    () => 0,
  );
  if (size <= SERVICE_LOG_MAX_BYTES) return;
  const archivePath = `${logPath}.1`;
  const pendingArchivePath = `${archivePath}.tmp`;
  await NodeFSP.copyFile(logPath, pendingArchivePath)
    .then(() => NodeFSP.rename(pendingArchivePath, archivePath))
    .catch(() => NodeFSP.rm(pendingArchivePath, { force: true }).catch(() => undefined));
  await NodeFSP.truncate(logPath, 0).catch(() => undefined);
}

async function openManagedBootLog(
  baseDir: string,
  serviceUnit: ServiceUnit | undefined,
): Promise<BootServiceLog | undefined> {
  const redirected = isRegularFile(1) || isRegularFile(2);
  if (!redirected && serviceUnit === undefined) return undefined;
  const contents =
    serviceUnit === undefined
      ? undefined
      : await NodeFSP.readFile(serviceUnit.path)
          .then(decodeServiceUnit)
          .catch(() => undefined);
  const configured = contents === undefined ? undefined : serviceUnitLogPathOf(contents);
  const logName = "boot-service.log";
  if (redirected) {
    const standard = NodePath.join(baseDir, "userdata", "logs", logName);
    for (const logPath of new Set([configured, standard])) {
      if (logPath === undefined || NodePath.basename(logPath) !== logName) continue;
      const log = await BootServiceLog.open(logPath, [1, 2]).catch(() => undefined);
      if (log !== undefined) return log;
    }
  }
  // A foreground recovery launched with an installed unit still repairs its declared log.
  const unitHome = contents === undefined ? undefined : serviceUnitBaseDirOf(contents);
  if (
    configured !== undefined &&
    NodePath.basename(configured) === logName &&
    unitHome !== undefined &&
    NodePath.resolve(unitHome) === NodePath.resolve(baseDir)
  ) {
    const log = await BootServiceLog.open(configured, undefined).catch(() => undefined);
    await log?.close();
  }
  return undefined;
}

const DB_FILE_SUFFIXES = ["", "-wal", "-shm"] as const;
const RESTORE_MARKER = ".restore-pending";
const PAIRED_SETTINGS = QUALIFIED_STARTUP_STATE_FILES;

const databaseBackupDir = (baseDir: string, updateId: string) =>
  NodePath.join(baseDir, "runtime", "db-backup", updateId);

const databaseBackupFile = (backupDir: string, suffix: (typeof DB_FILE_SUFFIXES)[number]) =>
  NodePath.join(backupDir, suffix === "" ? "database" : `database${suffix}`);

export const configuredDatabasePathForBaseDir = (baseDir: string): string =>
  NodePath.resolve(baseDir, "userdata", "statev2.sqlite");

const validateDatabasePathForBaseDir = (baseDir: string, databasePath: string): string => {
  const configuredPath = configuredDatabasePathForBaseDir(baseDir);
  if (NodePath.resolve(databasePath) !== configuredPath) {
    throw new Error("Service update database path must be the configured userdata/statev2.sqlite.");
  }
  return configuredPath;
};

async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
}

const MANAGED_SERVICE_ENV_NAMES = new Set([
  "PATH",
  "T3CODE_HOME",
  "T3_BOOT_SERVICE_UNIT",
  SERVICE_LAUNCHER_CONTEXT_ENV,
]);

export async function readServiceEnvironment(
  baseDir: string,
  inherited: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  const environment = { ...inherited };
  let contents: string;
  try {
    contents = await NodeFSP.readFile(NodePath.join(baseDir, SERVICE_ENV_FILE), "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return environment;
    throw cause;
  }
  // Windows PowerShell 5.1 saves UTF-8 with a byte order mark; the CLI's TextDecoder drops it too.
  if (contents.startsWith("\uFEFF")) contents = contents.slice(1);
  for (const [name, value] of Object.entries(NodeUtil.parseEnv(contents))) {
    if (
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
      !MANAGED_SERVICE_ENV_NAMES.has(name.toUpperCase())
    ) {
      environment[name] = value;
    }
  }
  return environment;
}

// Opened read-write: Windows refuses to flush a handle without write access.
async function syncFile(filePath: string): Promise<void> {
  const handle = await NodeFSP.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Flushes a directory entry so a rename into it survives power loss. Windows
// has no directory fsync: the handle opens but sync fails with EPERM, and
// NTFS journals the rename on its own.
async function syncDirectory(directory: string): Promise<void> {
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  } finally {
    await handle.close();
  }
}

function runCp(args: ReadonlyArray<string>, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile("cp", args, { signal }, (error) => resolve(error === null));
  });
}

// macOS fs.copyFile clone flags fall back to full copies.
async function copyDatabaseFile(
  source: string,
  destination: string,
  signal?: AbortSignal,
  fallback: (source: string, destination: string, signal?: AbortSignal) => Promise<void> = (
    source,
    destination,
  ) => NodeFS.promises.copyFile(source, destination),
): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  // `cp -c` replaces the destination with a new file, which would cut a
  // hard-linked database off from its other links; copy into it instead.
  const hardLinked =
    platform === "darwin" &&
    ((await NodeFSP.stat(destination).catch(() => undefined))?.nlink ?? 1) > 1;
  const args =
    platform === "darwin" && !hardLinked
      ? ["-c", source, destination]
      : platform === "linux"
        ? ["--reflink=auto", source, destination]
        : undefined;
  if (args !== undefined && (await runCp(args, signal))) return;
  signal?.throwIfAborted();
  await fallback(source, destination, signal);
}

const GIB = 1024 ** 3;
const COPY_CHUNK_BYTES = 4 * 1024 ** 2;
/**
 * Clones share blocks, but the trial server diverges from them as it writes,
 * migrations included, so a cloned backup still needs room for that churn.
 */
const CLONED_BACKUP_MIN_HEADROOM_BYTES = GIB;
const CLONED_BACKUP_HEADROOM_FRACTION = 0.1;
// A btrfs reflink was measured to add about 110 bytes of metadata per extent of the source file.
const REFLINK_METADATA_BYTES_PER_EXTENT = 144;
// The smallest btrfs block, so a file never has more extents than this many bytes each.
const MIN_EXTENT_BYTES = 4096;
// While the online backup holds its snapshot, the live WAL and its copy can each reach the server's 128 MiB gate.
const ONLINE_BACKUP_WAL_HEADROOM_BYTES = 2 * 128 * 1024 ** 2;

async function statDatabaseFiles(dbPath: string): Promise<ReadonlyArray<NodeFS.Stats>> {
  const stats: Array<NodeFS.Stats> = [];
  // SQLite keeps -wal and -shm beside the resolved file, not beside a symlink to it.
  const resolved = await NodeFSP.realpath(dbPath);
  for (const suffix of DB_FILE_SUFFIXES) {
    const stat = await NodeFSP.stat(`${resolved}${suffix}`).catch((cause: unknown) => {
      if (suffix !== "" && (cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw cause;
    });
    if (stat !== undefined) stats.push(stat);
  }
  return stats;
}

/**
 * - macOS: `cp -c` clones within one APFS volume and silently copies
 *   anywhere else, so every existing database file must share the backup
 *   directory's device, whose filesystem type must match the system volume's,
 *   which is always APFS.
 */
async function backupCanClone(dbPath: string, backupRoot: string): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  if (platform === "darwin") {
    const [backupDirectory, backupFs, systemFs] = await Promise.all([
      NodeFSP.stat(backupRoot),
      NodeFSP.statfs(backupRoot),
      NodeFSP.statfs("/"),
    ]);
    if (backupFs.type !== systemFs.type) return false;
    return (await statDatabaseFiles(dbPath)).every(
      (source) => source.dev === backupDirectory.dev && source.nlink === 1,
    );
  }
  if (platform !== "linux") return false;
  // Reflinking the database itself takes as long as the backup on fragmented files, so reflink
  // small files from its directory instead; btrfs refuses reflinks across differing No_COW flags.
  const resolved = await NodeFSP.realpath(dbPath);
  const noCopyOnWrite = new Set<boolean>();
  for (const suffix of DB_FILE_SUFFIXES) {
    const source = `${resolved}${suffix}`;
    if (suffix !== "" && !(await pathExists(source))) continue;
    noCopyOnWrite.add(await isNoCopyOnWrite(source));
  }
  const probeName = `.clone-probe-${NodeCrypto.randomUUID()}`;
  const probes: Array<string> = [];
  try {
    for (const enabled of noCopyOnWrite) {
      const source = NodePath.join(NodePath.dirname(resolved), `${probeName}-${enabled}`);
      const destination = NodePath.join(backupRoot, `${probeName}-${enabled}`);
      probes.push(source, destination);
      await NodeFSP.writeFile(source, "", { flag: "wx", mode: 0o600 });
      await setNoCopyOnWrite(source, enabled);
      // Larger than a block, so btrfs cannot store it inline.
      await NodeFSP.writeFile(source, NodeCrypto.randomBytes(64 * 1024));
      if (!(await runCp(["--reflink=always", source, destination]))) return false;
    }
    return true;
  } finally {
    for (const probe of probes) await NodeFSP.rm(probe, { force: true }).catch(() => undefined);
  }
}

// Btrfs reports free data space through statfs, but a reflink copies one extent reference per
// extent into metadata, which fills up first once every chunk is allocated. Read it from sysfs.
async function readBtrfsMetadataFreeBytes(directory: string): Promise<number | undefined> {
  if (!(await onBtrfs(directory))) return undefined;
  const target = await NodeFSP.realpath(directory);
  let source: string | undefined;
  let mountPointLength = -1;
  for (const line of (await NodeFSP.readFile("/proc/self/mountinfo", "utf8")).split("\n")) {
    const [fields, tail] = line.split(" - ");
    const [fsType, device] = tail?.split(" ") ?? [];
    const mountPoint = fields
      ?.split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, octal: string) =>
        String.fromCharCode(Number.parseInt(octal, 8)),
      );
    if (fsType !== "btrfs" || device === undefined || mountPoint === undefined) continue;
    const inside =
      target === mountPoint ||
      target.startsWith(mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`);
    // Later entries mount over earlier ones at the same point.
    if (inside && mountPoint.length >= mountPointLength) {
      source = device;
      mountPointLength = mountPoint.length;
    }
  }
  if (source === undefined) return undefined;
  const deviceName = NodePath.basename(await NodeFSP.realpath(source));
  const sysfs = "/sys/fs/btrfs";
  const readNumber = async (...segments: ReadonlyArray<string>) =>
    Number((await NodeFSP.readFile(NodePath.join(sysfs, ...segments), "utf8")).trim());
  for (const fsid of await NodeFSP.readdir(sysfs)) {
    if (!(await pathExists(NodePath.join(sysfs, fsid, "devices", deviceName)))) continue;
    let unallocated = 0;
    for (const device of await NodeFSP.readdir(NodePath.join(sysfs, fsid, "devices"))) {
      unallocated += (await readNumber(fsid, "devices", device, "size")) * 512;
    }
    for (const kind of ["data", "metadata", "system"]) {
      unallocated -= await readNumber(fsid, "allocation", kind, "disk_total");
    }
    const metadata = (name: string) => readNumber(fsid, "allocation", "metadata", name);
    const [total, diskTotal, used, reserved, pinned, mayUse] = await Promise.all([
      metadata("total_bytes"),
      metadata("disk_total"),
      metadata("bytes_used"),
      metadata("bytes_reserved"),
      metadata("bytes_pinned"),
      metadata("bytes_may_use"),
    ]);
    if (![total, diskTotal, used, reserved, pinned, mayUse, unallocated].every(Number.isFinite))
      return undefined;
    // Unallocated space can become new metadata chunks, at the metadata profile's ratio.
    const growable = diskTotal > 0 ? (Math.max(0, unallocated) * total) / diskTotal : 0;
    return total - used - reserved - pinned - mayUse + growable;
  }
  return undefined;
}

/** Undefined when filefrag is missing, fails or is aborted: a size-based guess would refuse updates that fit. */
export async function countExtents(
  file: string,
  command = "filefrag",
  signal?: AbortSignal,
): Promise<number | undefined> {
  const output = await new Promise<string | undefined>((resolve) => {
    NodeChildProcess.execFile(command, [file], { signal }, (error, stdout) =>
      resolve(error === null ? stdout : undefined),
    );
  });
  const found = output?.match(/: (\d+) extents? found\s*$/)?.[1];
  return found === undefined ? undefined : Number(found);
}

async function readCloneMetadataSpace(
  dbPath: string,
  backupRoot: string,
  signal?: AbortSignal,
): Promise<{ readonly free: number; readonly needed: number } | undefined> {
  const free = await readBtrfsMetadataFreeBytes(backupRoot);
  if (free === undefined) return undefined;
  const maxExtents = (await statDatabaseFiles(dbPath)).reduce(
    (total, file) => total + Math.ceil(file.size / MIN_EXTENT_BYTES),
    0,
  );
  const maxNeeded = maxExtents * REFLINK_METADATA_BYTES_PER_EXTENT;
  // Counting reads every extent's metadata, which on a fragmented file and a slow disk can outlast the request.
  if (free >= maxNeeded) return { free, needed: maxNeeded };
  const resolved = await NodeFSP.realpath(dbPath);
  let extents = 0;
  for (const suffix of DB_FILE_SUFFIXES) {
    const file = `${resolved}${suffix}`;
    if (suffix !== "" && !(await pathExists(file))) continue;
    const count = await countExtents(file, "filefrag", signal);
    if (count === undefined) return undefined;
    extents += count;
  }
  return { free, needed: extents * REFLINK_METADATA_BYTES_PER_EXTENT };
}

export interface BackupSpaceProbe {
  readonly readFreeBytes: (directory: string) => Promise<number>;
  readonly canClone: (dbPath: string, backupRoot: string) => Promise<boolean>;
  readonly cloneBlocksReads: (dbPath: string) => Promise<boolean>;
  /** Undefined when the filesystem keeps no separate metadata space the check can read. */
  readonly readCloneMetadataSpace: (
    dbPath: string,
    backupRoot: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly free: number; readonly needed: number } | undefined>;
}

const filesystemBackupSpaceProbe: BackupSpaceProbe = {
  readFreeBytes: async (directory) => {
    const stats = await NodeFSP.statfs(directory);
    return stats.bavail * fileSystemBlockSize(stats);
  },
  canClone: backupCanClone,
  cloneBlocksReads,
  readCloneMetadataSpace: (dbPath, backupRoot, signal) =>
    readCloneMetadataSpace(dbPath, backupRoot, signal).catch(() => undefined),
};

// A new update request means the previous server got through startup. A local install can
// clear the update record, so identify retained snapshots by name, never by exclusion.
// A paired snapshot's staging has unknown prior effects, so recovery keeps it for reconciliation.
async function removeAbandonedBackupCopies(backupRoot: string): Promise<void> {
  for (const entry of await NodeFSP.readdir(backupRoot)) {
    if (!entry.endsWith(".staging") && !entry.endsWith(".retained")) continue;
    const staging = NodePath.join(backupRoot, entry);
    if (
      entry.endsWith(".staging") &&
      (await pathExists(NodePath.join(staging, "paired-binding.json")))
    )
      continue;
    await NodeFSP.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

// The Linux 6.x minor version, by filesystem magic, from which reads of a file run during a clone of
// it. Before it, XFS holds the file's I/O lock exclusively (fixed in 6.7) and btrfs locks the source
// range (fixed in 6.10) through the clone, so every read waits for all of it. Kernels with the fix
// backported (XFS on 6.1.128, RHEL 9) look the same.
const CLONE_READS_FIXED_IN_MINOR = new Map([
  [0x58465342, 7], // XFS
  [0x9123683e, 10], // btrfs
]);

async function cloneBlocksReads(dbPath: string): Promise<boolean> {
  const fixedIn = CLONE_READS_FIXED_IN_MINOR.get((await NodeFSP.statfs(dbPath)).type);
  if (fixedIn === undefined) return false;
  const [major = 0, minor = 0] = NodeOS.release()
    .split(".")
    .map((part) => Number.parseInt(part));
  return major < 6 || (major === 6 && minor < fixedIn);
}

/** Check before stopping the server so full disks refuse updates without an outage. */
export async function databaseBackupBlocker(
  baseDir: string,
  dbPath: string,
  probe: Partial<BackupSpaceProbe> = {},
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { readFreeBytes, canClone, readCloneMetadataSpace } = {
    ...filesystemBackupSpaceProbe,
    ...probe,
  };
  const backupRoot = NodePath.join(baseDir, "runtime", "db-backup");
  await NodeFSP.mkdir(backupRoot, { recursive: true, mode: 0o700 });
  if (await isNoCopyOnWrite(dbPath)) await markNoCopyOnWrite(backupRoot);
  await removeAbandonedBackupCopies(backupRoot);
  const [files, free, metadata] = await Promise.all([
    statDatabaseFiles(dbPath),
    readFreeBytes(backupRoot),
    readCloneMetadataSpace(dbPath, backupRoot, signal),
  ]);
  // Unlike a missing filefrag, a retry can finish: the aborted count leaves extents it read in the page cache.
  if (metadata === undefined && signal?.aborted) {
    return "Checking that the database backup fits took too long. The server was not stopped. Retry the update.";
  }
  const size = files.reduce((total, file) => total + file.size, 0);
  const gb = (bytes: number) => (bytes / GIB).toFixed(1);
  // Only a reflink copies every extent reference; a full copy writes few, large extents.
  if (
    metadata !== undefined &&
    metadata.free < metadata.needed &&
    (await canClone(dbPath, backupRoot))
  ) {
    const mb = (bytes: number) => Math.ceil(bytes / 1024 ** 2);
    return `Not enough free filesystem metadata space to back up the database before updating: ${mb(metadata.needed)} MB needed, ${mb(metadata.free)} MB free. Free up disk space and try again. The server was not stopped.`;
  }
  const fullCopyBytes = size * 1.05 + ONLINE_BACKUP_WAL_HEADROOM_BYTES;
  if (free >= fullCopyBytes) return undefined;
  const clonedBytes = Math.max(
    CLONED_BACKUP_MIN_HEADROOM_BYTES,
    size * CLONED_BACKUP_HEADROOM_FRACTION,
  );
  const needed = (await canClone(dbPath, backupRoot)) ? clonedBytes : fullCopyBytes;
  if (free >= needed) return undefined;
  return `Not enough free disk space to back up the database before updating: ${gb(needed)} GB needed, ${gb(free)} GB free. Free up disk space and try again. The server was not stopped.`;
}

// fs.copyFile cannot be cancelled. Both files are closed before this rejects, as Windows cannot
// remove a directory while a file in it is open.
async function copyInChunks(
  source: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  await using input = await NodeFSP.open(source, "r");
  await using output = await NodeFSP.open(destination, "w");
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  while (true) {
    signal?.throwIfAborted();
    const { bytesRead } = await input.read(buffer, 0, buffer.length);
    if (bytesRead === 0) return;
    await output.writeFile(buffer.subarray(0, bytesRead));
  }
}

// A child-process copy: closing any descriptor this process opens on the database drops the snapshot's POSIX locks.
async function copyWithoutOpening(
  source: string,
  destination: string,
  signal?: AbortSignal,
  cpFlags: ReadonlyArray<string> = [],
): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  if (process.platform === "win32") return copyInChunks(source, destination, signal);
  if (!(await runCp([...cpFlags, source, destination], signal))) {
    throw new Error(`cp ${[...cpFlags, source].join(" ")} failed.`);
  }
}

// Copies or reflinks the main file while the server runs; an open read transaction stops SQLite
// resetting the WAL, which `finish` copies after the stop and which overrides any page the copy
// caught mid-checkpoint. Leave out `-shm`: its backfill count could make SQLite trust pages from a
// partial checkpoint.
async function startOnlineDatabaseBackup(
  baseDir: string,
  pending: PendingServiceUpdate,
  signal: AbortSignal,
  log: (line: string) => void,
  probe: Partial<BackupSpaceProbe> = {},
): Promise<(() => Promise<void>) | undefined> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  if (await pathExists(backupDir)) return undefined;
  const { canClone, cloneBlocksReads } = { ...filesystemBackupSpaceProbe, ...probe };
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  let clone: boolean;
  try {
    clone = await canClone(pending.dbPath, NodePath.dirname(backupDir));
    // macOS `cp -c` clones a file in one step, so the offline backup clones it after the stop.
    if (clone && (platform !== "linux" || (await cloneBlocksReads(pending.dbPath))))
      return undefined;
  } catch {
    return undefined;
  }
  const NodeSqlite = await import("node:sqlite").catch(() => undefined);
  if (NodeSqlite === undefined) return undefined;

  // Reopen the copy as rollback would, with a fresh WAL index. A full integrity_check would
  // read the entire history again while the server is down.
  const databaseHead = (filename: string) => {
    const db = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
    try {
      return db
        .prepare(`
          SELECT page_count, (SELECT MAX(sequence) FROM orchestration_events) AS sequence
          FROM pragma_page_count
        `)
        .get();
    } finally {
      db.close();
    }
  };

  const stagingDir = `${backupDir}.staging`;
  const discardStaging = () =>
    NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  const fallBack = async (cause: unknown) => {
    await discardStaging();
    // A stop aborts the copy; the offline backup then sees the abort and leaves the update pending.
    if (signal.aborted) return undefined;
    log(
      `[service-launcher] Copying the database while the server runs failed; backing it up offline: ${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
    return undefined;
  };
  let snapshot: InstanceType<typeof NodeSqlite.DatabaseSync> | undefined;
  // SQLite keeps -wal beside the resolved file, not beside a symlink to it.
  let dbPath = pending.dbPath;
  const mainCopy = databaseBackupFile(stagingDir, "");
  let snapshotSize: number;
  const release = () => {
    try {
      snapshot?.close();
    } catch {}
    snapshot = undefined;
  };
  try {
    await discardStaging();
    await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
    dbPath = await NodeFSP.realpath(pending.dbPath);
    snapshot = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const mode = String(snapshot.prepare("PRAGMA journal_mode").get()?.journal_mode);
    if (mode.toLowerCase() !== "wal") throw new Error(`journal_mode is ${mode}, not wal.`);
    snapshot.exec("BEGIN");
    snapshot.prepare("SELECT count(*) FROM sqlite_schema").get();
    const startedAt = performance.now();
    log(
      "[service-launcher] Backing up the database before the update. The server keeps running until the copy finishes.\n",
    );
    if (clone) await checkpointUpToSnapshot(NodeSqlite.DatabaseSync, dbPath, signal);
    // A checkpoint mid-copy can truncate the file to the snapshot's page count when a vacuum shrank it.
    const pages = snapshot
      .prepare("SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size")
      .get();
    snapshotSize = Math.min((await NodeFSP.stat(dbPath)).size, Number(pages?.bytes));
    // The space check only covers a clone, so a failed one must not become a full copy here.
    await copyWithoutOpening(dbPath, mainCopy, signal, clone ? ["--reflink=always"] : []);
    await syncFile(mainCopy);
    signal.throwIfAborted();
    log(
      `[service-launcher] Copied the database in ${((performance.now() - startedAt) / 1000).toFixed(1)}s. Stopping the server to finish the update.\n`,
    );
  } catch (cause) {
    release();
    return fallBack(cause);
  }
  return async () => {
    try {
      const wal = `${dbPath}-wal`;
      if (!(await pathExists(wal)))
        throw new Error("the WAL disappeared while the snapshot was open.");
      const walCopy = databaseBackupFile(stagingDir, "-wal");
      await copyWithoutOpening(wal, walCopy, signal);
      await syncFile(walCopy);
      release();
      // The WAL can supply both page one and the latest event even if older pages are missing.
      if ((await NodeFSP.stat(mainCopy)).size < snapshotSize) {
        throw new Error("The database copy is shorter than the original.");
      }
      const live = databaseHead(dbPath);
      const copy = databaseHead(mainCopy);
      if (
        !live ||
        !copy ||
        live.page_count !== copy.page_count ||
        live.sequence !== copy.sequence
      ) {
        throw new Error("The backup does not match the stopped database.");
      }
      await NodeFSP.rm(databaseBackupFile(stagingDir, "-shm"), { force: true });
      await syncDirectory(stagingDir);
      await NodeFSP.rename(stagingDir, backupDir);
      await syncDirectory(NodePath.dirname(backupDir));
    } catch (cause) {
      release();
      await fallBack(cause);
    }
  };
}

// No checkpoint can pass the held snapshot, so once one reaches it none writes the main file
// mid-copy: on XFS one waiting behind the reflink stalls every reader. Best effort, as the WAL
// overrides pages. A second connection, as SQLite won't checkpoint in a read transaction; closing it
// while the snapshot is open is safe because SQLite keeps the descriptor for the snapshot's locks.
async function checkpointUpToSnapshot(
  DatabaseSync: typeof import("node:sqlite").DatabaseSync,
  dbPath: string,
  signal: AbortSignal,
): Promise<void> {
  let db: InstanceType<typeof DatabaseSync> | undefined;
  try {
    db = new DatabaseSync(dbPath, { timeout: 5_000 });
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
    // A reader on an older snapshot or a concurrent checkpoint can stop one short. Under steady
    // writes, frames past the snapshot keep it from ever reporting done, so it runs all attempts.
    for (let attempt = 0; attempt < 10 && !signal.aborted; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 100));
      const result = checkpoint.get();
      if (result?.busy === 0 && result.log === result.checkpointed) return;
    }
  } catch {
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

// A read transaction stops another process (a `t3` CLI command) closing the database from
// checkpointing past the snapshot and deleting the WAL mid-copy. Leave out `-shm`, as the online
// backup does: its backfill count could make SQLite trust pages the copy caught mid-checkpoint.
async function openDatabaseSnapshot(
  dbPath: string,
): Promise<{ readonly close: () => void } | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  // Another process opening or closing the database holds its locks briefly; wait as servers do.
  const snapshot = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    snapshot.exec("BEGIN");
    snapshot.prepare("SELECT count(*) FROM sqlite_schema").get();
    return snapshot;
  } catch (cause) {
    snapshot.close();
    // SQLITE_NOTADB: nothing SQLite can lock, so copy the files as they are.
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 26) return undefined;
    throw cause;
  }
}

const QUALIFIED_DATABASE_COPY_ATTEMPTS = 3;

// Only a checkpoint writes the main file; a reader that adds or removes -wal and -shm does not.
const databaseFileStamp = async (dbPath: string) => {
  const file = await NodeFSP.open(dbPath, "r");
  try {
    const { ino, size, mtimeNs } = await file.stat({ bigint: true });
    // Two commits can share one filesystem clock tick. Include the SQLite header change counter.
    const counter = Buffer.alloc(4);
    await file.read(counter, 0, counter.length, 24);
    return [ino, size, mtimeNs, counter.readUInt32BE()].join(":");
  } finally {
    await file.close();
  }
};

/**
 * A completed backup is never overwritten because a restarted launcher may be looking at
 * database writes from an earlier attempt by the same trial.
 */
async function backupDatabaseOnce(
  baseDir: string,
  pending: PendingServiceUpdate,
  adapter?: QualifiedBackupAdapter,
  signal?: AbortSignal,
): Promise<void> {
  validateDatabasePathForBaseDir(baseDir, pending.dbPath);
  const backupDir = databaseBackupDir(baseDir, pending.id);
  if (await pathExists(backupDir)) {
    if (!(await databaseBackupAvailable(baseDir, pending.id))) {
      throw new Error("Cannot use an incomplete database backup.");
    }
    if (pending.qualified !== undefined) await validatePairedBackup(baseDir, pending, backupDir);
    if (
      pending.stateRecovery === "clone-required" &&
      (await readQualifiedBackupReceipt(baseDir, pending.id))?.method !== "clone"
    )
      throw new Error(
        "recovery-clone-unavailable: The retained snapshot does not prove a strict clone.",
      );
    return;
  }

  const stagingDir = `${backupDir}.staging`;
  if (pending.qualified !== undefined && (await pathExists(stagingDir)))
    throw new Error("An occupied paired snapshot staging path was preserved for reconciliation.");
  if (pending.qualified === undefined)
    await NodeFSP.rm(stagingDir, { recursive: true, force: true });
  await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
  try {
    // SQLite keeps -wal and -shm beside the resolved file, not beside a symlink to it.
    const dbPath = await NodeFSP.realpath(pending.dbPath);
    const startedAt = new Date().toISOString();
    const started = performance.now();
    let method: "clone" | "copy" = "clone";
    let bytes = 0;
    let copyMs = 0;
    let syncMs = 0;
    if (pending.qualified !== undefined) {
      // Stopped-server ownership does not hold back a `t3` CLI command, and its close checkpoints
      // into the main file. A copy that overlapped one can be torn, so it is taken again.
      for (let attempt = 1; ; attempt++) {
        const before = await databaseFileStamp(dbPath);
        method = "clone";
        bytes = 0;
        for (const suffix of DB_FILE_SUFFIXES) {
          signal?.throwIfAborted();
          const source = `${dbPath}${suffix}`;
          if (suffix !== "" && !(await pathExists(source))) continue;
          const destination = databaseBackupFile(stagingDir, suffix);
          const copyStarted = performance.now();
          const copied = await copyQualifiedBackupFile(source, destination, adapter, {
            cloneRequired: pending.stateRecovery === "clone-required",
          });
          copyMs += performance.now() - copyStarted;
          bytes += copied.bytes;
          if (copied.method === "copy") method = "copy";
          const syncStarted = performance.now();
          await syncFile(destination);
          syncMs += performance.now() - syncStarted;
        }
        if ((await databaseFileStamp(dbPath)) === before) break;
        if (attempt === QUALIFIED_DATABASE_COPY_ATTEMPTS)
          throw new Error(
            "recovery-state-changed: The database kept changing while it was copied.",
          );
        for (const suffix of DB_FILE_SUFFIXES)
          await NodeFSP.rm(databaseBackupFile(stagingDir, suffix), { force: true });
      }
      const settingsTiming = await backupPairedSettings(
        baseDir,
        stagingDir,
        adapter,
        pending.stateRecovery === "clone-required",
      );
      bytes += settingsTiming.bytes;
      if (settingsTiming.method === "copy") method = "copy";
      copyMs += settingsTiming.copyMs;
      syncMs += settingsTiming.syncMs;
      const bindingPath = NodePath.join(stagingDir, "paired-binding.json");
      await NodeFSP.writeFile(
        bindingPath,
        JSON.stringify({ transactionId: pending.id, qualified: pending.qualified }),
        { flag: "wx", mode: 0o600 },
      );
      const bindingSyncStarted = performance.now();
      await syncFile(bindingPath);
      syncMs += performance.now() - bindingSyncStarted;
      await writeQualifiedBackupReceipt(stagingDir, {
        protocol: 1,
        updateId: pending.id,
        method,
        bytes,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: performance.now() - started,
        copyMs,
        syncMs,
      });
    }
    // Only an unpaired backup copies a live database; a read transaction pins its snapshot.
    const snapshot =
      pending.qualified === undefined ? await openDatabaseSnapshot(dbPath) : undefined;
    try {
      for (const suffix of pending.qualified === undefined ? DB_FILE_SUFFIXES : []) {
        signal?.throwIfAborted();
        if (suffix === "-shm" && snapshot !== undefined) continue;
        const source = `${dbPath}${suffix}`;
        if (suffix !== "" && !(await pathExists(source))) continue;
        const destination = databaseBackupFile(stagingDir, suffix);
        await copyDatabaseFile(
          source,
          destination,
          signal,
          snapshot === undefined ? undefined : copyWithoutOpening,
        );
        await syncFile(destination);
      }
    } finally {
      snapshot?.close();
    }
    await syncDirectory(stagingDir);
    await NodeFSP.rename(stagingDir, backupDir);
    await syncDirectory(NodePath.dirname(backupDir));
  } catch (cause) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

async function backupPairedSettings(
  baseDir: string,
  destination: string,
  adapter?: QualifiedBackupAdapter,
  cloneRequired = false,
): Promise<{
  readonly copyMs: number;
  readonly syncMs: number;
  readonly bytes: number;
  readonly method: "clone" | "copy";
}> {
  const present: string[] = [];
  let bytes = 0;
  let method: "clone" | "copy" = "clone";
  let copyMs = 0;
  let syncMs = 0;
  for (const name of PAIRED_SETTINGS) {
    const source = NodePath.join(baseDir, "userdata", name);
    if (!(await pathExists(source))) continue;
    const stat = await NodeFSP.lstat(source);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error("Startup settings must be regular files.");
    const target = NodePath.join(destination, name);
    const copyStarted = performance.now();
    const copied = await copyQualifiedBackupFile(source, target, adapter, { cloneRequired });
    bytes += copied.bytes;
    if (copied.method === "copy") method = "copy";
    copyMs += performance.now() - copyStarted;
    const syncStarted = performance.now();
    await syncFile(target);
    syncMs += performance.now() - syncStarted;
    present.push(name);
  }
  const manifest = NodePath.join(destination, "paired-settings.json");
  await NodeFSP.writeFile(manifest, JSON.stringify(present), { flag: "wx", mode: 0o600 });
  const syncStarted = performance.now();
  await syncFile(manifest);
  syncMs += performance.now() - syncStarted;
  return { copyMs, syncMs, bytes, method };
}

async function restorePairedSettings(
  baseDir: string,
  backupDir: string,
  adapter?: QualifiedBackupAdapter,
): Promise<void> {
  const manifest: unknown = JSON.parse(
    await NodeFSP.readFile(NodePath.join(backupDir, "paired-settings.json"), "utf8"),
  );
  if (
    !Array.isArray(manifest) ||
    manifest.some(
      (name) => typeof name !== "string" || !PAIRED_SETTINGS.some((allowed) => name === allowed),
    )
  )
    throw new Error("Paired settings receipt is invalid.");
  for (const name of PAIRED_SETTINGS) {
    const target = NodePath.join(baseDir, "userdata", name);
    if (manifest.includes(name)) {
      await restoreQualifiedBackupFile(NodePath.join(backupDir, name), target, adapter);
    } else await NodeFSP.rm(target, { force: true });
  }
  await syncDirectory(NodePath.join(baseDir, "userdata"));
}

async function validatePairedBackup(
  baseDir: string,
  pending: PendingServiceUpdate,
  directory: string,
): Promise<void> {
  const bindingPath = NodePath.join(directory, "paired-binding.json");
  const stat = await NodeFSP.lstat(bindingPath);
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error("Paired backup binding is not a regular file.");
  const binding: unknown = JSON.parse(await NodeFSP.readFile(bindingPath, "utf8"));
  if (
    JSON.stringify(binding) !==
      JSON.stringify({ transactionId: pending.id, qualified: pending.qualified }) ||
    pending.qualified?.binding.baseDir !== (await NodeFSP.realpath(baseDir))
  )
    throw new Error("Paired backup belongs to a different transaction or native home.");
  const settings = await NodeFSP.lstat(NodePath.join(directory, "paired-settings.json"));
  if (!settings.isFile() || settings.isSymbolicLink())
    throw new Error("Paired backup settings receipt is incomplete.");
}

const databaseBackupAvailable = async (baseDir: string, updateId: string): Promise<boolean> => {
  try {
    const stat = await NodeFSP.lstat(databaseBackupFile(databaseBackupDir(baseDir, updateId), ""));
    return stat.isFile() && !stat.isSymbolicLink();
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw cause;
  }
};

export const restoreMarkerPath = (baseDir: string, updateId: string) =>
  NodePath.join(databaseBackupDir(baseDir, updateId), RESTORE_MARKER);

const databaseRestorePending = (baseDir: string, pending: PendingServiceUpdate) =>
  pathExists(restoreMarkerPath(baseDir, pending.id));

/** Mark rollback before changing live files so launcher recovery cannot boot a partial restore. */
async function markDatabaseRestorePending(backupDir: string): Promise<void> {
  const markerPath = NodePath.join(backupDir, RESTORE_MARKER);
  if (!(await pathExists(markerPath))) {
    const handle = await NodeFSP.open(markerPath, "wx", 0o600);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(backupDir);
  }
}

/**
 * The file a restore writes for `path`: where its symlinks lead, even when the
 * last target is missing, as after a crash between `cp -c` removing a file
 * and cloning over it.
 */
async function restoreTarget(path: string): Promise<string> {
  let current = path;
  for (let hops = 0; hops < 40; hops++) {
    try {
      return await NodeFSP.realpath(current);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
    const link = await NodeFSP.readlink(current).catch((cause: unknown) => {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EINVAL") return undefined;
      throw cause;
    });
    if (link === undefined) return current;
    // Joined without normalizing: a `..` in the link must follow directory links
    // the way the filesystem does, not cancel a path segment.
    current = NodePath.isAbsolute(link)
      ? link
      : `${await NodeFSP.realpath(NodePath.dirname(current))}${NodePath.sep}${link}`;
  }
  throw new Error(`Too many symbolic links resolving ${path}.`);
}

// SQLite lets a database leave WAL mode only when no other connection holds state for it. One
// that is open but has not read yet does not count: under exclusive locking mode, which keeps
// the lock with no gap, it waits on its busy timeout and continues on the restored file.
// "busy": another process keeps the database open. undefined: SQLite cannot lock it at all.
async function lockDatabase(dbPath: string): Promise<(() => void) | "busy" | undefined> {
  if (!(await pathExists(dbPath))) return undefined;
  const NodeSqlite = await import("node:sqlite").catch(() => undefined);
  if (NodeSqlite === undefined) return undefined;
  const deadline = performance.now() + DATABASE_LOCK_WAIT_MS;
  for (;;) {
    let db: InstanceType<typeof NodeSqlite.DatabaseSync> | undefined;
    try {
      const opened = new NodeSqlite.DatabaseSync(dbPath);
      db = opened;
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      if (db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode === "delete") {
        // A database that was already in rollback-journal mode is not locked until here.
        db.exec("BEGIN EXCLUSIVE");
        return () => opened.close();
      }
      db.close();
    } catch (error) {
      db?.close();
      // SQLITE_BUSY and SQLITE_LOCKED; node:sqlite reports extended codes whose low byte is the primary code.
      const code = (error as { readonly errcode?: unknown }).errcode;
      if (typeof code !== "number" || ((code & 0xff) !== 5 && (code & 0xff) !== 6))
        return undefined;
    }
    if (performance.now() >= deadline) return "busy";
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The lock on the staged copy can leave a journal that SQLite would replay over the next copy.
async function removeStagedRestore(staged: string): Promise<void> {
  for (const suffix of [...DB_FILE_SUFFIXES, "-journal"]) {
    await NodeFSP.rm(`${staged}${suffix}`, { force: true });
  }
}

// The update's id keeps the cleanup from removing a file this restore did not create.
const stagedRestorePath = async (pending: PendingServiceUpdate) =>
  `${await restoreTarget(pending.dbPath)}.restore-${pending.id}`;

// Fold the backup's WAL into the staged copy, so the restored database is one file. A process
// that still has the old files open can delete `<db>-wal` by path when it closes.
async function applyStagedWal(staged: string): Promise<void> {
  const NodeSqlite = await import("node:sqlite");
  const db = new NodeSqlite.DatabaseSync(staged);
  try {
    const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (result?.busy !== 0) throw new Error(`Could not apply the WAL to ${staged}.`);
  } finally {
    db.close();
  }
  // The last connection to close deletes the WAL and its index. SQLite leaves an empty WAL
  // beside a database that is not in WAL mode; that file holds nothing.
  const left = await NodeFSP.stat(`${staged}-wal`).catch(() => undefined);
  if (left !== undefined && left.size > 0) throw new Error(`The WAL beside ${staged} remained.`);
  for (const suffix of ["-wal", "-shm"] as const) {
    await NodeFSP.rm(`${staged}${suffix}`, { force: true });
  }
}

const allocatedBytes = ({ size, blocks }: NodeFS.Stats) =>
  blocks > 0 ? Math.min(size, blocks * 512) : size;

function isOutOfSpace(error: unknown): boolean {
  const { code, errcode } = error as { readonly code?: unknown; readonly errcode?: unknown };
  // SQLite reports a full disk as SQLITE_FULL; extended codes keep the primary code in the low byte.
  return (
    code === "ENOSPC" ||
    code === "EDQUOT" ||
    (typeof errcode === "number" && (errcode & 0xff) === 13)
  );
}

// Each retry would otherwise fill the disk before failing. Allocated sizes are a lower bound, so
// this does not refuse a copy that fits on a filesystem that compresses.
async function assertRoomToRestore(
  mainBackup: string,
  mainTarget: string,
  reclaimed = 0,
  probe: Partial<BackupSpaceProbe> = {},
): Promise<void> {
  const { canClone, readFreeBytes } = { ...filesystemBackupSpaceProbe, ...probe };
  const directory = NodePath.dirname(mainTarget);
  const files = await statDatabaseFiles(mainBackup);
  const needed = files.reduce((total, file) => total + allocatedBytes(file), 0) - reclaimed;
  const free = await readFreeBytes(directory);
  if (free >= needed || (await canClone(mainBackup, directory).catch(() => true))) return;
  throw Object.assign(new Error(`${needed} bytes needed, ${free} bytes available`), {
    code: "ENOSPC",
  });
}

// Copying over files another process holds lets it write stale pages into the restore. Under
// SQLite's lock no such process exists, so copy in place. Otherwise rename new files into place:
// the holder keeps the old inodes, and SQLite skips its close-time checkpoint and WAL delete
// once the file it opened has moved.
async function restoreDatabaseBackup(
  baseDir: string,
  pending: PendingServiceUpdate,
  probe: Partial<BackupSpaceProbe> = {},
  adapter?: QualifiedBackupAdapter,
): Promise<void> {
  validateDatabasePathForBaseDir(baseDir, pending.dbPath);
  const backupDir = databaseBackupDir(baseDir, pending.id);
  if (!(await databaseBackupAvailable(baseDir, pending.id))) {
    fenceNativeStoreAuthorityForBaseDir(baseDir);
    throw new Error("Cannot rollback while the native database backup is missing.");
  }
  // Persist restore intent before moving live files or fencing authority; restart
  // resumes the same rename journal and never captures partly restored state.
  if (pending.qualified !== undefined) {
    await validatePairedBackup(baseDir, pending, backupDir);
  }
  await markDatabaseRestorePending(backupDir);
  fenceNativeStoreAuthorityForBaseDir(baseDir);
  if (pending.qualified !== undefined)
    await retainQualifiedAdvancedState(baseDir, pending.dbPath, backupDir);
  // SQLite keeps -wal and -shm beside the resolved database file, not beside a symlink to it.
  const mainTarget = await restoreTarget(pending.dbPath);
  const mainBackup = databaseBackupFile(backupDir, "");
  if (!(await pathExists(mainBackup))) {
    throw new Error(
      `Cannot restore ${mainTarget}. The main database is missing from ${backupDir}. Stop the service and preserve that folder, ${mainTarget}, and its -wal and -shm files. Recover the matching backup before restarting.`,
    );
  }
  const directories = new Set([NodePath.dirname(pending.dbPath), NodePath.dirname(mainTarget)]);
  const removeSidecars = async () => {
    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      await NodeFSP.rm(`${mainTarget}${suffix}`, { force: true });
      await NodeFSP.rm(`${pending.dbPath}${suffix}`, { force: true });
    }
  };
  if (pending.qualified !== undefined) {
    // A paired snapshot restores by clone, under stopped-server ownership with authority fenced.
    for (const suffix of DB_FILE_SUFFIXES) {
      const livePath = suffix === "" ? pending.dbPath : `${mainTarget}${suffix}`;
      if (livePath !== `${pending.dbPath}${suffix}`) {
        await NodeFSP.rm(`${pending.dbPath}${suffix}`, { force: true });
      }
      const source = databaseBackupFile(backupDir, suffix);
      if (await pathExists(source)) {
        // Restore through the symlink target so replacing a clone preserves the link itself.
        const target = await restoreTarget(livePath);
        await restoreQualifiedBackupFile(source, target, adapter);
        directories.add(NodePath.dirname(target));
      } else {
        await NodeFSP.rm(livePath, { force: true });
      }
    }
    for (const directory of directories) await syncDirectory(directory);
    await restorePairedSettings(baseDir, backupDir, adapter);
    advanceNativeStoreAuthorityForBaseDir(baseDir, pending.dbPath);
    return;
  }
  const walBackup = databaseBackupFile(backupDir, "-wal");
  const staged = await stagedRestorePath(pending);
  await removeStagedRestore(staged);

  // Windows file locks are mandatory, and this lock is untested there: copy in place as before.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const lock = process.platform === "win32" ? undefined : await lockDatabase(mainTarget);
  if (lock !== "busy") {
    const copyWal = async () => {
      if (!(await pathExists(walBackup))) return;
      await copyDatabaseFile(walBackup, `${mainTarget}-wal`);
      // Sync the WAL under the lock: once released, a process that writes and closes deletes it.
      await syncFile(`${mainTarget}-wal`);
    };
    try {
      await removeSidecars();
      const replaced = await NodeFSP.stat(mainTarget).catch(() => undefined);
      await assertRoomToRestore(
        mainBackup,
        mainTarget,
        replaced === undefined ? 0 : allocatedBytes(replaced),
        probe,
      );
      if (lock === undefined) {
        // SQLite could not take a lock (not a database, a full disk), and nothing shows another
        // process: copy in place as before. The rename below needs room for a second copy.
        await copyDatabaseFile(mainBackup, mainTarget);
        await copyWal();
      } else {
        // The main file goes last: a copy that falls back to this process closes a descriptor
        // on it, which drops the lock, and macOS `cp -c` replaces the file the lock is on.
        // Empty the old file first, so the WAL has the space a main-file-first copy frees. Not
        // on macOS: a connection left on an emptied old file would delete the WAL beside it.
        // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
        if (process.platform !== "darwin") await runCp(["/dev/null", mainTarget]);
        await copyWal();
        await copyDatabaseFile(mainBackup, mainTarget);
      }
    } finally {
      lock?.();
    }
    await syncFile(mainTarget);
    for (const directory of directories) await syncDirectory(directory);
    advanceNativeStoreAuthorityForBaseDir(baseDir, pending.dbPath);
    return;
  }

  await assertRoomToRestore(mainBackup, mainTarget, 0, probe);
  // Match the live file's mode and btrfs No_COW flag, which a copy in place keeps.
  const { mode } = await NodeFSP.stat(mainTarget);
  await NodeFSP.writeFile(staged, "", { flag: "wx", mode: mode & 0o777 });
  await setNoCopyOnWrite(staged, await isNoCopyOnWrite(mainTarget));
  try {
    await copyDatabaseFile(mainBackup, staged);
    // Creation applies the umask and a fallback copy takes the backup's mode.
    await NodeFSP.chmod(staged, mode & 0o777);
    if (await pathExists(walBackup)) {
      await copyDatabaseFile(walBackup, `${staged}-wal`);
      await applyStagedWal(staged);
    }
    await syncFile(staged);
    // The lock follows the file through the rename: a process that opens the restored database
    // waits until the leftovers below are gone, so the cleanup cannot remove a WAL it started.
    const unlockStaged = await lockDatabase(staged);
    if (typeof unlockStaged !== "function") throw new Error(`Could not lock ${staged}.`);
    try {
      // Rename into the symlink target; renaming over the link would replace it. The trial's
      // database stays in place until here, so no process finds the path empty and creates one.
      await NodeFSP.rename(staged, mainTarget);
      // The trial's WAL and journal would replay into the restored database.
      await removeSidecars();
    } finally {
      unlockStaged();
    }
  } catch (error) {
    // A leftover copy would hold the free space the next start waits for. The retry starts over.
    await removeStagedRestore(staged).catch(() => undefined);
    throw error;
  }
  for (const directory of directories) await syncDirectory(directory);
  advanceNativeStoreAuthorityForBaseDir(baseDir, pending.dbPath);
}

async function discardDatabaseBackup(
  baseDir: string,
  updateId: string,
  removeStaging: (stagingDir: string) => Promise<void> = (stagingDir) =>
    NodeFSP.rm(stagingDir, { recursive: true, force: true }),
): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, updateId);
  const stagingDir = `${backupDir}.staging`;
  // Recovery trusts the published directory as a complete snapshot while the update is pending.
  if (await pathExists(backupDir)) {
    await NodeFSP.rename(backupDir, stagingDir);
    await syncDirectory(NodePath.dirname(backupDir));
  }
  await removeStaging(stagingDir).catch(() => undefined);
}

function recoveryCleanupCategory(cause: unknown): string {
  const category =
    cause instanceof Error
      ? /^recovery-cleanup: ([a-z][a-z-]{0,63})$/.exec(cause.message)?.[1]
      : undefined;
  return category === undefined ? "" : ` (${category})`;
}

async function cleanupTerminalDatabaseBackup(
  baseDir: string,
  pending: PendingServiceUpdate,
  terminal?: "committed" | "rolled-back" | "failed-before-trial",
  required = false,
  log: (line: string) => void = (line) => void process.stderr.write(line),
): Promise<void> {
  try {
    if (pending.qualified === undefined) await discardDatabaseBackup(baseDir, pending.id);
    else if (terminal !== undefined)
      await removeQualifiedRecoveryPayload(
        baseDir,
        pending.id,
        pending.dbPath,
        { transactionId: pending.id, qualified: pending.qualified },
        terminal,
      );
  } catch (cause) {
    if (required) throw cause;
    log(
      `[service-launcher] Recovery payload cleanup did not finish${recoveryCleanupCategory(cause)}; the durable update outcome is unchanged and remaining recovery files were retained.\n`,
    );
  }
}

export async function readServiceState(filePath: string): Promise<ServiceState> {
  const contents = await NodeFSP.readFile(filePath, "utf8");
  const state = parseServiceState(contents) ?? adoptLegacyServiceState(contents);
  if (state === undefined) throw new Error("Service state is invalid or unsupported.");
  return state;
}

// An older coordinator can write protocol 2 beside a newer runtime. Adopt
// only its install record, in memory: rewriting it outside the selection lock
// could replace state a concurrent install wrote after this read.
function adoptLegacyServiceState(contents: string): ServiceState | undefined {
  const legacy = parseLegacyServiceState(contents);
  return legacy && { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: legacy.activeVersion };
}

export async function writeServiceState(filePath: string, state: ServiceState): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
  await replaceFileDurably(filePath, `${JSON.stringify(state, null, 2)}\n`);
}

async function replaceFileDurably(filePath: string, contents: string | Uint8Array): Promise<void> {
  const directory = NodePath.dirname(filePath);
  const tempPath = NodePath.join(
    directory,
    `.${NodePath.basename(filePath)}.${process.pid}.${NodeCrypto.randomUUID()}`,
  );
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(tempPath, "wx", 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await NodeFSP.rename(tempPath, filePath);
    await syncDirectory(directory);
  } finally {
    await handle?.close().catch(() => undefined);
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function readStateContents(statePath: string): Promise<string | undefined> {
  return NodeFSP.readFile(statePath, "utf8").catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  });
}

const missingServiceStateRuntime = "Service state is missing and no installed runtime was found.";
const missingServiceStateEvidence =
  "Service state is missing and retained runtime or recovery evidence requires reconciliation.";

function recoveryStat(path: string) {
  return NodeFSP.lstat(path).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  });
}

function isRecoveryOwned(stat: NodeFS.Stats): boolean {
  const uid = process.getuid?.();
  return uid === undefined || (stat.uid === uid && (stat.mode & 0o022) === 0);
}

async function recoveryDirectoryEntries(path: string) {
  const stat = await recoveryStat(path);
  if (stat === undefined) return [];
  if (!stat.isDirectory() || !isRecoveryOwned(stat)) throw new Error(missingServiceStateEvidence);
  return NodeFSP.readdir(path, { withFileTypes: true });
}

async function recoveryRuntimeExists(baseDir: string, version: string): Promise<boolean> {
  const paths = runtimePaths(baseDir, version);
  const [directory, entry, sentinel] = await Promise.all([
    recoveryStat(paths.versionDir),
    recoveryStat(paths.entryPath),
    recoveryStat(paths.sentinelPath),
  ]);
  return (
    directory?.isDirectory() === true &&
    isRecoveryOwned(directory) &&
    entry?.isFile() === true &&
    isRecoveryOwned(entry) &&
    sentinel?.isFile() === true &&
    isRecoveryOwned(sentinel) &&
    (await NodeFSP.readFile(paths.sentinelPath, "utf8")).trim() === version
  );
}

/** Recover only a legacy install selection. Jones receipts can describe staged or interrupted work. */
async function installedRuntimeVersion(
  baseDir: string,
  serviceUnit: ServiceUnit | undefined,
): Promise<string | undefined> {
  const runtime = NodePath.join(baseDir, "runtime");
  const entries = await NodeFSP.readdir(runtime);
  const authority = nativeStoreAuthorityPaths(NodePath.join(baseDir, "native-store-authority"));
  if (
    [
      "jones-active-install.json",
      "jones-host-adoption.json",
      "jones-launcher-capability.json",
      "jones-stage-storage",
      "jones-system-adoption.json",
      "jones-update-history",
      "jones-update-operations",
      "jones-update-settlements",
      "jones-updates",
      "launcher",
      "native-store-authority",
      "staged-updates",
    ].some((name) => entries.includes(name)) ||
    (await recoveryStat(authority.statePath)) !== undefined ||
    (await recoveryDirectoryEntries(NodePath.join(runtime, "db-backup"))).length > 0
  ) {
    throw new Error(missingServiceStateEvidence);
  }

  const versions = (await recoveryDirectoryEntries(NodePath.join(runtime, "versions")))
    .filter((entry) => entry.isDirectory() && isExactServiceVersion(entry.name))
    .map((entry) => entry.name);
  for (const version of versions) {
    const { versionDir } = runtimePaths(baseDir, version);
    if (
      version.includes("-preview.") ||
      (await recoveryStat(NodePath.join(versionDir, QUALIFIED_RUNTIME_RECEIPT))) !== undefined ||
      (await recoveryStat(NodePath.join(versionDir, ".jones-provenance.json"))) !== undefined
    ) {
      throw new Error(missingServiceStateEvidence);
    }
  }

  const unit =
    serviceUnit &&
    (await NodeFSP.readFile(serviceUnit.path)
      .then(decodeServiceUnit)
      .catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return undefined;
        throw cause;
      }));
  const unitHome = unit === undefined ? undefined : serviceUnitBaseDirOf(unit);
  const program = unit === undefined ? undefined : serviceUnitProgramOf(unit);
  const launcherCopy = unit !== undefined && SERVICE_UNIT_LAUNCHER_COPY.test(unit);
  const unitVersion =
    unit === undefined
      ? undefined
      : launcherCopy
        ? (
            await NodeFSP.readFile(
              NodePath.join(serviceLauncherDir(baseDir), ".install-complete"),
              "utf8",
            ).catch(() => "")
          ).trim()
        : SERVICE_UNIT_PROGRAMS.map((program) => program.exec(unit)?.[2]).find(
            (version) => version !== undefined,
          );
  if (
    unitHome !== undefined &&
    NodePath.isAbsolute(unitHome) &&
    unitVersion !== undefined &&
    versions.includes(unitVersion) &&
    program !== undefined &&
    NodePath.isAbsolute(program) &&
    NodePath.relative(unitEntryPath(unitHome, unitVersion, launcherCopy), program) === ""
  ) {
    const realUnitHome = await NodeFSP.realpath(unitHome).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return undefined;
      throw cause;
    });
    if (realUnitHome === baseDir && (await recoveryRuntimeExists(baseDir, unitVersion))) {
      return unitVersion;
    }
  }
  let newest: string | undefined;
  for (const version of versions) {
    if (
      (newest === undefined || compareExactServiceVersions(version, newest) > 0) &&
      (await recoveryRuntimeExists(baseDir, version))
    ) {
      newest = version;
    }
  }
  return newest;
}

// Jones: a launch agent runs upstream's fixed launcher copy of the version it names.
function unitEntryPath(unitHome: string, version: string, launcherCopy: boolean): string {
  const { entryPath } = runtimePaths(unitHome, version);
  return launcherCopy
    ? NodePath.join(serviceLauncherDir(unitHome), NodePath.basename(entryPath))
    : entryPath;
}

async function requireOwnedRuntimeDirectory(statePath: string): Promise<void> {
  const runtime = await recoveryStat(NodePath.dirname(statePath));
  if (runtime === undefined) throw new Error(missingServiceStateRuntime);
  if (!runtime.isDirectory() || !isRecoveryOwned(runtime)) {
    throw new Error(missingServiceStateEvidence);
  }
}

async function recoverServiceState(
  baseDir: string,
  statePath: string,
  serviceUnit: ServiceUnit | undefined,
): Promise<string> {
  await requireOwnedRuntimeDirectory(statePath);
  if ((await NodeFSP.realpath(baseDir)) !== baseDir) {
    throw new Error(missingServiceStateEvidence);
  }
  // The caller holds the launcher lease. Exclude qualified cache publication before selection.
  return withQualifiedRuntimeLock(baseDir, "qualified-runtime-lock", async () => {
    const release = await acquireServiceSelectionLock(statePath);
    try {
      const written = await readStateContents(statePath);
      if (written !== undefined) return written;
      if ((await recoveryStat(statePath)) !== undefined)
        throw new Error(missingServiceStateEvidence);
      const activeVersion = await installedRuntimeVersion(baseDir, serviceUnit);
      if (activeVersion === undefined) throw new Error(missingServiceStateRuntime);
      await writeServiceState(statePath, { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion });
      return NodeFSP.readFile(statePath, "utf8");
    } finally {
      release();
    }
  });
}

async function runtimeExists(baseDir: string, version: string): Promise<boolean> {
  const paths = runtimePaths(baseDir, version);
  try {
    const [entry, sentinel] = await Promise.all([
      NodeFSP.stat(paths.entryPath),
      NodeFSP.readFile(paths.sentinelPath, "utf8"),
    ]);
    return entry.isFile() && sentinel.trim() === version;
  } catch {
    return false;
  }
}

async function validateLauncherState(baseDir: string, contents: string): Promise<ServiceState> {
  const state = parseServiceState(contents);
  if (state !== undefined) return state;
  const legacy = adoptLegacyServiceState(contents);
  if (legacy === undefined) throw new Error("Service state is invalid or unsupported.");
  if (!(await runtimeExists(baseDir, legacy.activeVersion))) {
    throw new Error(`Selected t3@${legacy.activeVersion} runtime is missing or incomplete.`);
  }
  return legacy;
}

function terminalUpdate<S extends TerminalStatus>(input: {
  readonly pending: PendingServiceUpdate;
  readonly status: S;
  readonly reason?: string;
}): Exclude<ServiceUpdateRecord, PendingServiceUpdate> & { readonly status: S } {
  return {
    id: input.pending.id,
    fromVersion: input.pending.fromVersion,
    targetVersion: input.pending.targetVersion,
    status: input.status,
    ...(input.pending.stateRecovery === undefined
      ? {}
      : { stateRecovery: input.pending.stateRecovery }),
    ...(input.pending.qualified === undefined ? {} : { qualified: input.pending.qualified }),
    ...(input.pending.migrationPlan === undefined
      ? {}
      : { migrationPlan: input.pending.migrationPlan }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };
}

function sendMessage(
  child: NodeChildProcess.ChildProcess,
  message: ServiceLauncherParentMessage,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!child.connected || child.send === undefined) {
      reject(new Error("service child IPC is disconnected."));
      return;
    }
    child.send(message, (error) => (error === null ? resolve() : reject(error)));
  });
}

function waitForExit(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

async function terminateChild(
  child: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals,
  overIpc: boolean,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (overIpc) {
    await sendMessage(child, { type: "stop" }).catch(() => child.kill(signal));
  } else {
    child.kill(signal);
  }
  const force = setTimeout(() => child.kill("SIGKILL"), SERVER_CHILD_SHUTDOWN_GRACE_MS);
  try {
    await waitForExit(child);
  } finally {
    clearTimeout(force);
  }
}

/** Task Scheduler names are machine-wide, so each Windows account runs its own task. */
export const serviceTaskName = (domain: string, userName: string) => `t3code-${domain}-${userName}`;

export const serviceLauncherLockPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_LAUNCHER_LOCK_FILE);

/**
 * The launch agent's program lives here, not in a versioned directory, so its path never changes.
 * Jones: upstream names it runtime/launcher, which the Jones launcher pointer already owns.
 */
export const serviceLauncherDir = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", "service-launcher");

/**
 * Copies `entryPath` into `launcherDir` as the program for `version`. Each file is renamed over its
 * predecessor, so the program never goes missing and a running launcher keeps its old inode.
 */
export async function publishServiceLauncher(
  launcherDir: string,
  entryPath: string,
  version: string,
): Promise<void> {
  await NodeFSP.mkdir(launcherDir, { recursive: true });
  // Jones: a Mac app runtime's entry is a script that needs its app beside the copy.
  await linkLauncherApp(launcherDir, NodePath.dirname(entryPath));
  const staging = await NodeFSP.mkdtemp(NodePath.join(launcherDir, ".staging-"));
  try {
    const entry = NodePath.join(staging, NodePath.basename(entryPath));
    const sentinel = NodePath.join(staging, ".install-complete");
    // cp -c clones on APFS and copies where it cannot; fs.copyFile never clones on macOS.
    if (!(await runCp(["-c", "-p", entryPath, entry]))) {
      await NodeFSP.rm(entry, { force: true });
      await NodeFSP.copyFile(entryPath, entry);
      await NodeFSP.chmod(entry, (await NodeFSP.stat(entryPath)).mode);
    }
    await NodeFSP.writeFile(sentinel, `${version}\n`);
    await NodeFSP.rename(entry, NodePath.join(launcherDir, NodePath.basename(entryPath)));
    await NodeFSP.rename(sentinel, NodePath.join(launcherDir, ".install-complete"));
  } finally {
    await NodeFSP.rm(staging, { recursive: true, force: true });
  }
}

/** Moves the launcher copy to `version` unless it is already there or newer, as for repointing. */
async function refreshServiceLauncher(baseDir: string, version: string): Promise<void> {
  const launcherDir = serviceLauncherDir(baseDir);
  const current = (
    await NodeFSP.readFile(NodePath.join(launcherDir, ".install-complete"), "utf8").catch(() => "")
  ).trim();
  const { entryPath, versionDir } = runtimePaths(baseDir, version);
  // Jones: the copy of a Mac app runtime opens that runtime's app, so it follows the active version.
  if (
    !runtimeOpensMacApp(versionDir) &&
    isExactServiceVersion(current) &&
    compareExactServiceVersions(current, version) >= 0
  )
    return;
  await publishServiceLauncher(launcherDir, entryPath, version);
}

// An exclusive SQLite transaction, like the server's owner lock: the OS drops it when the holder dies.
async function tryAcquireSqliteLock(
  lockPath: string,
  busyTimeoutMs = 0,
): Promise<{ readonly close: () => void } | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(lockPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; BEGIN EXCLUSIVE;`);
    return db;
  } catch (cause) {
    db.close();
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 5) return undefined;
    throw cause;
  }
}

export async function serviceLauncherIsRunning(lockPath: string): Promise<boolean> {
  if (!NodeFS.existsSync(lockPath)) return false;
  const lock = await tryAcquireSqliteLock(lockPath);
  lock?.close();
  return lock === undefined;
}

const servingLockPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_SERVING_LOCK_FILE);

/** Whether a launcher has, or is about to start, a server for this home. An idle one does not. */
export const serviceLauncherIsServing = (baseDir: string): Promise<boolean> =>
  serviceLauncherIsRunning(servingLockPath(baseDir)).catch(() => false);

/** Resolves once no launcher holds the lock; the caller bounds the wait through `signal`. */
export async function waitForServiceLauncherExit(
  lockPath: string,
  signal: AbortSignal,
): Promise<void> {
  while (await serviceLauncherIsRunning(lockPath)) {
    signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Mirror acquireServerOwnership: the lock, then a live pre-lock server-runtime.json owner;
// leave other failures for server startup to report.
export async function stateDirOwned(baseDir: string): Promise<boolean> {
  const stateDir = NodePath.join(baseDir, "userdata");
  const lock = await tryAcquireSqliteLock(NodePath.join(stateDir, "server-owner.sqlite")).catch(
    () => null,
  );
  if (lock === null) return false;
  if (lock === undefined) return true;
  lock.close();
  let record: unknown;
  try {
    record = JSON.parse(
      await NodeFSP.readFile(NodePath.join(stateDir, "server-runtime.json"), "utf8"),
    );
  } catch {
    return false;
  }
  if (typeof record !== "object" || record === null || "ownerId" in record) return false;
  const pid = "pid" in record ? record.pid : undefined;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EPERM")) return false;
  }
  const recordedAt = Date.parse(
    "startedAt" in record && typeof record.startedAt === "string" ? record.startedAt : "",
  );
  if (!Number.isFinite(recordedAt)) return true;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  const { command, args, env } = legacyOwnerStartTimeCommand(pid, platform, process.env);
  const output = await new Promise<string | undefined>((resolve) =>
    NodeChildProcess.execFile(
      command,
      args,
      { env: { ...process.env, ...env }, timeout: 2_000, maxBuffer: 16_384 },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    ),
  );
  return legacyOwnerStartedBeforeRecord(output, recordedAt, platform);
}

const stopMarkerPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_STOP_MARKER_FILE);
const restartPendingPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_RESTART_PENDING_FILE);

// Native seams let restart tests interrupt each durable prefix without touching a real service.
interface LauncherRecoveryIO {
  readonly verify: typeof verifyStagedQualifiedRuntime;
  readonly ownership: typeof withStoppedServerOwnership;
  readonly failedOutcome: typeof writeFailedUpdateOperation;
  readonly cleanup: typeof cleanupTerminalDatabaseBackup;
  readonly discardStaging: typeof discardQualifiedSnapshotStaging;
  readonly settle: typeof publishUpdateOperationSettlement;
  readonly cause: typeof writeUpdateOperationCause;
  readonly writeState: typeof writeServiceState;
  readonly selectionLock: typeof acquireServiceSelectionLock;
}

export class Launcher {
  readonly #baseDir: string;
  readonly #launcherVersion: string;
  readonly #handoffProcessesQuiet: typeof launcherHandoffProcessesQuiet;
  readonly #healthyChildren = new WeakSet<ManagedChild>();
  readonly #statePath: string;
  readonly #startupGateProtocol: 1 | undefined;
  readonly #preparedTimeoutMs: number;
  readonly #backupAdapter: QualifiedBackupAdapter | undefined;
  readonly #updateOperationIO: {
    readonly archive: typeof archiveUpdateOperation;
    readonly reserve: typeof reserveUpdateOperation;
  };
  readonly #now: () => number;
  // Initialized under the launcher lease before ownership releases the recovery queue.
  #state!: ServiceState;
  #child: ManagedChild | null = null;
  #timer: NodeJS.Timeout | undefined;
  #handoffHealthTimer: NodeJS.Timeout | undefined;
  readonly #handoffReadyDeadline = new WeakMap<ManagedChild, number>();
  readonly #digestTimings = new Map<string, QualifiedDigestTiming[]>();
  #transitions: Promise<void> = Promise.resolve();
  #stopRequested = false;
  readonly #stopSignal = new AbortController();
  #stopping = false;
  #done = false;
  #exitCode = 0;

  get exitCode(): number {
    return this.#exitCode;
  }
  // Bound to one update: a commit attempt never blocks a later update's rollback.
  #qualifiedCommitAttempt: QualifiedCommitAttempt | undefined;
  readonly #completion = Promise.withResolvers<void>();
  readonly #backupSpaceProbe: Partial<BackupSpaceProbe> | undefined;
  readonly #readStartFreeBytes: ((directory: string) => Promise<number>) | undefined;
  readonly #serviceUnit: ServiceUnit | undefined;
  #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #stateDirOwnerPollMs: number;
  #stateDirFreeProbes = 0;
  readonly #output: number | undefined;
  #bootLog: BootServiceLog | undefined;
  readonly #writeLog: ((line: string) => void) | undefined;
  readonly #onChildSpawn: ((child: NodeChildProcess.ChildProcess) => void) | undefined;
  readonly #removeBackupStaging: ((stagingDir: string) => Promise<void>) | undefined;
  readonly #lockPath: string | undefined;
  #servingLock: { readonly close: () => void } | undefined;
  readonly #stopChildOverIpc: boolean;
  readonly #recoveryIO: LauncherRecoveryIO;
  // A disconnected child's retries cannot reach this launcher. Keep its bounded reply cache local.
  readonly #reconciliationReplies = new WeakMap<
    ManagedChild,
    Map<string, ServiceUpdateReconciliationResult>
  >();

  constructor(
    baseDir: string,
    state: ServiceState | undefined,
    options: {
      readonly backupSpaceProbe?: Partial<BackupSpaceProbe>;
      readonly readStartFreeBytes?: (directory: string) => Promise<number>;
      readonly serviceUnit?: ServiceUnit;
      readonly launcherVersion?: string;
      readonly handoffProcessesQuiet?: typeof launcherHandoffProcessesQuiet;
      readonly startupGateProtocol?: 1;
      readonly preparedTimeoutMs?: number;
      readonly backupAdapter?: QualifiedBackupAdapter;
      readonly recoveryIO?: Partial<LauncherRecoveryIO>;
      readonly updateOperationIO?: {
        readonly archive: typeof archiveUpdateOperation;
        readonly reserve: typeof reserveUpdateOperation;
      };
      /** Monotonic milliseconds for the qualified exchange fence; injectable in tests. */
      readonly now?: () => number;
      readonly environment?: Readonly<NodeJS.ProcessEnv>;
      readonly stateDirOwnerPollMs?: number;
      /** Launcher and server output, for managers that cannot redirect it. */
      readonly output?: number;
      readonly writeLog?: (line: string) => void;
      readonly onChildSpawn?: (child: NodeChildProcess.ChildProcess) => void;
      readonly removeBackupStaging?: (stagingDir: string) => Promise<void>;
      /** Makes this the only launcher for its home; a replacement waits for the one stopping. */
      readonly lockPath?: string;
      /** Windows `kill()` is TerminateProcess, which skips the server's shutdown finalizers. */
      readonly stopChildOverIpc?: boolean;
    } = {},
  ) {
    this.#baseDir = baseDir;
    this.#stateDirOwnerPollMs = options.stateDirOwnerPollMs ?? STATE_DIR_OWNER_POLL_MS;
    this.#launcherVersion = options.launcherVersion ?? packageJson.version;
    this.#handoffProcessesQuiet = options.handoffProcessesQuiet ?? launcherHandoffProcessesQuiet;
    this.#backupSpaceProbe = options.backupSpaceProbe;
    this.#readStartFreeBytes = options.readStartFreeBytes;
    this.#serviceUnit = options.serviceUnit;
    this.#environment = { ...(options.environment ?? process.env) };
    this.#output = options.output;
    this.#writeLog = options.writeLog;
    this.#onChildSpawn = options.onChildSpawn;
    this.#removeBackupStaging = options.removeBackupStaging;
    this.#lockPath = options.lockPath;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
    this.#stopChildOverIpc = options.stopChildOverIpc ?? process.platform === "win32";
    this.#statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
    if (state !== undefined) this.#state = state;
    this.#startupGateProtocol = options.startupGateProtocol;
    this.#preparedTimeoutMs = options.preparedTimeoutMs ?? PREPARED_TIMEOUT_MS;
    this.#backupAdapter = options.backupAdapter;
    this.#recoveryIO = {
      verify: verifyStagedQualifiedRuntime,
      ownership: withStoppedServerOwnership,
      failedOutcome: writeFailedUpdateOperation,
      cleanup: cleanupTerminalDatabaseBackup,
      discardStaging: discardQualifiedSnapshotStaging,
      settle: publishUpdateOperationSettlement,
      cause: writeUpdateOperationCause,
      writeState: writeServiceState,
      selectionLock: acquireServiceSelectionLock,
      ...options.recoveryIO,
    };
    this.#updateOperationIO = options.updateOperationIO ?? {
      archive: archiveUpdateOperation,
      reserve: reserveUpdateOperation,
    };
    this.#now = options.now ?? (() => performance.now());
  }

  #exchangeExpired(receivedAt: number): boolean {
    return this.#now() - receivedAt > QUALIFIED_EXCHANGE_FENCE_MS;
  }

  async run(boot?: {
    readonly loadEnvironment: () => Promise<Readonly<NodeJS.ProcessEnv>>;
    readonly loadState: () => Promise<ServiceState>;
    readonly openLog?: () => Promise<BootServiceLog | undefined>;
  }): Promise<void> {
    const ownership = Promise.withResolvers<void>();
    // Recovery queues before shutdown, but cannot inspect state until both launcher leases are held.
    this.#enqueue(async () => {
      await ownership.promise;
      if (this.#stopRequested) return;
      await this.#recover();
      await this.#reviewRuntimeBuilds();
    });
    const onSigterm = () => void this.stop("SIGTERM");
    const onSigint = () => void this.stop("SIGINT");
    process.once("SIGTERM", onSigterm);
    process.once("SIGINT", onSigint);
    let lock: { readonly close: () => void } | undefined;
    try {
      // Acquisition order: optional platform launcher lease, qualified launcher lease,
      // native stopped-writer ownership when needed, selection lease, then unit lease separately.
      lock = this.#lockPath === undefined ? undefined : await this.#acquireLock(this.#lockPath);
      if (this.#stopRequested) {
        ownership.resolve();
        await this.#completion.promise;
        return;
      }
      await withQualifiedRuntimeLock(this.#baseDir, "service-launcher-lock", async () => {
        this.#bootLog = await boot?.openLog?.();
        let failureLine: string | undefined;
        try {
          if (boot !== undefined) this.#environment = await boot.loadEnvironment();
          this.#state = await (boot?.loadState() ?? readServiceState(this.#statePath));
          ownership.resolve();
          await this.#completion.promise;
        } catch (cause) {
          ownership.reject(cause);
          if (this.#bootLog === undefined) throw cause;
          await this.#completion.promise.catch(() => undefined);
          failureLine = `[service-launcher] ${launcherFailureMessage(cause)}\n`;
          this.#exitCode = 1;
        } finally {
          await this.#transitions;
          await this.#bootLog?.close(failureLine);
        }
      });
    } catch (cause) {
      ownership.reject(cause);
      await this.#transitions;
      await this.#completion.promise.catch(() => undefined);
      throw cause;
    } finally {
      this.#releaseServing();
      lock?.close();
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
    }
  }

  async #acquireLock(lockPath: string): Promise<{ readonly close: () => void } | undefined> {
    for (let attempt = 1; !this.#stopRequested; attempt++) {
      const lock = await tryAcquireSqliteLock(lockPath);
      if (lock !== undefined) return lock;
      if (attempt >= LOCK_ATTEMPTS) {
        throw new Error("Another T3 Code service launcher still runs for this T3 home.");
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
    return undefined;
  }

  // Advisory: without it an SSH launch may start its own server, as it does beside no service.
  async #claimServing(): Promise<void> {
    // An SSH launch probes this lock for a moment; wait out that probe.
    this.#servingLock ??= await tryAcquireSqliteLock(servingLockPath(this.#baseDir), 250).catch(
      () => undefined,
    );
  }

  #releaseServing(): void {
    this.#servingLock?.close();
    this.#servingLock = undefined;
  }

  #terminate(child: NodeChildProcess.ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
    return terminateChild(child, signal, this.#stopChildOverIpc);
  }

  #discardDatabaseBackup(updateId: string): Promise<void> {
    return discardDatabaseBackup(this.#baseDir, updateId, this.#removeBackupStaging);
  }

  // Diagnostics are best-effort: a full log filesystem must not stop the launcher waiting for space.
  readonly #log = (line: string): void => {
    try {
      if (this.#bootLog !== undefined) this.#bootLog.write(line);
      else if (this.#writeLog !== undefined) this.#writeLog(line);
      else if (this.#output === undefined) process.stderr.write(line);
      else NodeFS.writeSync(this.#output, line);
    } catch {}
  };

  async #reviewRuntimeBuilds(): Promise<void> {
    await runRuntimeRetention({
      baseDir: this.#baseDir,
      launcherVersion: this.#launcherVersion,
      log: this.#log,
      shouldStop: () => this.#stopRequested,
    });
  }

  #digestOptions(
    operationId: string | undefined,
    mode: "full" | "receipt",
    role: QualifiedDigestTiming["role"],
  ): QualifiedDigestOptions {
    return {
      mode,
      retainVerification: true,
      eventLoop: "worker",
      role,
      onDigestTiming: (timing) => this.#recordDigestTiming(operationId, timing),
    };
  }

  #recordDigestTiming(operationId: string | undefined, timing: QualifiedDigestTiming): void {
    this.#log(`${JSON.stringify(timing)}\n`);
    if (operationId === undefined) return;
    const records = this.#digestTimings.get(operationId) ?? [];
    if (
      records.length < 128 &&
      !records.some((prior) => JSON.stringify(prior) === JSON.stringify(timing))
    )
      records.push(timing);
    this.#digestTimings.set(operationId, records);
    if (this.#digestTimings.size > 64) {
      const oldest = this.#digestTimings.keys().next().value;
      if (oldest !== undefined) this.#digestTimings.delete(oldest);
    }
  }

  async #retainDigestTimings(update: ServiceUpdateRecord | undefined): Promise<void> {
    if (update === undefined || update.status === "pending" || update.qualified === undefined)
      return;
    try {
      await retainQualifiedAttemptTimings(
        this.#baseDir,
        update.id,
        this.#digestTimings.get(update.id) ?? [],
      );
      this.#digestTimings.delete(update.id);
    } catch {
      // Diagnostics cannot change the committed pointer or replace the original update failure.
      this.#log("[service-launcher] Update timing evidence could not be retained.\n");
    }
  }

  #enqueue(transition: () => Promise<void>): void {
    this.#transitions = this.#transitions
      .then(transition, transition)
      .catch((cause: unknown) =>
        this.#fatal(cause instanceof Error ? cause : new Error(String(cause))),
      );
  }

  async #fatal(error: Error): Promise<void> {
    if (this.#done) return;
    this.#done = true;
    this.#stopping = true;
    this.#clearTimer();
    const managed = this.#child;
    const child = managed?.process;
    this.#child = null;
    try {
      if (child !== undefined) {
        await this.#terminate(child);
        await this.#attestTrialEnded(managed);
        await this.#retractCapability(child);
      }
    } catch (cause) {
      this.#completion.reject(
        new Error("Launcher shutdown evidence could not be reconciled.", { cause }),
      );
      return;
    }
    this.#completion.reject(error);
  }

  /**
   * The launcher is the last party to see the trial child stop. Record the state it left so a
   * restart can tell it from state another writer changed. Best effort: failure only makes the
   * restart treat the state as unproven.
   */
  async #attestTrialEnded(managed: ManagedChild | null): Promise<void> {
    const update = this.#state.update;
    if (
      managed?.role !== "trial" ||
      update?.status !== "pending" ||
      update.phase !== "trial-ready" ||
      update.qualified === undefined
    )
      return;
    try {
      await attestQualifiedTrialEnded(this.#baseDir, update.id, update.dbPath);
    } catch {
      this.#log(
        "[service-launcher] Could not record the state the update trial left; restart recovery will keep whatever it replaces.\n",
      );
    }
  }

  async #retractCapability(child: NodeChildProcess.ChildProcess): Promise<void> {
    if (this.#startupGateProtocol === 1 && child.pid !== undefined)
      await retractLauncherCapabilityReceipt(this.#baseDir, process.pid, child.pid);
  }

  async stop(signal: NodeJS.Signals): Promise<void> {
    const alreadyRequested = this.#stopRequested;
    this.#stopRequested = true;
    // Write the stop marker synchronously on signal receipt before the child's shutdown finalizer.
    // A queued update may already be terminating that child. systemd KillMode=mixed signals the launcher
    // first; launchd signals only its main process, so both platforms establish the marker before child signals.
    try {
      NodeFS.writeFileSync(stopMarkerPath(this.#baseDir), "", { mode: 0o600 });
    } catch {
      // Err toward keeping the tunnel; the next link or unlink reconciles it.
    }
    if (alreadyRequested || this.#stopping) {
      await this.#completion.promise.catch(() => undefined);
      return;
    }
    this.#stopRequested = true;
    this.#stopSignal.abort();
    this.#clearTimer();
    this.#enqueue(async () => {
      // Let an ordinary update transition already in progress start its replacement
      // before this queued stop tears it down. That replacement owns the
      // pre-activation tunnel cleanup path and observes the marker above.
      this.#stopping = true;
      // An exit-78 transition queued before this one may have started the owner poll.
      this.#clearTimer();
      const managed = this.#child;
      const child = managed?.process;
      this.#child = null;
      if (child !== undefined) {
        await this.#terminate(child, signal);
        await this.#attestTrialEnded(managed);
        await this.#retractCapability(child);
      }
      this.#done = true;
      this.#completion.resolve();
    });
    await this.#completion.promise.catch(() => undefined);
  }

  #clearTimer(): void {
    clearTimeout(this.#timer);
    clearInterval(this.#timer);
    this.#timer = undefined;
    clearTimeout(this.#handoffHealthTimer);
    this.#handoffHealthTimer = undefined;
  }

  async #serviceStartDiskSpaceBlocker(): Promise<string | undefined> {
    const databasePath =
      this.#state.update?.status === "pending"
        ? this.#state.update.dbPath
        : NodePath.join(this.#baseDir, "userdata", "statev2.sqlite");
    const resolvedDatabasePath = await restoreTarget(databasePath).catch(() => databasePath);
    const readFreeBytes = this.#readStartFreeBytes ?? filesystemBackupSpaceProbe.readFreeBytes;
    const freeBytes = async (directory: string): Promise<number> => {
      try {
        return await readFreeBytes(directory);
      } catch (cause) {
        const parent = NodePath.dirname(directory);
        if ((cause as NodeJS.ErrnoException).code === "ENOENT" && parent !== directory) {
          return freeBytes(parent);
        }
        return Number.POSITIVE_INFINITY;
      }
    };
    const available = await Promise.all([
      freeBytes(this.#baseDir),
      freeBytes(NodePath.dirname(resolvedDatabasePath)),
    ]);
    const free = Math.min(...available);
    return free < MIN_SERVICE_START_FREE_BYTES
      ? `T3 Code needs at least ${MIN_SERVICE_START_FREE_BYTES} bytes free before starting the server; ${free} bytes available.`
      : undefined;
  }

  async #deferForDiskSpace(retry: () => Promise<void>): Promise<boolean> {
    const reason = await this.#serviceStartDiskSpaceBlocker();
    if (reason === undefined) return false;
    this.#waitForDiskSpace(reason, retry);
    return true;
  }

  #waitForDiskSpace(reason: string, retry: () => Promise<void>): void {
    // A stop during the probe or the restore must not arm a retry that outlives it.
    if (this.#stopRequested) return;
    this.#clearTimer();
    this.#releaseServing();
    this.#log(`[service-launcher] ${reason} Waiting for free space before retrying.\n`);
    this.#timer = setInterval(
      () =>
        this.#enqueue(async () => {
          if (this.#child !== null || this.#stopping) return;
          if ((await this.#serviceStartDiskSpaceBlocker()) !== undefined) return;
          this.#clearTimer();
          await this.#claimServing();
          await retry();
        }),
      DISK_SPACE_RETRY_MS,
    );
  }

  async #withCurrentSelection<A>(
    operation: () => Promise<A>,
    next?: ServiceState,
    requestedAt?: number,
  ): Promise<A> {
    const release = await this.#recoveryIO.selectionLock(this.#statePath);
    try {
      const selected = await readServiceState(this.#statePath);
      const restartPending = restartPendingPath(this.#baseDir);
      // A local install that deferred its restart selects its version and leaves the marker;
      // an update to exactly that version takes over the restart with the usual trial.
      const takesOverDeferredInstall =
        next?.update?.status === "pending" &&
        selected.update === undefined &&
        selected.activeVersion === next.update.targetVersion &&
        (await NodeFSP.readFile(restartPending, "utf8").catch(() => undefined))?.trim() ===
          next.update.targetVersion;
      // Local installs replace the selection and clear its update record. An old
      // launcher must not restore its own selection when asked to update again.
      if (
        !takesOverDeferredInstall &&
        (selected.activeVersion !== this.#state.activeVersion ||
          selected.update?.id !== this.#state.update?.id ||
          selected.update?.status !== this.#state.update?.status ||
          !NodeUtil.isDeepStrictEqual(selected.update, this.#state.update))
      ) {
        throw new Error("Service selection changed. Restart the service before updating.");
      }
      // Cleanup of a retained database or waiting for the selection lock can outlast the request.
      if (requestedAt !== undefined && this.#now() - requestedAt >= UPDATE_SELECTION_BUDGET_MS) {
        throw new Error(
          "Preparing the update took too long. The server was not stopped. Retry the update.",
        );
      }
      const result = await operation();
      if (takesOverDeferredInstall) {
        await NodeFSP.rm(restartPending, { force: true }).catch(() => undefined);
      }
      return result;
    } finally {
      release();
    }
  }

  async #selectState(
    next: ServiceState,
    writeState: typeof writeServiceState = writeServiceState,
    beforeWrite?: () => void,
    requestedAt?: number,
  ): Promise<void> {
    await this.#withCurrentSelection(
      async () => {
        beforeWrite?.();
        await writeState(this.#statePath, next);
        this.#state = next;
      },
      next,
      requestedAt,
    );
  }

  async #recover(): Promise<void> {
    await this.#claimServing();
    // Clear old stop markers to preserve future tunnels; clear restart-pending only for the awaited version to avoid CLI races.
    await NodeFSP.rm(stopMarkerPath(this.#baseDir), { force: true }).catch(() => undefined);
    // The launcher that reserved an operation it never recorded as pending is gone.
    await settleAbandonedUpdateOperations(this.#baseDir, this.#state.update).catch(
      (cause: unknown) =>
        this.#log(
          `[service-launcher] Abandoned update operations remain unresolved: ${cause instanceof Error ? cause.message : String(cause)}\n`,
        ),
    );
    const restartPending = restartPendingPath(this.#baseDir);
    try {
      const release = await acquireServiceSelectionLock(this.#statePath);
      try {
        const selected = await readServiceState(this.#statePath);
        const awaitedVersion = await NodeFSP.readFile(restartPending, "utf8").catch(
          () => undefined,
        );
        const awaited = awaitedVersion?.trim();
        if (
          selected.activeVersion === this.#state.activeVersion &&
          selected.update?.id === this.#state.update?.id &&
          selected.update?.status === this.#state.update?.status &&
          awaited !== undefined &&
          isExactServiceVersion(awaited) &&
          compareExactServiceVersions(awaited, this.#state.activeVersion) <= 0
        ) {
          await NodeFSP.rm(restartPending, { force: true });
        }
      } finally {
        release();
      }
    } catch (error) {
      this.#log(
        `[service-launcher] Could not clear ${restartPending}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    const update = this.#state.update;
    if (isInterveningWriterHold(update)) {
      // Keep the current launcher in the service unit so later restarts recheck the live state.
      await this.#startChild(this.#state.activeVersion, "active", update);
      return;
    }
    if (update?.status !== "pending") {
      if (update?.status === "committed" && update.qualified === undefined) {
        await this.#discardDatabaseBackup(update.id).catch(() => undefined);
      } else if (update !== undefined && update.qualified === undefined) {
        // Recovery can land between recording the rollback and renaming the snapshot.
        await this.#retainDatabaseBackup(update.id, update.reason ?? update.status);
      }
      try {
        await this.#startChild(this.#state.activeVersion, "active", update);
      } finally {
        if (update !== undefined) await this.#repointServiceUnit(this.#state.activeVersion);
      }
      return;
    }
    if (update.qualified !== undefined) {
      // Pending restart recovery holds state ownership before changing the old pair.
      if (update.phase === "accepted") {
        await this.#recoveryIO.ownership(this.#baseDir, () =>
          this.#finishWithoutTrial(update, "launcher-restarted", false),
        );
        await this.#startChild(this.#state.activeVersion, "active", this.#state.update);
      } else
        await this.#returnToPrevious(update, "rolled-back", "launcher-restarted", undefined, true);
      return;
    }
    if (update.phase === "accepted") {
      if (!(await runtimeExists(this.#baseDir, update.targetVersion))) {
        await this.#finishWithoutTrial(update, "target-runtime-missing");
        return;
      }
      await this.#startTrial(update);
      return;
    }
    if (await databaseRestorePending(this.#baseDir, update)) {
      await this.#returnToPrevious(update, "failed", "rollback-interrupted");
      return;
    }
    if (!(await databaseBackupAvailable(this.#baseDir, update.id))) {
      fenceNativeStoreAuthorityForBaseDir(this.#baseDir);
      throw new Error("Cannot recover a trial-ready update without its database backup.");
    }
    if (!(await runtimeExists(this.#baseDir, update.targetVersion))) {
      await this.#returnToPrevious(update, "failed", "target-runtime-missing");
      return;
    }
    await this.#startTrial(update);
  }

  async #startTrial(pending: PendingServiceUpdate): Promise<void> {
    if (await this.#deferForDiskSpace(() => this.#startTrial(pending))) return;
    if (this.#stopRequested) return;
    if (pending.qualified?.privateStage === true && pending.phase === "accepted") {
      // Every accepted handoff promotes here, including an active child's early exit.
      // A refusal exits the launcher; restart recovery settles the accepted Install.
      try {
        await promotePrivateStagedRuntime(
          pending.qualified,
          this.#digestOptions(pending.id, "receipt", "launcher-activation"),
        );
      } catch (cause) {
        await this.#recordPretrialCause(pending, "reverify", cause);
        throw cause;
      }
    }
    if (pending.qualified !== undefined) {
      try {
        const staged = await this.#recoveryIO.verify(
          this.#baseDir,
          pending.fromVersion,
          pending.qualified.stagedHandle,
          undefined,
          this.#digestOptions(pending.id, "receipt", "launcher-admission"),
        );
        if (JSON.stringify(staged) !== JSON.stringify(pending.qualified))
          throw new Error("The qualified trial binding changed after handoff.");
      } catch (cause) {
        if (pending.phase === "accepted")
          await this.#recordPretrialCause(pending, "reverify", cause);
        throw cause;
      }
    }
    if (pending.phase === "accepted") {
      let step: UpdateOperationCause["step"] = "ownership";
      try {
        const backup = () => {
          step = "backup";
          return backupDatabaseOnce(
            this.#baseDir,
            pending,
            this.#backupAdapter,
            this.#stopSignal.signal,
          );
        };
        if (pending.qualified !== undefined)
          await this.#recoveryIO.ownership(this.#baseDir, backup);
        else await backup();
      } catch (cause) {
        // An explicit stop leaves the durable accepted prefix for restart recovery.
        if (this.#stopRequested) return;
        if (pending.qualified !== undefined) {
          await this.#recordPretrialCause(pending, step, cause);
          throw cause;
        }
        this.#log(
          `[service-launcher] Backing up the database before the update failed: ${cause instanceof Error ? cause.message : String(cause)}\n`,
        );
        await this.#finishWithoutTrial(pending, "db-backup-failed");
        return;
      }
    } else if (!(await databaseBackupAvailable(this.#baseDir, pending.id))) {
      fenceNativeStoreAuthorityForBaseDir(this.#baseDir);
      throw new Error("Cannot start a trial-ready update without its database backup.");
    }
    if (this.#stopRequested) return;
    let trialReady = pending;
    if (pending.phase === "accepted") {
      trialReady = { ...pending, phase: "trial-ready" };
      const next: ServiceState = { ...this.#state, update: trialReady };
      await this.#selectState(next);
      await this.#retainDigestTimings(next.update);
    }
    try {
      await this.#startChild(trialReady.targetVersion, "trial", trialReady);
    } catch (cause) {
      if (pending.qualified !== undefined) throw cause;
      await this.#returnToPrevious(trialReady, "failed", "candidate-start-failed");
    }
  }

  async #finishWithoutTrial(
    pending: PendingServiceUpdate,
    reason: string,
    startChild = true,
  ): Promise<void> {
    const outcome = terminalUpdate({ pending, status: "failed", reason });
    const next: ServiceState = {
      ...this.#state,
      activeVersion: pending.fromVersion,
      update: outcome,
    };
    if (
      pending.qualified !== undefined &&
      pending.phase === "accepted" &&
      reason === "launcher-restarted" &&
      (await readOperationReservation(this.#baseDir, pending.id)) !== undefined
    ) {
      if (pending.startupReceipt !== undefined)
        throw new Error("Pre-trial recovery has trial evidence; settlement held.");
      const evaluated = await this.#evaluateFailedSettlement(outcome);
      if (evaluated.result === "refused")
        throw new Error(`Pre-trial settlement held: ${evaluated.reason}`);
      await this.#settleFailedUpdate(pending, "launcher-recorded");
      await this.#selectState(next, this.#recoveryIO.writeState);
      await this.#retainDigestTimings(next.update);
      if (startChild) await this.#startChild(next.activeVersion, "active", outcome);
      return;
    }
    await this.#selectState(next);
    await this.#retainDigestTimings(next.update);
    if (reason === "launcher-restarted" && pending.phase === "accepted")
      await this.#discardPretrialStaging(pending);
    await cleanupTerminalDatabaseBackup(
      this.#baseDir,
      pending,
      reason === "launcher-restarted" && pending.phase === "accepted"
        ? "failed-before-trial"
        : undefined,
      false,
      this.#log,
    );
    if (startChild) await this.#startChild(next.activeVersion, "active", outcome);
  }

  async #recordPretrialCause(
    pending: PendingServiceUpdate,
    step: UpdateOperationCause["step"],
    cause: unknown,
  ): Promise<void> {
    const code =
      cause instanceof Error &&
      "code" in cause &&
      typeof cause.code === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(cause.code)
        ? cause.code
        : `qualified-${step}-failed`;
    try {
      await this.#recoveryIO.cause(this.#baseDir, {
        schema: 1,
        operationId: pending.id,
        step,
        code,
        message: cause instanceof Error ? cause.message : "Qualified preparation failed.",
      });
    } catch {
      // Diagnostic failure must never replace the exception that deliberately restarts the launcher.
      this.#log(
        "[service-launcher] Pre-trial cause could not be retained; original failure preserved.\n",
      );
    }
  }

  /**
   * A restart during snapshot preparation leaves `<update>.staging`. It only holds copies of live
   * state, never live state itself, and this update can no longer use it, so settlement discards
   * it. Holding settlement for it would fail identically on every service-manager restart and
   * keep the previous server from starting; a leftover that cannot be removed is reported and left.
   */
  async #discardPretrialStaging(pending: PendingServiceUpdate): Promise<void> {
    if (pending.qualified === undefined) return;
    try {
      if ((await this.#recoveryIO.discardStaging(this.#baseDir, pending.id)) === "discarded")
        this.#log(
          "[service-launcher] Discarded the incomplete snapshot copy an interrupted Install left behind; live state was not touched.\n",
        );
    } catch (cause) {
      this.#log(
        `[service-launcher] An incomplete snapshot copy from an interrupted Install could not be removed${recoveryCleanupCategory(cause)}; it is left in place and settlement continues.\n`,
      );
    }
  }

  async #evaluateFailedSettlement(update: ServiceUpdateRecord) {
    const active = await readQualifiedRuntimeReceipt(
      this.#baseDir,
      this.#state.activeVersion,
      undefined,
      this.#digestOptions(this.#state.update?.id, "receipt", "child-start"),
    );
    return evaluateLegacyUpdateSettlement({
      baseDir: this.#baseDir,
      operationId: update.id,
      current: update,
      active: { activeVersion: this.#state.activeVersion, activeSourceSha: active.sourceSha },
    });
  }

  async #settleFailedUpdate(
    pending: PendingServiceUpdate,
    basis: "launcher-recorded" | "legacy-reconciled",
  ) {
    const digests = await this.#recoveryIO.failedOutcome(this.#baseDir, pending);
    await this.#discardPretrialStaging(pending);
    const payloadExisted = await pathExists(databaseBackupDir(this.#baseDir, pending.id));
    await this.#recoveryIO.cleanup(this.#baseDir, pending, "failed-before-trial", true);
    const cause = await readUpdateOperationCause(this.#baseDir, pending.id);
    const receipt: UpdateOperationSettlement = {
      schema: 1,
      operationId: pending.id,
      status: "failed",
      settlement: "no-effect",
      basis,
      ...digests,
      evidence: {
        phaseAtFailure: "accepted",
        nativeReason: "launcher-restarted",
        candidateStarted: false,
        activeVersion: pending.fromVersion,
        activeSourceSha: pending.qualified!.binding.activeSourceSha,
        recoveryPayload: payloadExisted ? "removed" : "absent",
        restorePending: false,
        cause: cause === undefined ? null : cause.message || cause.code,
        writerLauncherVersion: this.#launcherVersion,
        recordedAt: new Date().toISOString(),
      },
    };
    return this.#recoveryIO.settle(this.#baseDir, receipt);
  }

  async #startChild(version: string, role: ChildRole, update?: ServiceUpdateRecord): Promise<void> {
    if (this.#stopping) return;
    if (
      await this.#deferForDiskSpace(() =>
        role === "trial" && update?.status === "pending"
          ? this.#startTrial(update)
          : this.#startChild(version, role, update),
      )
    )
      return;
    if (!(await runtimeExists(this.#baseDir, version))) {
      throw new Error(`Selected t3@${version} runtime is missing or incomplete.`);
    }
    if (this.#stopping) return;
    if (update?.qualified !== undefined) {
      const receipt = await readQualifiedRuntimeReceipt(
        this.#baseDir,
        version,
        undefined,
        this.#digestOptions(
          update?.id,
          role === "trial" ? "full" : "receipt",
          role === "trial" ? "launcher-activation" : "child-start",
        ),
      );
      const expectedSource =
        version === update.qualified.receipt.version
          ? update.qualified.receipt.sourceSha
          : update.qualified.binding.activeSourceSha;
      if (receipt.sourceSha !== expectedSource)
        throw new Error(
          "Selected runtime source no longer matches its native installation transaction.",
        );
      if (
        update.qualified.privateStage === true &&
        version === update.qualified.receipt.version &&
        JSON.stringify(receipt) !== JSON.stringify(update.qualified.receipt)
      )
        throw new Error("Published runtime differs from the accepted private stage.");
    }
    const paths = runtimePaths(this.#baseDir, version);
    const pointer =
      this.#startupGateProtocol === 1 ? await readLauncherPointer(this.#baseDir) : undefined;
    const context: ServiceLauncherContext = {
      ...(pointer === undefined ? {} : { launcherHandoffProtocol: 1 as const }),
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: version,
      launcherVersion: this.#launcherVersion,
      qualifiedUpdatesProtocol: QUALIFIED_UPDATES_PROTOCOL,
      privateStageProtocol: 1,
      qualifiedRecoveryProtocol: QUALIFIED_RECOVERY_PROTOCOL,
      stateRecoveryPolicyProtocol: 1,
      updateOperationsProtocol: 1,
      updateRetirementProtocol: 1,
      updateOutcomeProtocol: 1,
      updateSettlementProtocol: 1,
      ...(this.#startupGateProtocol === undefined
        ? {}
        : { startupGateProtocol: this.#startupGateProtocol }),
      ...(update === undefined ? {} : { update }),
      waitsForMigrations: true,
    };
    const spawnArguments = runtimeSpawnArguments(paths);
    const bootLog = this.#bootLog;
    const appendStdout = this.#output === undefined && (bootLog !== undefined || isRegularFile(1));
    const appendStderr = this.#output === undefined && (bootLog !== undefined || isRegularFile(2));
    if (isInterveningWriterHold(update)) {
      const blocker = await this.#heldRecoveryBlocker(version, paths.entryPath);
      if (this.#stopRequested) return;
      if (blocker?.kind === "owned") {
        // Another server holds the home, so the readback cannot run. That is not a verdict on
        // compatibility: wait for the owner to leave, then check again before serving.
        this.#releaseServing();
        this.#log(
          "[service-launcher] Another T3 Code server owns this T3 home. Qualified recovery checks compatibility once it stops.\n",
        );
        this.#pollStateDirOwner();
        return;
      }
      if (blocker !== undefined) {
        this.#idleWithRecoveryHeld(blocker.reason);
        return;
      }
    }
    const child = NodeChildProcess.spawn(spawnArguments.command, spawnArguments.args, {
      env: {
        ...this.#environment,
        T3CODE_HOME: this.#baseDir,
        [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context),
      },
      stdio:
        this.#output === undefined
          ? ["inherit", appendStdout ? "pipe" : "inherit", appendStderr ? "pipe" : "inherit", "ipc"]
          : ["ignore", this.#output, this.#output, "ipc"],
    });
    this.#onChildSpawn?.(child);
    if (bootLog !== undefined) {
      if (child.stdout !== null) bootLog.pipe(child.stdout);
      if (child.stderr !== null) bootLog.pipe(child.stderr);
    } else {
      if (child.stdout !== null) appendOutput(child.stdout, 1);
      if (child.stderr !== null) appendOutput(child.stderr, 2);
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      child.once("error", onError);
      child.once("spawn", () => {
        child.removeListener("error", onError);
        child.on("error", (error) => this.#enqueue(() => Promise.reject(error)));
        resolve();
      });
    });
    if (this.#stopping) {
      await this.#terminate(child);
      return;
    }

    const managed: ManagedChild = {
      version,
      role,
      process: child,
    };
    this.#child = managed;
    child.on("message", (value) => {
      // Receipt time, before queueing, is the closest launcher-side bound on
      // when the child's exchange timer started.
      const receivedAt = this.#now();
      const message = decodeServiceLauncherChildMessage(value);
      if (message !== undefined)
        this.#enqueue(() => this.#handleMessage(managed, message, receivedAt));
      else if (
        update?.qualified !== undefined &&
        typeof value === "object" &&
        value !== null &&
        "type" in value &&
        value.type === "prepared"
      ) {
        this.#enqueue(() =>
          Promise.reject(
            new Error("Qualified child supplied malformed startup proof; transaction retained."),
          ),
        );
      }
    });
    child.once("exit", (code, signal) =>
      this.#enqueue(() => this.#handleExit(managed, code, signal)),
    );

    await this.#publishCapability(managed);

    if (role === "active") {
      if (pointer?.pendingVersion === this.#launcherVersion) {
        this.#handoffReadyDeadline.set(managed, this.#now() + this.#preparedTimeoutMs);
        this.#handoffHealthTimer = setTimeout(
          () =>
            this.#enqueue(async () => {
              if (this.#child === managed && !this.#healthyChildren.has(managed) && !this.#stopping)
                throw new Error(
                  "Pending launcher child did not become healthy before the startup deadline.",
                );
            }),
          this.#preparedTimeoutMs,
        );
      }
      await this.#emitDriftNotice(version);
    }

    if (role === "trial") this.#armPreparedTimeout(managed);
  }

  #armPreparedTimeout(child: ManagedChild): void {
    this.#clearTimer();
    this.#timer = setTimeout(
      () => this.#enqueue(() => this.#handlePreparedTimeout(child)),
      this.#preparedTimeoutMs,
    );
  }

  async #handleMessage(
    child: ManagedChild,
    message: ServiceLauncherChildMessage,
    receivedAt: number,
  ): Promise<void> {
    if (this.#child !== child || this.#stopping) return;
    if (message.type === "runtime-ready") {
      if (
        message.childVersion !== child.version ||
        child.role !== "active" ||
        this.#startupGateProtocol !== 1 ||
        this.#stopRequested ||
        (await readLauncherPointer(this.#baseDir)) === undefined
      )
        throw new Error("Launcher health message differs from the selected child.");
      const deadline = this.#handoffReadyDeadline.get(child);
      if (deadline !== undefined && receivedAt > deadline)
        throw new Error("Pending launcher child readiness arrived after its startup deadline.");
      this.#assertQualifiedChildLive(child);
      const capability = await readLauncherCapabilityReceipt(this.#baseDir, {
        launcherVersion: this.#launcherVersion,
        launcherPid: process.pid,
        childVersion: child.version,
        childPid: child.process.pid!,
      });
      if (capability?.launcherHandoffProtocol !== 1)
        throw new Error("Launcher health has no bound published capability.");
      await settleLauncherHandoff(this.#baseDir, this.#launcherVersion, child.version);
      this.#assertQualifiedChildLive(child);
      this.#healthyChildren.add(child);
      clearTimeout(this.#handoffHealthTimer);
      this.#handoffHealthTimer = undefined;
      await this.#publishCapability(child);
      await this.#emitDriftNotice(child.version);
      await sendMessage(child.process, {
        type: "runtime-ready-accepted",
        queryId: message.queryId,
      });
      return;
    }
    if (message.type === "request-launcher-handoff") {
      await this.#handleLauncherHandoff(child, message.queryId);
      return;
    }
    if (message.type === "reconcile-failed-update" || message.type === "record-retired-operation") {
      await this.#handleSettlementRequest(child, message);
      return;
    }
    if (message.type === "reconcile-update") {
      // Answered in IPC order, after every earlier request from this child has finished.
      const resolved = await resolveUpdateOperation(
        this.#baseDir,
        message.operationId,
        this.#state.update,
      ).catch(() => ({ outcome: "unknown" as const }));
      await sendMessage(child.process, {
        type: "update-outcome",
        operationId: message.operationId,
        queryId: message.queryId,
        ...resolved,
      }).catch(() => undefined);
      return;
    }
    if (message.type === "request-retire-update") {
      let retired = false;
      let reason: string | undefined;
      try {
        if (
          child.role !== "active" ||
          child.version !== this.#state.activeVersion ||
          this.#startupGateProtocol !== 1 ||
          this.#stopRequested
        )
          throw new Error("Only the selected active qualified server can retire a stage.");
        await retireNativeStage(this.#baseDir, child.version, this.#state.update, message);
        retired = true;
      } catch (cause) {
        reason = cause instanceof Error ? cause.message : "Native stage retirement is uncertain.";
      }
      await sendMessage(child.process, {
        type: "update-retired",
        operationId: message.operationId,
        stagedHandle: message.stagedHandle,
        retired,
        ...(reason === undefined ? {} : { reason }),
      });
      return;
    }
    if (message.type === "request-update") {
      await this.#handleUpdateRequest(child, message, receivedAt);
      return;
    }
    if (message.type === "migrating") {
      const pending = this.#state.update;
      if (
        child.role === "trial" &&
        pending?.status === "pending" &&
        pending.id === message.updateId
      ) {
        this.#armPreparedTimeout(child);
      }
      return;
    }
    await this.#handlePrepared(child, message, receivedAt);
  }

  async #emitDriftNotice(childVersion: string): Promise<void> {
    const pointer =
      this.#startupGateProtocol === 1 ? await readLauncherPointer(this.#baseDir) : undefined;
    const last = pointer === undefined ? undefined : await readLauncherHandoff(this.#baseDir);
    const status =
      pointer === undefined
        ? undefined
        : last?.targetVersion === childVersion &&
            (last.status === "requested" || last.status === "rejected")
          ? last.status
          : "waiting";
    const notice = launcherDriftNotice(this.#launcherVersion, childVersion, status);
    if (notice !== undefined) this.#log(notice);
  }

  async #publishCapability(child: ManagedChild): Promise<void> {
    if (this.#startupGateProtocol !== 1) return;
    if (child.process.pid === undefined)
      throw new Error("Spawned child has no native process identity.");
    const pointer = await readLauncherPointer(this.#baseDir);
    const lastHandoff =
      pointer === undefined ? undefined : await readLauncherHandoff(this.#baseDir);
    await publishLauncherCapabilityReceipt({
      schema: 1,
      baseDir: this.#baseDir,
      launcherVersion: this.#launcherVersion,
      launcherPid: process.pid,
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      qualifiedUpdatesProtocol: QUALIFIED_UPDATES_PROTOCOL,
      privateStageProtocol: 1,
      startupGateProtocol: 1,
      updateSettlementProtocol: 1,
      signedMacBuildProtocol: 1,
      childPid: child.process.pid,
      childVersion: child.version,
      ...(pointer === undefined
        ? {}
        : {
            launcherHandoffProtocol: 1 as const,
            launcherPointer: {
              currentVersion: pointer.currentVersion,
              attempts: pointer.attempts,
              ...(pointer.pendingVersion === undefined
                ? {}
                : { pendingVersion: pointer.pendingVersion }),
            },
          }),
      ...(lastHandoff === undefined ? {} : { lastHandoff }),
    });
  }

  async #handleLauncherHandoff(child: ManagedChild, queryId: number): Promise<void> {
    const reply = (outcome: "accepted" | "deferred" | "unavailable") =>
      sendMessage(child.process, { type: "launcher-handoff-outcome", queryId, outcome });
    const update = this.#state.update;
    const pointer = await readLauncherPointer(this.#baseDir);
    if (
      pointer === undefined ||
      this.#launcherVersion === child.version ||
      update?.status !== "committed" ||
      update.qualified === undefined ||
      update.startupReceipt === undefined ||
      update.targetVersion !== child.version
    ) {
      await reply("unavailable");
      return;
    }
    const previous = await readLauncherHandoff(this.#baseDir);
    if (previous?.status === "rejected" && previous.targetVersion === child.version) {
      await reply("unavailable");
      return;
    }
    if (
      this.#stopRequested ||
      child.role !== "active" ||
      !this.#healthyChildren.has(child) ||
      pointer.currentVersion !== this.#launcherVersion ||
      child.process.pid === undefined ||
      !(await this.#handoffProcessesQuiet(process.pid, child.process.pid, pointer.program))
    ) {
      await reply("deferred");
      return;
    }
    this.#assertQualifiedChildLive(child);
    try {
      const retained = await readQualifiedRuntimeReceipt(
        this.#baseDir,
        pointer.currentVersion,
        undefined,
        this.#digestOptions(update.id, "full", "launcher-activation"),
      );
      const selected = await readQualifiedRuntimeReceipt(
        this.#baseDir,
        child.version,
        undefined,
        this.#digestOptions(update.id, "full", "launcher-activation"),
      );
      const { activeVersion, activeSourceSha } = update.qualified.binding;
      if (
        // The update recorded only the build it replaced. A launcher from another build, which
        // adoption or a missed handoff leaves, is proved by its own receipt alone.
        (pointer.currentVersion === activeVersion && retained.sourceSha !== activeSourceSha) ||
        JSON.stringify(selected) !== JSON.stringify(update.qualified.receipt)
      )
        throw new Error("Launcher handoff qualified runtime identity differs.");
    } catch {
      this.#log(
        "[service-launcher] Automatic launcher handoff refused changed or unverifiable runtime bytes.\n",
      );
      await reply("unavailable");
      return;
    }
    // run() already holds the launcher lock for its whole lifetime. Never acquire it here.
    const requested = await requestLauncherHandoff(
      this.#baseDir,
      {
        requestId: update.id,
        fromVersion: this.#launcherVersion,
        targetVersion: child.version,
      },
      async () => {
        this.#assertQualifiedChildLive(child);
        return (
          !this.#stopRequested &&
          child.process.pid !== undefined &&
          (await this.#handoffProcessesQuiet(process.pid, child.process.pid, pointer.program))
        );
      },
    );
    if (requested?.status === "deferred") {
      await reply("deferred");
      return;
    }
    if (requested === undefined) {
      await reply("unavailable");
      return;
    }
    this.#assertQualifiedChildLive(child);
    await this.#publishCapability(child);
    await reply("accepted");
    this.#stopping = true;
    this.#clearTimer();
    await this.#terminate(child.process, "SIGTERM");
    await this.#retractCapability(child.process);
    this.#child = null;
    this.#done = true;
    // A bounded nonzero manager restart uses the immutable shim and its three-attempt budget.
    this.#exitCode = 75;
    this.#completion.resolve();
  }

  async #handleSettlementRequest(
    child: ManagedChild,
    message: Extract<
      ServiceLauncherChildMessage,
      { type: "reconcile-failed-update" | "record-retired-operation" }
    >,
  ): Promise<void> {
    let replies = this.#reconciliationReplies.get(child);
    if (replies === undefined) {
      replies = new Map();
      this.#reconciliationReplies.set(child, replies);
    }
    const key = `${message.operationId}:${message.requestId}`;
    let result = replies.get(key);
    if (result === undefined) {
      // Never evict a reply and reinterpret its request ID. A new child gets its own budget.
      result =
        replies.size >= 256
          ? { result: "refused", reason: "settlement-write-failed" }
          : await this.#reconcileFailedRequest(child, message);
      if (replies.size < 256) replies.set(key, result);
    }
    await sendMessage(child.process, {
      type: "update-reconciled",
      operationId: message.operationId,
      requestId: message.requestId,
      ...result,
    });
  }

  async #reconcileFailedRequest(
    child: ManagedChild,
    message: Extract<
      ServiceLauncherChildMessage,
      { type: "reconcile-failed-update" | "record-retired-operation" }
    >,
  ): Promise<ServiceUpdateReconciliationResult> {
    if (
      child.role !== "active" ||
      child.version !== this.#state.activeVersion ||
      this.#stopRequested ||
      this.#state.update?.status === "pending"
    )
      return { result: "refused", reason: "insufficient-evidence" };
    try {
      const existing = await readUpdateOperationSettlement(this.#baseDir, message.operationId);
      if (existing !== undefined) {
        if (
          message.type === "record-retired-operation" &&
          (existing.basis !== "retired-exception" ||
            existing.evidence.retiredLocation !== message.retiredLocation)
        )
          return { result: "refused", reason: "retired-evidence-mismatch" };
        // Re-flush an existing receipt before acknowledging a prior publication prefix.
        await this.#recoveryIO.settle(this.#baseDir, existing);
        return { result: "already-settled" };
      }
      if (message.type === "record-retired-operation") {
        const evidence = await verifyRetiredUpdateOperation({
          baseDir: this.#baseDir,
          operationId: message.operationId,
          retiredLocation: message.retiredLocation,
        });
        if (evidence.result === "refused") return evidence;
        const settled = await this.#recoveryIO.settle(this.#baseDir, {
          schema: 1,
          operationId: message.operationId,
          status: "failed",
          settlement: "no-effect",
          basis: "retired-exception",
          reservationSha256: evidence.reservationSha256,
          outcomeSha256: evidence.outcomeSha256,
          evidence: {
            retiredLocation: evidence.retiredLocation,
            recordedAt: new Date().toISOString(),
            writerLauncherVersion: this.#launcherVersion,
          },
        });
        return { result: settled.result };
      }
      const active = await readQualifiedRuntimeReceipt(
        this.#baseDir,
        this.#state.activeVersion,
        undefined,
        this.#digestOptions(this.#state.update?.id, "receipt", "child-start"),
      );
      const evaluated = await evaluateLegacyUpdateSettlement({
        baseDir: this.#baseDir,
        operationId: message.operationId,
        current: this.#state.update,
        active: { activeVersion: this.#state.activeVersion, activeSourceSha: active.sourceSha },
      });
      if (evaluated.result === "refused") return evaluated;
      await this.#updateOperationIO.archive(this.#baseDir, evaluated.current);
      const pending: PendingServiceUpdate = {
        ...evaluated.current,
        status: "pending",
        phase: "accepted",
        dbPath: evaluated.binding.dbPath,
      };
      const settled = await this.#settleFailedUpdate(pending, "legacy-reconciled");
      return { result: settled.result };
    } catch {
      return { result: "refused", reason: "settlement-write-failed" };
    }
  }

  async #handleUpdateRequest(
    child: ManagedChild,
    message: Extract<ServiceLauncherChildMessage, { readonly type: "request-update" }>,
    receivedAt: number,
  ): Promise<void> {
    // A reply without an operation id has no request id; a late one could reach a retry.
    const reject = async (reason: string) => {
      // This request ends here without acceptance; its receipts must say so before it answers.
      if (message.operationId !== undefined)
        await settleAbandonedUpdateOperations(this.#baseDir, this.#state.update).catch(
          () => undefined,
        );
      if (message.operationId === undefined && this.#now() - receivedAt >= UPDATE_REPLY_TIMEOUT_MS)
        return;
      await sendMessage(child.process, {
        type: "update-rejected",
        reason,
        ...(message.operationId === undefined ? {} : { operationId: message.operationId }),
      }).catch(() => undefined);
    };
    if (child.role !== "active") {
      await reject("Only the active server can request an update.");
      return;
    }
    if (child.version !== this.#state.activeVersion) {
      await reject("The requesting server is not the selected active version.");
      return;
    }
    if (message.stagedHandle !== undefined) {
      try {
        await assertStageNotRevoked(this.#baseDir, message.stagedHandle, message.operationId);
      } catch (cause) {
        await reject(cause instanceof Error ? cause.message : "Stage revocation is uncertain.");
        return;
      }
    }
    if (message.operationId !== undefined) {
      const existing = await reconcileUpdateOperation(
        this.#baseDir,
        message.operationId,
        this.#state.update,
      );
      if (existing.state !== "absent") {
        if (existing.state === "rejected") {
          await reject("The launcher already refused this update operation; start another.");
          return;
        }
        if (existing.state === "blocked") {
          await reject("The update operation is ambiguous and requires reconciliation.");
          return;
        }
        const retainedPolicy =
          this.#state.update?.id === message.operationId
            ? this.#state.update.stateRecovery
            : undefined;
        if ((retainedPolicy ?? "clone-or-copy") !== (message.stateRecovery ?? "clone-or-copy")) {
          await reject(
            "recovery-policy-conflict: The retained native operation cannot prove this requested policy.",
          );
          return;
        }
        const reserved = await readOperationReservation(this.#baseDir, message.operationId).catch(
          () => undefined,
        );
        if (
          reserved === undefined ||
          reserved.binding.stagedHandle !== message.stagedHandle ||
          reserved.binding.dbPath !== message.dbPath ||
          reserved.binding.targetVersion !== message.targetVersion
        ) {
          await reject("The update operation is ambiguous or its immutable binding changed.");
          return;
        }
        await sendMessage(child.process, {
          type: "update-accepted",
          updateId: message.operationId,
        });
        return;
      }
    }
    if (this.#state.update?.status === "pending") {
      await reject("Another server update is already pending.");
      return;
    }
    if (!isExactServiceVersion(message.targetVersion)) {
      await reject("The requested target is not an exact version.");
      return;
    }
    if (
      (message.targetVersion.includes("-preview.") || child.version.includes("-preview.")) &&
      message.stagedHandle === undefined
    ) {
      await reject("Jones previews require a qualified staged handle and explicit Install.");
      return;
    }
    if (
      message.stagedHandle === undefined &&
      compareExactServiceVersions(message.targetVersion, child.version) <= 0
    ) {
      await reject("Remote updates must select a newer server version.");
      return;
    }
    if (!NodePath.isAbsolute(message.dbPath)) {
      await reject("The requested database path is not absolute.");
      return;
    }
    try {
      validateDatabasePathForBaseDir(this.#baseDir, message.dbPath);
    } catch {
      await reject("The requested database path is not the configured userdata/statev2.sqlite.");
      return;
    }
    if (!(await runtimeExists(this.#baseDir, message.targetVersion))) {
      const stage =
        message.stagedHandle === undefined
          ? undefined
          : await readStagedQualifiedReceipt(this.#baseDir, message.stagedHandle).catch(
              () => undefined,
            );
      if (stage?.privateStage !== true || stage.receipt.version !== message.targetVersion) {
        await reject("The requested target runtime is missing or incomplete.");
        return;
      }
    }
    if (message.stagedHandle !== undefined && this.#startupGateProtocol !== 1) {
      await reject("bootstrap-required: The qualified startup gate is not bound on this launcher.");
      return;
    }
    const previous = this.#state.update;
    if (
      message.stagedHandle !== undefined &&
      previous?.qualified !== undefined &&
      (previous.status === "committed" || previous.status === "rolled-back")
    ) {
      try {
        await removeQualifiedRecoveryPayload(
          this.#baseDir,
          previous.id,
          previous.qualified.binding.dbPath,
          { transactionId: previous.id, qualified: previous.qualified },
          previous.status,
        );
      } catch (cause) {
        await reject(
          `recovery-cleanup-required: Previous qualified recovery payload could not be safely removed${recoveryCleanupCategory(cause)}; the current server remains active.`,
        );
        return;
      }
    }
    let qualified: StagedQualifiedRuntime | undefined;
    let stagingTiming: QualifiedDigestTiming | undefined;
    let migrationPlan: MigrationPlan | undefined;
    if (message.stagedHandle !== undefined) {
      try {
        qualified = await verifyStagedQualifiedRuntime(
          this.#baseDir,
          child.version,
          message.stagedHandle,
          undefined,
          this.#digestOptions(message.operationId, "receipt", "launcher-admission"),
        );
        stagingTiming = await qualifiedStagingTiming(this.#baseDir, qualified.receipt.version);
        if (
          qualified.receipt.version !== message.targetVersion ||
          qualified.binding.dbPath !== message.dbPath
        )
          throw new Error("Install target differs from its staged handle.");
        if (child.process.pid === undefined)
          throw new Error("The requesting child has no native process identity.");
        if (
          qualified.protocol === RECOVERED_QUALIFIED_STAGE_PROTOCOL &&
          message.qualifiedRecoveryProtocol !== QUALIFIED_RECOVERY_PROTOCOL
        )
          throw new QualifiedCandidatePreflightError(
            "qualified-recovery-unsupported: The current server cannot read historical enrollment receipts.",
          );
        if (qualified.privateStage === true) {
          await confirmRetainedStagedSelection(qualified);
        }
        migrationPlan = await preflightQualifiedCandidate(qualified);
        await preflightQualifiedBackup(this.#baseDir, message.dbPath, this.#backupAdapter, {
          cloneRequired: message.stateRecovery === "clone-required",
        });
        if (this.#child !== child || this.#stopRequested || this.#stopping)
          throw new Error("The requesting child stopped during candidate preflight.");
      } catch (cause) {
        await reject(
          cause instanceof QualifiedCandidatePreflightError ||
            (cause instanceof Error &&
              (cause.message.startsWith("startup-gate-unavailable:") ||
                cause.message.startsWith("recovery-capacity:") ||
                cause.message.startsWith("recovery-clone-unavailable:")))
            ? cause.message
            : "Qualified staged runtime, candidate startup gate, active source or native environment binding is invalid.",
        );
        return;
      }
    }
    // A check that cannot run refuses the update too: the alternative is
    // stopping the server without knowing whether the backup fits.
    const backupBlocker =
      qualified !== undefined && message.stateRecovery !== undefined
        ? undefined
        : await databaseBackupBlocker(
            this.#baseDir,
            message.dbPath,
            this.#backupSpaceProbe,
            AbortSignal.timeout(
              Math.max(
                0,
                Math.ceil(
                  (qualified === undefined
                    ? UPDATE_SELECTION_BUDGET_MS
                    : QUALIFIED_EXCHANGE_FENCE_MS) -
                    (this.#now() - receivedAt),
                ),
              ),
            ),
          ).catch(
            (error: unknown) =>
              `Could not check that the database backup fits before updating: ${error instanceof Error ? error.message : String(error)}. The server was not stopped.`,
          );
    if (!child.process.connected) return;
    if (message.stagedHandle !== undefined) {
      if (this.#child !== child || this.#stopRequested || this.#stopping) return;
      if (this.#exchangeExpired(receivedAt)) {
        // The requester may already have reported a timeout; never accept,
        // record or stop behind it. A disconnected requester needs no reply.
        await reject(
          "request-expired: Install preflight outlasted the server's launcher exchange; Install was not admitted.",
        ).catch(() => undefined);
        return;
      }
    }
    if (backupBlocker !== undefined) {
      await reject(backupBlocker);
      return;
    }
    try {
      if (message.stagedHandle !== undefined)
        await assertStageNotRevoked(this.#baseDir, message.stagedHandle, message.operationId);
      await this.#updateOperationIO.archive(this.#baseDir, this.#state.update);
      await settleAbandonedUpdateOperations(this.#baseDir, this.#state.update);
      await assertNoUnreconciledUpdateOperations(this.#baseDir, this.#state.update);
      if (message.operationId !== undefined) {
        if (qualified === undefined) {
          await reject("An operation ID requires a qualified staged runtime.");
          return;
        }
        await this.#updateOperationIO.reserve(
          this.#baseDir,
          message.operationId,
          operationBinding(qualified),
        );
      }
    } catch (cause) {
      // A failed fsync may leave a reservation; the refusal records it as rejected
      // while the unchanged active child continues serving.
      await reject(
        cause instanceof FailedOperationUnsettledError
          ? `failed-operation-unsettled: ${cause.operationId} requires reconciliation before another Install; the current server remains active.`
          : "operation-reconciliation-required: Native operation receipts could not be durably prepared; the current server remains active.",
      );
      return;
    }
    if (qualified !== undefined && this.#exchangeExpired(receivedAt)) {
      // Receipt preparation can consume the exchange budget too. The refusal
      // records the reservation as rejected; no Install was accepted.
      await reject(
        "request-expired: Native operation preparation outlasted the server's launcher exchange; Install was not admitted.",
      ).catch(() => undefined);
      return;
    }
    const pending: PendingServiceUpdate = {
      id: message.operationId ?? NodeCrypto.randomUUID(),
      fromVersion: child.version,
      targetVersion: message.targetVersion,
      dbPath: message.dbPath,
      status: "pending",
      phase: "accepted",
      ...(message.stateRecovery === undefined ? {} : { stateRecovery: message.stateRecovery }),
      ...(qualified === undefined ? {} : { qualified }),
      ...(migrationPlan === undefined ? {} : { migrationPlan }),
    };
    if (stagingTiming !== undefined) this.#recordDigestTiming(pending.id, stagingTiming);
    const next: ServiceState = { ...this.#state, update: pending };
    let writeAttempted = false;
    try {
      await this.#selectState(
        next,
        this.#recoveryIO.writeState,
        () => {
          if (qualified !== undefined) {
            this.#assertQualifiedChildLive(child);
            if (this.#exchangeExpired(receivedAt))
              throw new Error("request-expired: Selection lease outlasted Install admission.");
          }
          writeAttempted = true;
        },
        receivedAt,
      );
    } catch (cause) {
      // If only lock release failed, the in-memory state already names the published selection.
      if (this.#state === next) throw cause;
      const reason = cause instanceof Error ? cause.message : String(cause);
      if (!writeAttempted && message.operationId === undefined) {
        // An unkeyed request refused before writing has no reservation to settle.
        await reject(reason);
        return;
      }
      // A rename may have selected this operation before the directory sync failed.
      // Only a durable preimage permits a rejection. A changed or unreadable selection
      // stops this launcher and leaves restart recovery to settle the reservation.
      await this.#withCurrentSelection(async () => {
        await syncDirectory(NodePath.dirname(this.#statePath));
        await reject(reason);
      });
      return;
    }
    await this.#retainDigestTimings(next.update);
    await sendMessage(child.process, {
      type: "update-accepted",
      updateId: pending.id,
      ...(migrationPlan === undefined ? {} : { migrationPlan }),
    }).catch(() => undefined);
    this.#timer = setTimeout(() => this.#enqueue(() => this.#beginTrial(child)), HANDOFF_DELAY_MS);
  }

  async #beginTrial(child: ManagedChild): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || child.role !== "active" || pending?.status !== "pending") {
      return;
    }
    this.#timer = undefined;
    // Anything thrown outside its own fallback still leaves the offline backup to run.
    const finishOnlineBackup =
      pending.qualified !== undefined
        ? undefined
        : await startOnlineDatabaseBackup(
            this.#baseDir,
            pending,
            this.#stopSignal.signal,
            (line) => this.#log(line),
            this.#backupSpaceProbe,
          ).catch(() => undefined);
    this.#child = null;
    await this.#terminate(child.process);
    await this.#retractCapability(child.process);
    await finishOnlineBackup?.();
    await this.#startTrial(pending);
  }

  async #handlePrepared(
    child: ManagedChild,
    message: Extract<ServiceLauncherChildMessage, { readonly type: "prepared" }>,
    receivedAt: number,
  ): Promise<void> {
    const updateId = message.updateId;
    const pending = this.#state.update;
    if (
      child.role !== "trial" ||
      pending?.status !== "pending" ||
      pending.id !== updateId ||
      pending.targetVersion !== child.version
    ) {
      if (child.role === "trial" && pending?.status === "pending") {
        await this.#returnToPrevious(pending, "rolled-back", "invalid-prepared", child);
        return;
      }
      throw new Error("Trial child reported prepared for an unexpected update.");
    }
    let startupReceipt: QualifiedTrialReceipt | undefined;
    if (pending.qualified !== undefined) {
      if (
        message.startupGateProtocol !== 1 ||
        message.qualified === undefined ||
        this.#startupGateProtocol !== 1
      )
        throw new Error(
          "Qualified startup proof is required before pointer commit; transaction retained.",
        );
      startupReceipt = message.qualified;
      assertQualifiedTrialBinding({
        updateId: pending.id,
        qualified: pending.qualified,
        receipt: startupReceipt,
      });
      const home = await NodeFSP.realpath(this.#baseDir);
      const serviceUserdata = await NodeFSP.realpath(NodePath.join(home, "userdata"));
      const database = await NodeFSP.realpath(pending.dbPath);
      const receipt = await readQualifiedRuntimeReceipt(
        this.#baseDir,
        pending.targetVersion,
        undefined,
        this.#digestOptions(pending.id, "receipt", "child-start"),
      );
      const environment = (
        await NodeFSP.readFile(NodePath.join(this.#baseDir, "userdata", "environment-id"), "utf8")
      ).trim();
      if (
        JSON.stringify(receipt) !== JSON.stringify(pending.qualified.receipt) ||
        environment !== pending.qualified.binding.environmentId ||
        startupReceipt.home !== home ||
        startupReceipt.serviceUserdata !== serviceUserdata ||
        startupReceipt.databasePath !== database ||
        startupReceipt.processId !== child.process.pid ||
        startupReceipt.version !== child.version ||
        startupReceipt.sourceSha !== receipt.sourceSha ||
        startupReceipt.sourceTree !== receipt.sourceTree
      ) {
        throw new Error(
          "Qualified startup observed identity mismatched the captured child; transaction retained.",
        );
      }
    }
    if (pending.qualified !== undefined) {
      if (child.process.pid === undefined) throw new Error("Trial writer identity is unavailable.");
      this.#assertQualifiedChildLive(child);
      if (this.#exchangeExpired(receivedAt)) {
        // The trial may have abandoned its prepared exchange and could never
        // reserve resume. No pointer write was attempted, so the ordinary
        // pre-commit rollback applies.
        this.#clearTimer();
        await this.#returnToPrevious(pending, "rolled-back", "prepared-exchange-expired", child);
        return;
      }
    }
    this.#clearTimer();
    const committed = {
      ...terminalUpdate({ pending, status: "committed" }),
      ...(startupReceipt === undefined ? {} : { startupReceipt }),
    };
    const next: ServiceState = {
      ...this.#state,
      activeVersion: pending.targetVersion,
      update: committed,
    };
    try {
      await this.#selectState(next, writeServiceState, () => {
        if (pending.qualified === undefined) return;
        this.#assertQualifiedChildLive(child);
        if (this.#exchangeExpired(receivedAt))
          throw new Error(
            "prepared-exchange-expired: Selection lease outlasted the prepared exchange.",
          );
        // Only an attempted durable write can leave an uncertain committed pointer.
        this.#qualifiedCommitAttempt = { updateId: pending.id, step: "pointer-write" };
      });
      await this.#retainDigestTimings(next.update);
      if (pending.qualified !== undefined) {
        this.#qualifiedCommitAttempt = { updateId: pending.id, step: "post-write-liveness" };
        this.#assertQualifiedChildLive(child);
      }
      child.role = "active";
      await this.#emitDriftNotice(child.version);
      if (pending.qualified !== undefined)
        this.#qualifiedCommitAttempt = { updateId: pending.id, step: "committed-message" };
      await sendMessage(child.process, {
        type: "committed",
        updateId: committed.id,
        ...(startupReceipt === undefined
          ? {}
          : {
              startupGateProtocol: 1 as const,
              qualified: { ...startupReceipt, generation: committed.id },
            }),
      }).catch((cause: unknown) => {
        // A qualified commit reports an undelivered reply as its last uncertain step.
        if (pending.qualified !== undefined) throw cause;
      });
      await cleanupTerminalDatabaseBackup(this.#baseDir, pending, "committed", false, this.#log);
      await this.#reviewRuntimeBuilds();
    } catch (cause) {
      const attempt = this.#qualifiedCommitAttempt;
      if (pending.qualified === undefined || attempt?.updateId !== pending.id) throw cause;
      throw new QualifiedCommitFailure(attempt, cause);
    } finally {
      if (
        this.#state.activeVersion === pending.targetVersion &&
        this.#state.update?.status === "committed"
      )
        await this.#repointServiceUnit(pending.targetVersion);
    }
  }

  // Selection is durable before this best-effort unit reconciliation.
  async #repointServiceUnit(version: string): Promise<void> {
    const unit = this.#serviceUnit;
    if (unit === undefined) return;
    try {
      const release = await acquireServiceSelectionLock(unit.path);
      try {
        // The installer writes state before the unit under this lease. Do not
        // acquire its state lease here: the installer takes that lease first.
        const selected = await readServiceState(this.#statePath);
        if (
          selected.activeVersion !== this.#state.activeVersion ||
          selected.update?.id !== this.#state.update?.id ||
          selected.update?.status !== this.#state.update?.status ||
          !NodeUtil.isDeepStrictEqual(selected.update, this.#state.update)
        ) {
          return;
        }
        const contents = decodeServiceUnit(await NodeFSP.readFile(unit.path));
        const installedBaseDir = serviceUnitBaseDirOf(contents);
        const real = (dir: string) => NodeFSP.realpath(dir).catch(() => NodePath.resolve(dir));
        if (
          installedBaseDir === undefined ||
          (await real(installedBaseDir)) !== (await real(this.#baseDir))
        ) {
          return;
        }
        const launchAgent = launcherCopyServiceUnit(contents, version);
        if (launchAgent !== undefined) await refreshServiceLauncher(this.#baseDir, version);
        const repointed =
          launchAgent ??
          repointServiceUnit(contents, version, this.#state.update?.qualified !== undefined);
        if (repointed !== contents) await replaceFileDurably(unit.path, repointed);
        // A previous rename may have succeeded before reload failed.
        await unit.reload();
      } finally {
        release();
      }
    } catch (error) {
      this.#log(
        `[service-launcher] Could not point ${unit.path} at t3@${version}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  #assertQualifiedChildLive(child: ManagedChild): void {
    if (
      this.#stopRequested ||
      this.#stopping ||
      this.#child !== child ||
      child.process.pid === undefined ||
      child.process.exitCode !== null ||
      child.process.signalCode !== null ||
      !child.process.connected
    )
      throw new Error("Qualified child liveness or stop intent changed; transaction retained.");
    // The PID belongs to this captured spawn, never a path/name search.
    process.kill(child.process.pid, 0);
  }

  async #handlePreparedTimeout(child: ManagedChild): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || child.role !== "trial" || pending?.status !== "pending") {
      return;
    }
    this.#timer = undefined;
    await this.#returnToPrevious(pending, "rolled-back", "prepared-timeout", child);
  }

  async #handleExit(
    child: ManagedChild,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (this.#child !== child || this.#stopping) return;
    this.#child = null;
    await this.#retractCapability(child.process);
    if (code === STATE_DIR_OWNED_EXIT_CODE) {
      await this.#idleWhileStateDirOwned();
      return;
    }
    if (child.role === "trial") {
      this.#clearTimer();
      const pending = this.#state.update;
      if (pending?.status !== "pending") {
        throw new Error("Trial child exited without matching pending state.");
      }
      await this.#returnToPrevious(
        pending,
        "rolled-back",
        `candidate-exited:${String(code ?? signal ?? "unknown")}`,
        child,
      );
      return;
    }

    this.#clearTimer();
    const pending = this.#state.update;
    if (pending?.status === "pending") {
      await this.#startTrial(pending);
      return;
    }
    if (
      await this.#deferForDiskSpace(() =>
        this.#startChild(child.version, "active", this.#state.update),
      )
    )
      return;
    throw new Error(`Active child exited unexpectedly (${String(code ?? signal ?? "unknown")}).`);
  }

  /**
   * Another server owns the home. Every retained record waits for it, then resumes the selected
   * version; `#startChild` still gates an `intervening-writer` hold on its compatibility readback.
   * A qualified refusal keeps its snapshot as a failed attempt.
   */
  async #idleWhileStateDirOwned(): Promise<void> {
    this.#clearTimer();
    const pending = this.#state.update;
    if (pending?.status === "pending") {
      if (pending.qualified !== undefined) {
        // The trial child exited before taking the state, so the previous server owns it again
        // once the other server leaves. Reconcile settles this failure; it is never rolled back.
        await this.#selectState({
          ...this.#state,
          activeVersion: pending.fromVersion,
          update: terminalUpdate({ pending, status: "failed", reason: STATE_DIR_OWNED_REASON }),
        });
        await this.#retainDigestTimings(this.#state.update);
        await this.#recordPretrialCause(
          pending,
          "ownership",
          Object.assign(
            new Error("state-dir-owned: Another server held this home at trial start."),
            {
              code: STATE_DIR_OWNED_REASON,
            },
          ),
        );
      } else {
        const discarded = await this.#discardDatabaseBackup(pending.id).then(
          () => true,
          () => false,
        );
        const next: ServiceState = {
          ...this.#state,
          activeVersion: pending.fromVersion,
          update: discarded
            ? { ...pending, phase: "accepted" }
            : terminalUpdate({ pending, status: "failed", reason: STATE_DIR_OWNED_REASON }),
        };
        await this.#selectState(next);
        if (!discarded) await this.#repointServiceUnit(next.activeVersion);
      }
    }
    this.#releaseServing();
    this.#log(
      "[service-launcher] Another T3 Code server owns this T3 home. This service starts again once it stops.\n",
    );
    this.#pollStateDirOwner();
  }

  #pollStateDirOwner(): void {
    this.#stateDirFreeProbes = 0;
    // The interval also keeps Node alive: signal listeners alone do not.
    this.#timer = setInterval(
      () => this.#enqueue(() => this.#reclaimStateDir()),
      this.#stateDirOwnerPollMs,
    );
  }

  async #reclaimStateDir(): Promise<void> {
    if (this.#stopRequested) {
      this.#clearTimer();
      return;
    }
    if (this.#timer === undefined || this.#child !== null) return;
    const owned = await stateDirOwned(this.#baseDir);
    // A stop during the probe clears the timer.
    if (this.#timer === undefined) return;
    // A relaunching desktop app frees the home for a few seconds; leave it that gap.
    this.#stateDirFreeProbes = owned ? 0 : this.#stateDirFreeProbes + 1;
    if (this.#stateDirFreeProbes < 2) return;
    this.#clearTimer();
    await this.#claimServing();
    this.#log("[service-launcher] The T3 home is free again. Starting the server.\n");
    const update = this.#state.update;
    if (update?.status === "pending") await this.#startTrial(update);
    else await this.#startChild(this.#state.activeVersion, "active", update);
  }

  // Only a durable rollback can retire the snapshot from crash recovery.
  async #retainDatabaseBackup(updateId: string, reason: string): Promise<void> {
    const backupDir = databaseBackupDir(this.#baseDir, updateId);
    const retained = `${backupDir}.retained`;
    try {
      await NodeFSP.rename(backupDir, retained);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.#log(`[service-launcher] Could not mark ${backupDir} for cleanup after rollback.\n`);
      }
      return;
    }
    this.#log(
      `[service-launcher] Update failed (${reason}). Kept the pre-update database in ${retained} until the next update request.\n`,
    );
  }

  /**
   * Under stopped-server ownership, decides whether restart recovery may replace the live state.
   * State the trial child left is replaced as usual. State that changed since is another writer's:
   * it is returned as a description and nothing is touched. State nobody attested is replaced but
   * kept, because the trial may not be the only thing that wrote it.
   */
  async #guardInterruptedRollback(pending: PendingServiceUpdate): Promise<string | undefined> {
    // An earlier attempt already decided and began moving files; finish it as it was decided.
    if (await databaseRestorePending(this.#baseDir, pending)) return undefined;
    const assessment = await assessInterruptedQualifiedTrial(
      this.#baseDir,
      pending.id,
      pending.dbPath,
    );
    if (assessment.kind === "unchanged") return undefined;
    if (assessment.kind === "changed") return assessment.changed.join(", ");
    const backupDir = databaseBackupDir(this.#baseDir, pending.id);
    await retainQualifiedAdvancedStateThroughCleanup(backupDir, pending.id);
    this.#log(
      `[service-launcher] Nothing recorded who last wrote the live state after the update trial. Rollback keeps what it replaces in ${NodePath.join(backupDir, "advanced-state")} and cleanup will not remove it.\n`,
    );
    return undefined;
  }

  /** Why a held restart may not serve yet: another server owns the home, or the readback refused. */
  async #heldRecoveryBlocker(
    version: string,
    executable: string,
  ): Promise<
    { readonly kind: "owned" } | { readonly kind: "blocked"; readonly reason: string } | undefined
  > {
    const blocked = (reason: string) => ({ kind: "blocked" as const, reason });
    try {
      return await withStoppedServerOwnership(this.#baseDir, async () => {
        const { code, stdout } = await runRuntimeServicePreflight(
          executable,
          configuredDatabasePathForBaseDir(this.#baseDir),
          { ...this.#environment, T3CODE_HOME: this.#baseDir },
          // A cold start can take over a minute on a loaded host, and nothing checks again after
          // this one. Service managers allow a stop 90 seconds, so a stop ends it.
          { timeout: 3 * 60_000, signal: this.#stopSignal.signal },
        );
        const result = decodeServicePreflightResult(JSON.parse(stdout.trim()) as unknown);
        if (result?.version === version) {
          if (result.status === "blocked") return blocked(result.reason);
          if (code === 0 && result.migrationPlan !== undefined) return undefined;
        }
        return blocked(
          `t3@${version} did not confirm compatibility with the live migration ledgers.`,
        );
      });
    } catch (cause) {
      if (cause instanceof StateDirOwnedError) return { kind: "owned" };
      return blocked(
        `Could not verify t3@${version} against the live database. Restart the service to check again.`,
      );
    }
  }

  #idleWithRecoveryHeld(reason: string): void {
    this.#releaseServing();
    // Keep the launcher alive for the service manager and leave the recovery decision durable.
    this.#timer = setInterval(() => {}, 2_147_483_647);
    this.#log(`[service-launcher] Qualified recovery remains held. ${reason}\n`);
  }

  /**
   * Another writer changed the state after the trial ended, so the pre-update snapshot is older than
   * the live state. Publish that truthfully and leave both on disk; do not start a server on state
   * this launcher cannot attribute, and do not exit into a restart loop.
   */
  async #holdChangedState(pending: PendingServiceUpdate, changed: string): Promise<void> {
    const backupDir = databaseBackupDir(this.#baseDir, pending.id);
    this.#log(
      `[service-launcher] The live state changed after the update trial ended (${changed}). Nothing was restored or removed; the pre-update snapshot is retained in ${backupDir}.\n`,
    );
    const next: ServiceState = {
      ...this.#state,
      activeVersion: pending.fromVersion,
      update: terminalUpdate({ pending, status: "failed", reason: "intervening-writer" }),
    };
    await this.#selectState(next, this.#recoveryIO.writeState);
    await this.#retainDigestTimings(next.update);
    this.#idleWithRecoveryHeld(
      "Restart the service to check whether the previous runtime can start on the live database.",
    );
  }

  /**
   * `interrupted` marks recovery after a launcher restart, which did not watch the trial end and so
   * cannot assume the live state is the trial's to discard.
   */
  async #returnToPrevious(
    pending: PendingServiceUpdate,
    status: "rolled-back" | "failed",
    reason: string,
    child?: ManagedChild,
    interrupted = false,
  ): Promise<void> {
    const refusal =
      pending.qualified === undefined
        ? undefined
        : qualifiedRollbackRefusal(this.#qualifiedCommitAttempt, pending.id, reason);
    if (refusal !== undefined) throw new Error(refusal);
    if (child !== undefined) {
      this.#child = null;
      await this.#terminate(child.process);
      await this.#retractCapability(child.process);
    }
    // A crash can leave a staged copy that holds the space the check below waits for.
    await stagedRestorePath(pending)
      .then(removeStagedRestore)
      .catch(() => undefined);
    const retry = () => this.#returnToPrevious(pending, status, reason, undefined, interrupted);
    if (await this.#deferForDiskSpace(retry)) return;
    const guarded: { changed: string | undefined; outOfSpace: unknown } = {
      changed: undefined,
      outOfSpace: undefined,
    };
    const restore = () =>
      this.#withCurrentSelection(async () => {
        if (interrupted && pending.qualified !== undefined) {
          guarded.changed = await this.#guardInterruptedRollback(pending);
          if (guarded.changed !== undefined) return;
        }
        try {
          await restoreDatabaseBackup(
            this.#baseDir,
            pending,
            this.#backupSpaceProbe,
            this.#backupAdapter,
          );
        } catch (error) {
          if (!isOutOfSpace(error)) throw error;
          guarded.outOfSpace = error;
          return;
        }
        const outcome = terminalUpdate({ pending, status, reason });
        const next: ServiceState = {
          ...this.#state,
          activeVersion: pending.fromVersion,
          update: outcome,
        };
        await writeServiceState(this.#statePath, next);
        this.#state = next;
        await this.#retainDigestTimings(next.update);
        // An unpaired snapshot stays until the next update request, for manual recovery.
        if (pending.qualified === undefined) await this.#retainDatabaseBackup(pending.id, reason);
        else
          await cleanupTerminalDatabaseBackup(
            this.#baseDir,
            pending,
            status === "rolled-back" ? "rolled-back" : undefined,
            false,
            this.#log,
          );
      });
    if (pending.qualified !== undefined) await withStoppedServerOwnership(this.#baseDir, restore);
    else await restore();
    if (guarded.outOfSpace !== undefined) {
      this.#waitForDiskSpace(
        `No room to restore the database after a failed update: ${guarded.outOfSpace instanceof Error ? guarded.outOfSpace.message : String(guarded.outOfSpace)}.`,
        retry,
      );
      return;
    }
    if (guarded.changed !== undefined) {
      await this.#holdChangedState(pending, guarded.changed);
      return;
    }
    try {
      await this.#startChild(this.#state.activeVersion, "active", this.#state.update);
    } finally {
      await this.#repointServiceUnit(this.#state.activeVersion);
    }
  }
}

/** Task Scheduler cannot set variables or redirect output, so a Windows task passes them as flags. */
export interface LauncherOptions {
  readonly baseDir?: string | undefined;
  readonly logFile?: string | undefined;
  readonly serviceUnit?: string | undefined;
}

export async function main(options: LauncherOptions = {}): Promise<void> {
  const baseDir = options.baseDir ?? process.env.T3CODE_HOME;
  if (baseDir === undefined || baseDir.trim() === "") {
    throw new Error("T3CODE_HOME is required by the T3 Code service launcher.");
  }
  const output =
    options.logFile === undefined ? undefined : NodeFS.openSync(options.logFile, "a", 0o600);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  const windows = platform === "win32";
  let logTimer: NodeJS.Timeout | undefined;
  // A failed stderr write (ENOSPC on a redirected log) is emitted asynchronously; without a listener it is fatal.
  process.stderr.on("error", () => undefined);
  try {
    // What the service manager started the launcher with. It locates the unit; service.env
    // changes only what the server gets.
    const managerEnvironment = {
      ...process.env,
      T3CODE_HOME: baseDir,
      ...(options.serviceUnit === undefined ? {} : { [SERVICE_UNIT_ENV]: options.serviceUnit }),
    };
    const statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
    const serviceUnit = await serviceUnitFromEnvironment(managerEnvironment);
    const logPath = options.logFile;
    if (logPath !== undefined) {
      await boundServiceLog(logPath);
      logTimer = setInterval(
        () => void boundServiceLog(logPath),
        SERVICE_LOG_CHECK_INTERVAL_MS,
      ).unref();
    }
    const launcher = new Launcher(baseDir, undefined, {
      startupGateProtocol: readJonesStartupGateProtocol(),
      ...(serviceUnit === undefined ? {} : { serviceUnit }),
      ...(output === undefined ? {} : { output }),
      ...(windows ? { lockPath: serviceLauncherLockPath(baseDir) } : {}),
    });
    // Validate before a launcher lease or Windows console-close handler can write to the runtime.
    await requireOwnedRuntimeDirectory(statePath);
    if ((await NodeFSP.realpath(baseDir)) !== baseDir) {
      // A path alias (such as macOS's /var) can hide a more specific error in an existing state.
      const stateFile = await recoveryStat(statePath);
      if (stateFile?.isFile() && isRecoveryOwned(stateFile)) {
        const contents = await readStateContents(statePath);
        if (contents !== undefined) await validateLauncherState(baseDir, contents);
      }
      throw new Error(missingServiceStateEvidence);
    }
    // Ending a scheduled task kills its console host without a signal; the console read fails instead.
    const watchConsole = windows && process.stdin.isTTY === true;
    const onConsoleLost = () => void launcher.stop("SIGTERM");
    if (watchConsole) {
      process.stdin.on("error", () => undefined);
      process.stdin.once("close", onConsoleLost);
      process.stdin.resume();
    }
    try {
      await launcher.run({
        loadEnvironment: () => readServiceEnvironment(baseDir, managerEnvironment),
        ...(output === undefined && (platform === "linux" || platform === "darwin")
          ? { openLog: () => openManagedBootLog(baseDir, serviceUnit) }
          : {}),
        loadState: async () => {
          const contents =
            (await readStateContents(statePath)) ??
            (await recoverServiceState(baseDir, statePath, serviceUnit));
          return validateLauncherState(baseDir, contents);
        },
      });
      if (launcher.exitCode !== 0) process.exitCode = launcher.exitCode;
    } finally {
      if (watchConsole) {
        process.stdin.off("close", onConsoleLost);
        process.stdin.destroy();
      }
    }
  } catch (cause) {
    if (output !== undefined) {
      NodeFS.writeSync(
        output,
        `[service-launcher] ${cause instanceof Error ? cause.message : String(cause)}\n`,
      );
    }
    // Agents the server left behind keep the console host, and so the task, running; ending it
    // lets the next repeating trigger start the service again.
    if (windows && options.serviceUnit !== undefined) {
      const taskName = serviceTaskName(process.env.USERDOMAIN ?? "", process.env.USERNAME ?? "");
      NodeChildProcess.spawnSync(SCHTASKS(), ["/End", "/TN", taskName], {
        stdio: "ignore",
        windowsHide: true,
      });
    }
    throw cause;
  } finally {
    clearInterval(logTimer);
    if (output !== undefined) NodeFS.closeSync(output);
  }
}
