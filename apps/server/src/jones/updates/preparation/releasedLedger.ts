// @effect-diagnostics nodeBuiltinImport:off
// Bounded retention for released preparation jobs (issue #1268).
//
// A released job leaves `lifecycle/<id>.json`, `lifecycle/<id>.effects.json` and the zero-byte
// `job-owner-<id>.sqlite` lock inode. Their evidence is load-bearing: a released ID can never be
// reserved again, operation-ledger reconciliation and stage-storage release read it long after
// the job ended. Compaction therefore moves released IDs into one append-only ledger, which every
// reader consults when the per-job file is absent, before any per-job file is removed.
//
// Proof that the never-reuse invariant still holds:
// 1. Only an ID whose own tombstone proves `released` (`readTerminalRelease`) enters the ledger.
//    That state is terminal: `launch` refuses to replace it and `release` never rewrites it.
// 2. The ledger is replaced atomically by a superset and is durable (file and directory synced)
//    before any tombstone or lock file of its IDs is removed. Removal happens under the job lock.
// 3. `reserve` refuses an ID present in the ledger (and fails closed when the ledger is
//    unreadable), so a released ID is refused whether its tombstone or only its ledger entry
//    remains. `release` and `readTerminalRelease` report the same `released` evidence.
// 4. The job lock is a try-lock. A lock file is removed only while this process holds it, after
//    the ledger is durable. Another process that later locks the orphaned or a fresh inode for a
//    ledgered ID can only read release evidence or be refused a reservation; no writer remains.
// Job IDs are random UUIDv4 values, so the ledger guards only replays of an ID a caller already
// knew, never a fresh collision. It grows by one 37-byte line per job instead of three files.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  QualifiedRuntimeBlockedError,
  withQualifiedRuntimeLock,
} from "../../cloud/qualifiedRuntime.ts";
import { isPreparationJobId, preparationJobLock } from "./protocol.ts";

/** At most about 450,000 IDs; beyond this compaction stops and per-job tombstones remain. */
export const RELEASED_LEDGER_LIMIT = 16 * 1024 * 1024;
const LINE = 37;
const LOCK_FILE = /^job-owner-([a-f0-9-]{36})\.sqlite$/;

const root = (baseDir: string) => NodePath.join(baseDir, "runtime", "jones-preparation");
export const releasedLedgerPath = (baseDir: string) => NodePath.join(root(baseDir), "released-ids");

type Cached = { readonly key: string; readonly ids: ReadonlySet<string> };
const cache = new Map<string, Cached>();

async function syncDirectory(directory: string): Promise<void> {
  const fd = await NodeFSP.open(directory, "r");
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

function parse(bytes: Buffer): ReadonlySet<string> {
  if (bytes.length % LINE !== 0) throw new Error("The released preparation ledger is malformed.");
  const ids = new Set<string>();
  for (let offset = 0; offset < bytes.length; offset += LINE) {
    const id = bytes.toString("latin1", offset, offset + LINE - 1);
    if (bytes[offset + LINE - 1] !== 10 || !isPreparationJobId(id))
      throw new Error("The released preparation ledger is malformed.");
    ids.add(id);
  }
  return ids;
}

/**
 * The released IDs, or an empty set when no ledger exists. Anything else that is not an
 * owner-controlled, bounded, well-formed regular file throws, so callers can fail closed.
 */
export async function readReleasedLedger(baseDir: string): Promise<ReadonlySet<string>> {
  const file = releasedLedgerPath(baseDir);
  let fd: NodeFSP.FileHandle;
  try {
    fd = await NodeFSP.open(
      file,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw cause;
  }
  try {
    const stat = await fd.stat();
    if (
      !stat.isFile() ||
      (stat.mode & 0o022) !== 0 ||
      stat.size > RELEASED_LEDGER_LIMIT ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())
    )
      throw new Error("The released preparation ledger is not an owner-controlled regular file.");
    const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const cached = cache.get(file);
    if (cached?.key === key) return cached.ids;
    const bytes = Buffer.alloc(stat.size);
    let length = 0;
    while (length < bytes.length) {
      const read = await fd.read(bytes, length, bytes.length - length, length);
      if (read.bytesRead === 0) break;
      length += read.bytesRead;
    }
    if (length !== stat.size) throw new Error("The released preparation ledger changed.");
    const ids = parse(bytes);
    // As with a tombstone, a visible rename is evidence only after its directory is synced.
    await syncDirectory(NodePath.dirname(file));
    cache.set(file, { key, ids });
    return ids;
  } finally {
    await fd.close();
  }
}

/** Throws when membership cannot be decided. */
export async function releasedLedgerContains(baseDir: string, jobId: string): Promise<boolean> {
  return isPreparationJobId(jobId) && (await readReleasedLedger(baseDir)).has(jobId);
}

async function writeLedger(baseDir: string, ids: ReadonlyArray<string>): Promise<void> {
  const file = releasedLedgerPath(baseDir);
  const bytes = Buffer.from(ids.map((id) => `${id}\n`).join(""), "latin1");
  if (bytes.length > RELEASED_LEDGER_LIMIT)
    throw new Error("The released preparation ledger would exceed its bound.");
  const partial = `${file}.partial`;
  await NodeFSP.rm(partial, { force: true });
  const handle = await NodeFSP.open(partial, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await NodeFSP.rename(partial, file);
  await syncDirectory(NodePath.dirname(file));
}

const unlinkIfPresent = (path: string) =>
  NodeFSP.unlink(path).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "ENOENT") throw cause;
  });

