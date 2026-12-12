// @effect-diagnostics nodeBuiltinImport:off -- Preparation also runs in the standalone worker.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  QualifiedRuntimeBlockedError,
  withQualifiedRuntimeLock,
} from "../../cloud/qualifiedRuntime.ts";
import {
  decodePreparationResult,
  isPreparationJobId,
  PREPARATION_LIMITS,
  preparationJobLock,
  preparationJobsDirectory,
  readBoundedJson,
  RESULT_FILE,
  type PreparationJob,
} from "./protocol.ts";

// Full pages become immutable. The head names its predecessor by digest. A separate
// commitment pins the latest head so a valid older page cannot resurrect retired IDs.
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
  return { previous: value.previous, ids: value.ids as readonly string[], sha256: value.sha256 };
}

/** Refuse symlinked or writable parents before following any per-job names. */
export async function checkPreparationHistory(base: string) {
  await directory(NodePath.dirname(root(base)));
  await directory(root(base));
  await directory(NodePath.join(root(base), "lifecycle"));
  await directory(NodePath.join(base, "runtime", "jones-preparation-recovery"));
}

/** A job name is meaningful only under an owner-controlled jobs directory. */
export async function checkJobsDirectory(base: string) {
  return directory(preparationJobsDirectory(base));
}

export async function jobScratchIdentity(base: string, id: string) {
  const jobs = await checkJobsDirectory(base);
  if (!jobs || !isPreparationJobId(id)) return undefined;
  const job = await inspect(NodePath.join(preparationJobsDirectory(base), id));
  if (!job?.isDirectory() || !controlled(job) || job.dev !== jobs.dev) return undefined;
  return [jobs.dev, jobs.ino, identity(job)].join(":");
}

type Commitment = { schema: 1; count: number; sha256: string };

async function readCommitment(path: string) {
  const value = (await readBoundedJson(path, 256)) as Commitment | null;
  if (
    value?.schema !== 1 ||
    Object.keys(value).length !== 3 ||
    !Number.isSafeInteger(value.count) ||
    value.count < 1 ||
    typeof value.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.sha256)
  )
    throw new Error("Invalid released preparation ledger commitment.");
  return value;
}

interface History {
  ids: Set<string>;
  head: Awaited<ReturnType<typeof readPage>> | undefined;
  selected: string | undefined;
  marker: string | undefined;
}

const withLedgerLock = <A>(base: string, run: () => Promise<A>) =>
  withQualifiedRuntimeLock(base, "jones-preparation/released-ids-lock", run);

async function history(
  base: string,
  mode: "read" | "reserve-sweep" | "locked" = "read",
): Promise<History> {
  const file = releasedLedgerPath(base);
  const required = file + ".required";
  await checkPreparationHistory(base);
  const ids = new Set<string>();
  const before = await inspect(file);
  const marker = await inspect(required);
  if (!before) {
    if (marker) throw new Error("The released preparation ledger is missing.");
    return { ids, head: undefined, selected: undefined, marker: undefined };
  }
  const committed = marker && (await readCommitment(required));
  const head = await readPage(file);
  const pages: (typeof head)[] = [];
  let current = head;
  for (;;) {
    if (mode === "locked") pages.push(current);
    for (const id of current.ids) {
      if (ids.has(id)) throw new Error("Duplicate released preparation ID.");
      ids.add(id);
    }
    if (current.previous === null) break;
    current = await readPage(file + "." + current.previous, current.previous);
  }
  // A visible rename may have survived a failed directory sync. Retry that barrier before use.
  await syncDirectory(root(base));
  if (
    identity(before) !== identity(await inspect(file)) ||
    identity(marker) !== identity(await inspect(required))
  )
    throw new Error("Released preparation ledger changed.");
  if (committed?.sha256 !== head.sha256 || committed.count !== ids.size) {
    // Only the serialized writer may finish a head rename interrupted before its
    // commitment. Reconstruct the exact old head, including across a page split.
    const count = committed?.count ?? 0;
    if (mode === "read" || count >= ids.size)
      throw new Error("Uncommitted or rolled back released preparation ledger.");
    // A restart has to reserve the sweep itself before its worker can compact.
    if (mode === "reserve-sweep") return withLedgerLock(base, () => history(base, "locked"));
    if (committed) {
      const old = pages.at(-1 - Math.floor((count - 1) / PAGE_IDS));
      const length = ((count - 1) % PAGE_IDS) + 1;
      if (!old || page(old.previous, old.ids.slice(0, length)).sha256 !== committed.sha256)
        throw new Error("Released preparation ledger prefix changed.");
    }
    // Before the commitment is durable no new tombstone may have been removed.
    // This also distinguishes an interrupted first publish from a lost marker.
    let index = 0;
    for (const chunk of pages.reverse()) {
      for (const id of chunk.ids) {
        if (index++ >= count && !(await releasedTombstone(base, id)))
          throw new Error("Missing uncommitted preparation release proof.");
      }
    }
    if (identity(before) !== identity(await inspect(file)))
      throw new Error("Released preparation ledger changed.");
    await commitHead(file, ids.size, head.sha256, identity(marker));
    return history(base);
  }
  return { ids, head, selected: identity(before), marker: identity(marker) };
}

