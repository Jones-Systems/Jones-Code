// @effect-diagnostics nodeBuiltinImport:off -- Preparation also runs in the standalone worker.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  QualifiedRuntimeBlockedError,
  withQualifiedRuntimeLock,
} from "../../cloud/qualifiedRuntime.ts";
import { isPreparationJobId, preparationJobLock, readBoundedJson } from "./protocol.ts";

// Full pages become immutable. The head names its predecessor by digest, so a lost page
// cannot silently turn a reservation refusal into permission. Only the head is replaced.
const PAGE_IDS = 1024;
const PAGE_BYTES = 48 * 1024;
const LOCK_FILE = /^job-owner-([a-f0-9-]{36})\.sqlite$/;
const root = (base: string) => NodePath.join(base, "runtime", "jones-preparation");
export const releasedLedgerPath = (base: string) => NodePath.join(root(base), "released-ids");

const missing = (cause: unknown) => (cause as NodeJS.ErrnoException).code === "ENOENT";
async function inspect(path: string) {
  try {
    return await NodeFSP.lstat(path, { bigint: true });
  } catch (cause) {
    if (missing(cause)) return undefined;
    throw cause;
  }
}
type Stat = NonNullable<Awaited<ReturnType<typeof inspect>>>;
const controlled = (stat: Stat) =>
  (stat.mode & 0o022n) === 0n &&
  (typeof process.getuid !== "function" || stat.uid === BigInt(process.getuid()));
const identity = (stat: Stat | undefined) =>
  stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

async function directory(path: string) {
  const stat = await inspect(path);
  if (stat && (!stat.isDirectory() || !controlled(stat)))
    throw new Error("Unsafe preparation history directory.");
  return stat;
}

async function syncDirectory(path: string) {
  const fd = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_DIRECTORY,
  );
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

function page(previous: string | null, ids: readonly string[]) {
  const sha256 = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([previous, ids]))
    .digest("hex");
  return { schema: 1, previous, ids, sha256 };
}
async function readPage(path: string, expected?: string) {
  const before = await inspect(path);
  const raw = await readBoundedJson(path, PAGE_BYTES).catch((cause: unknown) => {
    throw new Error("The released preparation ledger is malformed.", { cause });
  });
  const value = raw as Partial<ReturnType<typeof page>> | null;
  if (
    !before ||
    identity(before) !== identity(await inspect(path)) ||
    value?.schema !== 1 ||
    Object.keys(value).length !== 4 ||
    !(
      value.previous === null ||
      (typeof value.previous === "string" && /^[a-f0-9]{64}$/.test(value.previous))
    ) ||
    !Array.isArray(value.ids) ||
    value.ids.length < 1 ||
    value.ids.length > PAGE_IDS ||
    !value.ids.every((id: unknown) => typeof id === "string" && isPreparationJobId(id)) ||
    (expected !== undefined && (value.sha256 !== expected || value.ids.length !== PAGE_IDS)) ||
    page(value.previous, value.ids).sha256 !== value.sha256
  )
    throw new Error("The released preparation ledger is malformed.");
  return { previous: value.previous, ids: value.ids as readonly string[] };
}

/** Refuse symlinked or writable parents before following any per-job names. */
export async function checkPreparationHistory(base: string) {
  await directory(NodePath.dirname(root(base)));
  await directory(root(base));
  await directory(NodePath.join(root(base), "lifecycle"));
}

