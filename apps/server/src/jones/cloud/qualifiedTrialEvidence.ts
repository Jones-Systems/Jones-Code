// The detached launcher loads this recovery boundary with Node built-ins only.
// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
// oxlint-disable effecttsgo/global-date -- reads the host wall clock deliberately
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { QUALIFIED_STARTUP_STATE_FILES } from "./qualifiedBackup.ts";

/**
 * The launcher records the state the trial child left (identity, size and mtime of the database
 * pair and paired settings). Restart recovery restores the snapshot over that state only when it
 * is unchanged: another writer, such as the desktop app saving work and exiting, changes it.
 */

const TRIAL_ENDED_RECEIPT = "trial-ended.json";
const MAX_RECEIPT_BYTES = 64 * 1024;

interface StateFileSignature {
  readonly name: string;
  /** Absent files are part of the evidence: a created or removed file is a change. */
  readonly identity: null | {
    readonly device: string;
    readonly inode: string;
    readonly size: string;
    readonly modifiedNs: string;
  };
}

interface TrialEndedReceipt {
  readonly schema: 1;
  readonly updateId: string;
  readonly recordedAt: string;
  readonly files: ReadonlyArray<StateFileSignature>;
}

export type InterruptedTrialAssessment =
  /** The state is exactly what the trial child left: restoring the snapshot discards only its writes. */
  | { readonly kind: "unchanged" }
  /** Something wrote after the trial ended; the named files are not the trial's. */
  | { readonly kind: "changed"; readonly changed: ReadonlyArray<string> }
  /** Nothing recorded who wrote last (the launcher died abruptly), so the state is unproven. */
  | { readonly kind: "unattested"; readonly reason: "absent" | "unreadable" };

const isMissing = (cause: unknown) => (cause as NodeJS.ErrnoException)?.code === "ENOENT";

const receiptPath = (baseDir: string, updateId: string) =>
  NodePath.join(baseDir, "runtime", "db-backup", updateId, TRIAL_ENDED_RECEIPT);

async function liveStateSignature(
  baseDir: string,
  dbPath: string,
): Promise<ReadonlyArray<StateFileSignature>> {
  // SQLite keeps -wal beside the resolved file, not beside a symlink to it. The -shm file is only an
  // index rebuilt from the WAL, and a read-only open creates an empty WAL, so neither is a write.
  const resolved = await NodeFSP.realpath(dbPath).catch(() => dbPath);
  const files: Array<readonly [name: string, path: string]> = [
    ["database", dbPath],
    ["database-wal", `${resolved}-wal`],
    ...QUALIFIED_STARTUP_STATE_FILES.map(
      (name) => [name, NodePath.join(baseDir, "userdata", name)] as const,
    ),
  ];
  const signatures: StateFileSignature[] = [];
  for (const [name, path] of files) {
    try {
      const stat = await NodeFSP.stat(path, { bigint: true });
      signatures.push({
        name,
        identity:
          name === "database-wal" && stat.size === 0n
            ? null
            : {
                device: stat.dev.toString(),
                inode: stat.ino.toString(),
                size: stat.size.toString(),
                modifiedNs: stat.mtimeNs.toString(),
              },
      });
    } catch (cause) {
      if (!isMissing(cause)) throw cause;
      signatures.push({ name, identity: null });
    }
  }
  return signatures;
}

/**
 * Called by the launcher after it has stopped the trial child. Best effort: without the receipt,
 * restart recovery treats the state as unproven and keeps whatever it replaces.
 */
export async function attestQualifiedTrialEnded(
  baseDir: string,
  updateId: string,
  dbPath: string,
): Promise<void> {
  const target = receiptPath(baseDir, updateId);
  const directory = NodePath.dirname(target);
  const stat = await NodeFSP.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Trial evidence requires a real recovery generation directory.");
  const receipt: TrialEndedReceipt = {
    schema: 1,
    updateId,
    recordedAt: new Date().toISOString(),
    files: await liveStateSignature(baseDir, dbPath),
  };
  const temporary = `${target}.${NodeCrypto.randomUUID()}.tmp`;
  const handle = await NodeFSP.open(temporary, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(receipt)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await NodeFSP.rename(temporary, target);
  } catch (cause) {
    await NodeFSP.rm(temporary, { force: true }).catch(() => undefined);
    throw cause;
  }
  const parent = await NodeFSP.open(directory, "r");
  try {
    await parent.sync();
  } catch (cause) {
    // Windows has no directory fsync; NTFS journals the rename on its own.
    if ((cause as NodeJS.ErrnoException).code !== "EPERM") throw cause;
  } finally {
    await parent.close();
  }
}

function decodeReceipt(value: unknown, updateId: string): TrialEndedReceipt | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const receipt = value as Record<string, unknown>;
  if (
    receipt.schema !== 1 ||
    receipt.updateId !== updateId ||
    typeof receipt.recordedAt !== "string" ||
    !Array.isArray(receipt.files)
  )
    return undefined;
  const digits = (field: unknown) => typeof field === "string" && /^\d+$/.test(field);
  for (const file of receipt.files as unknown[]) {
    if (typeof file !== "object" || file === null) return undefined;
    const { name, identity } = file as Record<string, unknown>;
    if (typeof name !== "string") return undefined;
    if (identity === null) continue;
    if (typeof identity !== "object" || identity === undefined) return undefined;
    const fields = identity as Record<string, unknown>;
    if (
      !digits(fields.device) ||
      !digits(fields.inode) ||
      !digits(fields.size) ||
      !digits(fields.modifiedNs)
    )
      return undefined;
  }
  return receipt as unknown as TrialEndedReceipt;
}

/** Read-only comparison; call it while holding stopped-server ownership so nothing can change it. */
export async function assessInterruptedQualifiedTrial(
  baseDir: string,
  updateId: string,
  dbPath: string,
): Promise<InterruptedTrialAssessment> {
  let recorded: TrialEndedReceipt | undefined;
  try {
    const path = receiptPath(baseDir, updateId);
    const stat = await NodeFSP.lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RECEIPT_BYTES)
      return { kind: "unattested", reason: "unreadable" };
    const handle = await NodeFSP.open(
      path,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
    try {
      recorded = decodeReceipt(JSON.parse(await handle.readFile("utf8")), updateId);
    } finally {
      await handle.close();
    }
  } catch (cause) {
    return { kind: "unattested", reason: isMissing(cause) ? "absent" : "unreadable" };
  }
  if (recorded === undefined) return { kind: "unattested", reason: "unreadable" };
  let current: ReadonlyArray<StateFileSignature>;
  try {
    current = await liveStateSignature(baseDir, dbPath);
  } catch {
    // State that cannot be inspected cannot be shown unchanged.
    return { kind: "unattested", reason: "unreadable" };
  }
  const before = new Map(recorded.files.map((file) => [file.name, JSON.stringify(file.identity)]));
  const changed = current
    .filter((file) => before.get(file.name) !== JSON.stringify(file.identity))
    .map((file) => file.name);
  for (const file of recorded.files)
    if (!current.some((candidate) => candidate.name === file.name)) changed.push(file.name);
  return changed.length === 0 ? { kind: "unchanged" } : { kind: "changed", changed };
}