export async function readReleasedLedger(base: string): Promise<ReadonlySet<string>> {
  return (await history(base)).ids;
}

export async function releasedLedgerContains(
  base: string,
  id: string,
  kind?: PreparationJob["kind"],
): Promise<boolean> {
  return (
    isPreparationJobId(id) &&
    (await history(base, kind === "sweep" ? "reserve-sweep" : "read")).ids.has(id)
  );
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

async function commitHead(
  file: string,
  count: number,
  sha256: string,
  expected: string | undefined,
) {
  await publish(file + ".required", JSON.stringify({ schema: 1, count, sha256 }), expected);
}

async function append(base: string, ledger: History, additions: string[]) {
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
  if (additions.length) {
    const head = page(previous, ids);
    await publish(file, JSON.stringify(head), ledger.selected);
    await commitHead(file, ledger.ids.size + additions.length, head.sha256, ledger.marker);
  }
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

// The worker writes its result after the effects journal. A held result can veto an
// older journal, but neither a missing result nor a successful one proves release.
export async function stageResultStatus(base: string, id: string) {
  if (!isPreparationJobId(id)) throw new Error("Invalid preparation job ID.");
  const jobs = await checkJobsDirectory(base);
  if (!jobs) return "absent";
  const { job } = paths(base, id);
  const scratch = await directory(job);
  if (!scratch) return "absent";
  const file = NodePath.join(job, RESULT_FILE);
  if (scratch.dev !== jobs.dev || (await inspect(file + ".partial")))
    throw new Error("Unconfirmed preparation result.");
  const before = await inspect(file);
  if (!before) return "absent";
  const result = decodePreparationResult(
    await readBoundedJson(file, PREPARATION_LIMITS.resultBytes),
    id,
    "stage",
  );
  if (
    !result ||
    identity(before) !== identity(await inspect(file)) ||
    identity(scratch) !== identity(await inspect(job))
  )
    throw new Error("Invalid or changed preparation result.");
  if (
    !result.ok &&
    result.error.name === "QualifiedRuntimeBlockedError" &&
    result.error.reason === "busy"
  ) {
    const { NATIVE_EFFECTS_PRODUCER_CONTRACT } = await import("./nativeEffectsRecovery.ts");
    if (NATIVE_EFFECTS_PRODUCER_CONTRACT.reportsHeldMount(result.error.message)) return "held";
  }
  return "ordinary";
}

// A released launch can stand alone, including after a crash between the two unlinks.
// A recovered native journal is terminal only with matching proof and is never compactable.
async function releasedTombstone(
  base: string,
  id: string,
  allowRecovery = false,
): Promise<Evidence | undefined> {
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
  const recovery = NodePath.join(base, "runtime", "jones-preparation-recovery", id + ".json");
  const proof = await inspect(recovery);
  if (proof) {
    if (!allowRecovery || raw.kind !== "stage" || !effectStat) return undefined;
    const { verifiedNativeRelease } = await import("./nativeEffectsRecovery.ts");
    if (!(await verifiedNativeRelease(base, id, worker.pid))) return undefined;
  } else if (raw.kind === "stage" && (await stageResultStatus(base, id)) === "held") {
    return undefined;
  } else if (effectStat) {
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
    identity(effectStat) !== identity(await inspect(effects)) ||
    identity(proof) !== identity(await inspect(recovery)) ||
    (await inspect(launch + ".partial")) ||
    (await inspect(effects + ".partial"))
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
export async function readReleaseEvidence(base: string, id: string) {
  if (!isPreparationJobId(id)) return false;
  await checkPreparationHistory(base);
  const { launch, effects } = paths(base, id);
  if (await inspect(launch)) return !!(await releasedTombstone(base, id, true));
  await checkJobsDirectory(base);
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
  const ledger = await history(base, "locked");
  const lifecycle = NodePath.join(root(base), "lifecycle");
  const proofs = NodePath.join(base, "runtime", "jones-preparation-recovery");
  await checkJobsDirectory(base);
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
    identity(await inspect(releasedLedgerPath(base) + ".required")) === saved.marker;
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
    return await withLedgerLock(input.baseDir, () => compact(input));
  } catch (cause) {
    if (cause instanceof QualifiedRuntimeBlockedError && cause.reason === "busy")
      return { ...empty, retained: input.released.length };
    return { ...empty, failed: 1 };
  }
}