async function history(base: string) {
  const file = releasedLedgerPath(base);
  await checkPreparationHistory(base);
  const ids = new Set<string>();
  const before = await inspect(file);
  if (!before) {
    // Established before the first unlink. An absent ledger is safe only on a fresh home.
    if (await inspect(file + ".required"))
      throw new Error("The released preparation ledger is missing.");
    return { ids, head: undefined, selected: undefined };
  }
  if (await inspect(file + ".required")) {
    if ((await readBoundedJson(file + ".required", 2)) !== 1)
      throw new Error("Invalid released preparation ledger marker.");
  }
  const head = await readPage(file);
  let current = head;
  for (;;) {
    for (const id of current.ids) {
      if (ids.has(id)) throw new Error("Duplicate released preparation ID.");
      ids.add(id);
    }
    if (current.previous === null) break;
    current = await readPage(file + "." + current.previous, current.previous);
  }
  // A visible rename may have survived a failed directory sync. Retry that barrier before use.
  await syncDirectory(root(base));
  if (identity(before) !== identity(await inspect(file)))
    throw new Error("Released preparation ledger changed.");
  return { ids, head, selected: identity(before) };
}

export async function readReleasedLedger(base: string): Promise<ReadonlySet<string>> {
  return (await history(base)).ids;
}

export async function releasedLedgerContains(base: string, id: string): Promise<boolean> {
  return isPreparationJobId(id) && (await readReleasedLedger(base)).has(id);
}

// Do not remove an unknown partial left by another process or an interrupted write.
async function publish(file: string, bytes: string, expected: string | undefined) {
  const partial = file + "." + NodeCrypto.randomUUID() + ".partial";
  const handle = await NodeFSP.open(partial, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    if (
      identity(await handle.stat({ bigint: true })) !== identity(await inspect(partial)) ||
      identity(await inspect(file)) !== expected
    )
      throw new Error("Preparation ledger publication changed.");
    await NodeFSP.rename(partial, file);
    await syncDirectory(NodePath.dirname(file));
  } finally {
    await handle.close();
  }
}

async function append(
  base: string,
  ledger: Awaited<ReturnType<typeof history>>,
  additions: string[],
) {
  const file = releasedLedgerPath(base);
  let previous = ledger.head?.previous ?? null;
  let ids = [...(ledger.head?.ids ?? [])];
  for (const id of additions) {
    if (ids.length === PAGE_IDS) {
      const full = page(previous, ids);
      previous = full.sha256;
      const archive = file + "." + previous;
      if (await inspect(archive)) await readPage(archive, previous);
      else await publish(archive, JSON.stringify(full), undefined);
      ids = [];
    }
    ids.push(id);
  }
  if (additions.length) await publish(file, JSON.stringify(page(previous, ids)), ledger.selected);
  const required = file + ".required";
  if (!(await inspect(required))) await publish(required, "1\n", undefined);
  const saved = await history(base);
  if (
    saved.ids.size !== ledger.ids.size + additions.length ||
    !additions.every((id) => saved.ids.has(id)) ||
    ![...ledger.ids].every((id) => saved.ids.has(id))
  )
    throw new Error("Released preparation history was not preserved.");
  return saved;
}

type Evidence = { launch: string; effects: string | undefined };
const paths = (base: string, id: string) => {
  const prefix = NodePath.join(root(base), "lifecycle", id);
  return {
    launch: prefix + ".json",
    effects: prefix + ".effects.json",
    job: NodePath.join(root(base), "jobs", id),
    lock: NodePath.join(base, "runtime", preparationJobLock(id) + ".sqlite"),
  };
};

// A released launch can stand alone, including after a crash between the two unlinks.
// A present effects file must belong to that same worker and carry no native recovery state.
async function releasedTombstone(base: string, id: string): Promise<Evidence | undefined> {
  if (!isPreparationJobId(id)) return undefined;
  const { launch, effects } = paths(base, id);
  const before = await inspect(launch);
  if (!before) return undefined;
  const raw = (await readBoundedJson(launch, 4096)) as Record<string, unknown>;
  const worker = raw?.worker as Record<string, unknown> | undefined;
  if (
    raw?.schema !== 1 ||
    raw.jobId !== id ||
    raw.state !== "released" ||
    !["stage", "verify", "verify-runtime", "sweep"].includes(raw.kind as string) ||
    Object.keys(raw).length !== 5 ||
    typeof worker?.pid !== "number" ||
    Object.keys(worker).length !== 2 ||
    !Number.isSafeInteger(worker.pid) ||
    worker.pid <= 1 ||
    worker.processGroup !== worker.pid
  )
    return undefined;
  const effectStat = await inspect(effects);
  if (effectStat) {
    const effect = (await readBoundedJson(effects, 4096)) as Record<string, unknown>;
    if (
      effect?.schema !== 1 ||
      effect.jobId !== id ||
      effect.pid !== worker.pid ||
      (effect.phase !== "clean" && effect.phase !== "transfer") ||
      Object.keys(effect).length !== 4
    )
      return undefined;
  }
  await syncDirectory(NodePath.dirname(launch));
  if (
    identity(before) !== identity(await inspect(launch)) ||
    identity(effectStat) !== identity(await inspect(effects))
  )
    return undefined;
  return { launch: identity(before)!, effects: identity(effectStat) };
}