export interface ReleasedCompaction {
  readonly compacted: number;
  readonly retained: number;
  readonly failed: number;
}

/**
 * Ledgers IDs the caller proved released from their own tombstone, then removes their files under
 * each job lock. Only the worker, holding the preparation lock, calls this: one ledger writer.
 * Busy locks and the time budget leave files for a later pass; every step is safe to repeat.
 */
export async function compactReleasedJobs(input: {
  readonly baseDir: string;
  readonly released: ReadonlyArray<string>;
  readonly keepJob: string;
  readonly budgetMs?: number;
  readonly now?: () => number;
}): Promise<ReleasedCompaction> {
  const now = input.now ?? (() => performance.now());
  const deadline = now() + (input.budgetMs ?? 120_000);
  const directory = root(input.baseDir);
  const lifecycle = NodePath.join(directory, "lifecycle");
  // A native-effects recovery replay re-reads its own tombstone, so those stay as they are.
  const recovered = new Set(
    (
      await NodeFSP.readdir(
        NodePath.join(input.baseDir, "runtime", "jones-preparation-recovery"),
      ).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return [] as string[];
        throw cause;
      })
    )
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5)),
  );
  const candidates = [...new Set(input.released)].filter(
    (id) => isPreparationJobId(id) && id !== input.keepJob && !recovered.has(id),
  );
  let ledger: ReadonlySet<string>;
  try {
    ledger = await readReleasedLedger(input.baseDir);
    const additions = candidates.filter((id) => !ledger.has(id));
    if (additions.length > 0) {
      const next = [...ledger, ...additions];
      await writeLedger(input.baseDir, next);
      ledger = new Set(next);
    }
  } catch {
    // An unreadable or full ledger leaves every tombstone in place.
    return { compacted: 0, retained: 0, failed: candidates.length > 0 ? 1 : 0 };
  }

  let compacted = 0;
  let retained = 0;
  let failed = 0;
  const removeUnderLock = async (id: string, files: ReadonlyArray<string>) => {
    if (!ledger.has(id) || id === input.keepJob) return;
    if (now() >= deadline) {
      retained += 1;
      return;
    }
    try {
      await withQualifiedRuntimeLock(input.baseDir, preparationJobLock(id), async () => {
        // Effects first: a surviving launch tombstone still proves release on its own.
        for (const file of files) await unlinkIfPresent(file);
        // Only while held, after the ledger is durable; see the module proof.
        await unlinkIfPresent(
          NodePath.join(input.baseDir, "runtime", `${preparationJobLock(id)}.sqlite`),
        );
      });
      compacted += 1;
    } catch (cause) {
      if (cause instanceof QualifiedRuntimeBlockedError && cause.reason === "busy") retained += 1;
      else failed += 1;
    }
  };
  const done = new Set<string>();
  for (const id of candidates) {
    done.add(id);
    await removeUnderLock(id, [
      NodePath.join(lifecycle, `${id}.effects.json`),
      NodePath.join(lifecycle, `${id}.json`),
    ]);
  }
  // Owner locks left by an interrupted pass or a later read-only reconcile of a ledgered ID.
  const names = await NodeFSP.readdir(directory).catch(() => [] as string[]);
  for (const name of names) {
    const id = LOCK_FILE.exec(name)?.[1];
    if (id === undefined || done.has(id) || recovered.has(id) || !ledger.has(id)) continue;
    const tombstone = await NodeFSP.lstat(NodePath.join(lifecycle, `${id}.json`)).then(
      () => true,
      (cause: NodeJS.ErrnoException) => cause.code !== "ENOENT",
    );
    if (!tombstone) await removeUnderLock(id, []);
  }
  return { compacted, retained, failed };
}