async function standalone(base: string, id: string) {
  const { job, launch, effects } = paths(base, id);
  return (
    !(await inspect(job)) &&
    !(await inspect(launch + ".partial")) &&
    !(await inspect(effects + ".partial")) &&
    !(await inspect(NodePath.join(base, "runtime", "jones-preparation-recovery", id + ".json")))
  );
}

/** Ledger evidence replaces a missing launch only if no contrary job evidence survives. */
export async function compactedRelease(base: string, id: string) {
  const { launch, effects } = paths(base, id);
  await directory(NodePath.join(root(base), "jobs"));
  await directory(NodePath.join(base, "runtime", "jones-preparation-recovery"));
  return (
    (await releasedLedgerContains(base, id)) &&
    (await standalone(base, id)) &&
    !(await inspect(effects)) &&
    !(await inspect(launch))
  );
}

export interface ReleasedCompaction {
  readonly compacted: number;
  readonly retained: number;
  readonly failed: number;
}

interface CompactionInput {
  readonly baseDir: string;
  readonly released: ReadonlyArray<string>;
  readonly keepJob: string;
  readonly budgetMs?: number;
  readonly now?: () => number;
}

const validLock = (stat: Stat) =>
  stat.isFile() &&
  stat.size === 0n &&
  stat.nlink === 1n &&
  (stat.mode & 0o077n) === 0n &&
  controlled(stat);

async function compact(input: CompactionInput): Promise<ReleasedCompaction> {
  const { baseDir: base, keepJob } = input;
  const now = input.now ?? (() => performance.now());
  const deadline = now() + (input.budgetMs ?? 120_000);
  const ledger = await history(base);
  const lifecycle = NodePath.join(root(base), "lifecycle");
  const proofs = NodePath.join(base, "runtime", "jones-preparation-recovery");
  await directory(NodePath.join(root(base), "jobs"));
  const protectedIds = new Set<string>();
  const busyLocks = new Set<string>();
  // Unknown sidecars (including partial recovery records) are never discardable.
  for (const path of [lifecycle, proofs, root(base)]) {
    if (!(await directory(path))) continue;
    for (const name of await NodeFSP.readdir(path)) {
      if (path === root(base) && !name.startsWith("job-owner-")) continue;
      const id =
        path === root(base)
          ? name.slice("job-owner-".length, "job-owner-".length + 36)
          : name.slice(0, 36);
      if (!isPreparationJobId(id)) continue;
      if (path === lifecycle && (name === id + ".json" || name === id + ".effects.json")) continue;
      if (path === root(base)) {
        // BEGIN EXCLUSIVE leaves a journal while the lock is busy. Never open a database
        // with pre-existing sidecars, even if SQLite thinks it can recover them.
        if (name !== "job-owner-" + id + ".sqlite") busyLocks.add(id);
        continue;
      }
      protectedIds.add(id);
    }
  }
  const eligible = (id: string) =>
    isPreparationJobId(id) && id !== keepJob && !protectedIds.has(id);
  const candidates = new Map<string, { proof?: Evidence; lockIdentity: string | undefined }>();
  let compacted = 0;
  let retained = 0;
  let failed = 0;
  for (const id of new Set(input.released)) {
    if (!eligible(id)) continue;
    const proof = await releasedTombstone(base, id).catch(() => undefined);
    if (!proof || !(await standalone(base, id))) {
      retained++;
      continue;
    }
    const prior = await inspect(paths(base, id).lock);
    if (prior && !validLock(prior)) {
      retained++;
      continue;
    }
    candidates.set(id, { proof, lockIdentity: identity(prior) });
  }
  // A crash after the launch unlink, or reconciliation, can leave just the lock.
  for (const name of await NodeFSP.readdir(root(base))) {
    const id = LOCK_FILE.exec(name)?.[1];
    if (id && eligible(id) && ledger.ids.has(id) && !candidates.has(id)) {
      const { launch, effects } = paths(base, id);
      if (!(await inspect(launch)) && !(await inspect(effects)))
        candidates.set(id, { lockIdentity: identity(await inspect(paths(base, id).lock)) });
    }
  }
  if (candidates.size === 0) return { compacted, retained, failed };
  const saved = await append(
    base,
    ledger,
    [...candidates.keys()].filter((id) => !ledger.ids.has(id)),
  );
  const selected = async () =>
    identity(await inspect(releasedLedgerPath(base))) === saved.selected &&
    (await inspect(releasedLedgerPath(base) + ".required"))?.isFile() === true;
  for (const [id, { proof, lockIdentity }] of candidates) {
    if (now() >= deadline || busyLocks.has(id)) {
      retained++;
      continue;
    }
    const { launch, effects, lock } = paths(base, id);
    try {
      const prior = await inspect(lock);
      if (
        identity(prior) !== lockIdentity ||
        (prior && !validLock(prior)) ||
        (await inspect(lock + "-journal")) ||
        (await inspect(lock + "-wal")) ||
        (await inspect(lock + "-shm"))
      ) {
        retained++;
        continue;
      }
      // All owners try-lock before reserve and consult the ledger *inside* that lock.
      // An opener racing the final unlink can only observe an already retired ID, on
      // either inode. No unresolved job ever has its lock removed.
      const removed = await withQualifiedRuntimeLock(base, preparationJobLock(id), async () => {
        const held = await inspect(lock);
        if (
          !held ||
          !validLock(held) ||
          (prior && identity(prior) !== identity(held)) ||
          !(await standalone(base, id)) ||
          !(await selected()) ||
          identity(await inspect(launch)) !== proof?.launch ||
          identity(await inspect(effects)) !== proof?.effects
        )
          return false;
        if (proof?.effects) await NodeFSP.unlink(effects);
        if (proof) {
          if (
            identity(await inspect(launch)) !== proof.launch ||
            (await inspect(effects)) ||
            !(await selected())
          )
            return false;
          await NodeFSP.unlink(launch);
        }
        if (identity(await inspect(lock)) !== identity(held) || !(await selected())) return false;
        await NodeFSP.unlink(lock);
        return true;
      });
      if (removed) compacted++;
      else retained++;
    } catch (cause) {
      if (cause instanceof QualifiedRuntimeBlockedError && cause.reason === "busy") retained++;
      else failed++;
    }
  }
  return { compacted, retained, failed };
}

/** Serialize the entire read/extend/retire pass, even for direct callers outside the worker. */
export async function compactReleasedJobs(input: CompactionInput): Promise<ReleasedCompaction> {
  const empty = { compacted: 0, retained: 0, failed: 0 };
  try {
    await checkPreparationHistory(input.baseDir);
    if (!(await inspect(root(input.baseDir)))) return empty;
    return await withQualifiedRuntimeLock(
      input.baseDir,
      "jones-preparation/released-ids-lock",
      () => compact(input),
    );
  } catch (cause) {
    if (cause instanceof QualifiedRuntimeBlockedError && cause.reason === "busy")
      return { ...empty, retained: input.released.length };
    return { ...empty, failed: 1 };
  }
}
