// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { withQualifiedRuntimeLock } from "../../cloud/qualifiedRuntime.ts";
import {
  preparationLifecycle,
  preparationLifecycleJobIds,
  readTerminalRelease,
} from "./lifecycle.ts";
import { preparationJobLock } from "./protocol.ts";
import {
  compactReleasedJobs,
  readReleasedLedger,
  releasedLedgerContains,
  releasedLedgerPath,
} from "./releasedLedger.ts";

const worker = { pid: 54321, processGroup: 54321 };

async function fixture(run: (baseDir: string) => Promise<void>) {
  const baseDir = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-preparation-ledger-")),
  );
  try {
    await run(baseDir);
  } finally {
    await NodeFSP.rm(baseDir, { recursive: true, force: true });
  }
}

const lifecycleFile = (base: string, id: string, suffix = "json") =>
  NodePath.join(base, "runtime", "jones-preparation", "lifecycle", `${id}.${suffix}`);
const lockFile = (base: string, id: string) =>
  NodePath.join(base, "runtime", `${preparationJobLock(id)}.sqlite`);
const exists = (path: string) =>
  NodeFSP.lstat(path).then(
    () => true,
    () => false,
  );

/** A released job as the supervisor leaves it: tombstone, effects record and owner lock inode. */
async function releasedJob(base: string): Promise<string> {
  const id = NodeCrypto.randomUUID();
  // The supervisor creates job storage before taking the owner lock.
  await NodeFSP.mkdir(NodePath.join(base, "runtime", "jones-preparation"), {
    recursive: true,
    mode: 0o700,
  });
  await withQualifiedRuntimeLock(base, preparationJobLock(id), async () => {
    const lifecycle = preparationLifecycle(base, id);
    const launch = await lifecycle.reserve("verify");
    await launch.started(worker);
    await lifecycle.effects(worker.pid, "clean");
    expect(await lifecycle.release(() => true)).toBe("released");
  });
  return id;
}

it("compacts released jobs into the ledger and keeps every release reader and refusal", async () =>
  fixture(async (base) => {
    const [first, second, keep] = [
      await releasedJob(base),
      await releasedJob(base),
      await releasedJob(base),
    ];
    for (const id of [first, second, keep]) expect(await exists(lockFile(base, id))).toBe(true);

    const result = await compactReleasedJobs({
      baseDir: base,
      released: [first, second, keep],
      keepJob: keep,
    });

    expect(result).toEqual({ compacted: 2, retained: 0, failed: 0 });
    expect([...(await readReleasedLedger(base))].sort()).toEqual([first, second].sort());
    for (const id of [first, second]) {
      expect(await exists(lifecycleFile(base, id))).toBe(false);
      expect(await exists(lifecycleFile(base, id, "effects.json"))).toBe(false);
      expect(await exists(lockFile(base, id))).toBe(false);
      expect(await readTerminalRelease(base, id)).toBe(true);
      expect(
        await withQualifiedRuntimeLock(base, preparationJobLock(id), () =>
          preparationLifecycle(base, id).release(() => false),
        ),
      ).toBe("released");
      // The exclusive tombstone is gone; the ledger alone must refuse the replayed ID.
      await expect(preparationLifecycle(base, id).reserve("verify")).rejects.toThrow(
        "already released",
      );
      expect(await exists(lifecycleFile(base, id))).toBe(false);
    }
    expect(await exists(lifecycleFile(base, keep))).toBe(true);
    expect(await exists(lockFile(base, keep))).toBe(true);
    expect(await preparationLifecycleJobIds(base)).toEqual([keep]);
    const unknown = NodeCrypto.randomUUID();
    expect(await readTerminalRelease(base, unknown)).toBe(false);
    expect(await preparationLifecycle(base, unknown).release(() => true)).toBe("unknown");
  }));

it("leaves a job whose owner lock is held, and a later pass finishes it", async () =>
  fixture(async (base) => {
    const [held, free] = [await releasedJob(base), await releasedJob(base)];
    const keepJob = NodeCrypto.randomUUID();
    const result = await withQualifiedRuntimeLock(base, preparationJobLock(held), () =>
      compactReleasedJobs({ baseDir: base, released: [held, free], keepJob }),
    );
    expect(result).toEqual({ compacted: 1, retained: 1, failed: 0 });
    // Ledgered before any removal, so the held job is already durable release evidence.
    expect(await releasedLedgerContains(base, held)).toBe(true);
    expect(await exists(lifecycleFile(base, held))).toBe(true);
    expect(await exists(lockFile(base, held))).toBe(true);
    expect(await compactReleasedJobs({ baseDir: base, released: [held], keepJob })).toEqual({
      compacted: 1,
      retained: 0,
      failed: 0,
    });
    expect(await exists(lifecycleFile(base, held))).toBe(false);
    expect(await exists(lockFile(base, held))).toBe(false);
  }));

it("resumes after an interrupted pass and removes orphaned lock files of ledgered jobs", async () =>
  fixture(async (base) => {
    const id = await releasedJob(base);
    const keepJob = NodeCrypto.randomUUID();
    // A zero budget stands in for a crash after the ledger became durable.
    expect(
      await compactReleasedJobs({ baseDir: base, released: [id], keepJob, budgetMs: 0 }),
    ).toEqual({ compacted: 0, retained: 1, failed: 0 });
    expect(await releasedLedgerContains(base, id)).toBe(true);
    expect(await exists(lifecycleFile(base, id))).toBe(true);
    expect(await compactReleasedJobs({ baseDir: base, released: [id], keepJob })).toMatchObject({
      compacted: 1,
    });
    // A later read-only reconcile recreates the owner lock inode for a ledgered ID.
    await withQualifiedRuntimeLock(base, preparationJobLock(id), async () => {});
    expect(await exists(lockFile(base, id))).toBe(true);
    expect(await compactReleasedJobs({ baseDir: base, released: [], keepJob })).toMatchObject({
      compacted: 1,
    });
    expect(await exists(lockFile(base, id))).toBe(false);
    expect([...(await readReleasedLedger(base))]).toEqual([id]);
  }));

it("keeps native-effects recovery tombstones that a replay re-reads", async () =>
  fixture(async (base) => {
    const id = await releasedJob(base);
    const proofs = NodePath.join(base, "runtime", "jones-preparation-recovery");
    await NodeFSP.mkdir(proofs, { mode: 0o700 });
    await NodeFSP.writeFile(NodePath.join(proofs, `${id}.json`), "{}\n", { mode: 0o600 });
    expect(
      await compactReleasedJobs({
        baseDir: base,
        released: [id],
        keepJob: NodeCrypto.randomUUID(),
      }),
    ).toEqual({ compacted: 0, retained: 0, failed: 0 });
    expect(await exists(lifecycleFile(base, id))).toBe(true);
    expect(await releasedLedgerContains(base, id)).toBe(false);
  }));

it("fails closed on a malformed or substituted ledger", async () =>
  fixture(async (base) => {
    const [compacted, pending] = [await releasedJob(base), await releasedJob(base)];
    const keepJob = NodeCrypto.randomUUID();
    await compactReleasedJobs({ baseDir: base, released: [compacted], keepJob });
    const ledger = releasedLedgerPath(base);
    await NodeFSP.appendFile(ledger, "not-a-job-id\n");

    expect(await readTerminalRelease(base, compacted)).toBe(false);
    expect(await preparationLifecycle(base, compacted).release(() => true)).toBe("unknown");
    await expect(preparationLifecycle(base, compacted).reserve("verify")).rejects.toThrow(
      "malformed",
    );
    expect(await compactReleasedJobs({ baseDir: base, released: [pending], keepJob })).toEqual({
      compacted: 0,
      retained: 0,
      failed: 1,
    });
    expect(await exists(lifecycleFile(base, pending))).toBe(true);

    await NodeFSP.rm(ledger);
    await NodeFSP.symlink(lifecycleFile(base, pending), ledger);
    expect(await readTerminalRelease(base, compacted)).toBe(false);
    await NodeFSP.rm(ledger);
    await NodeFSP.writeFile(ledger, `${compacted}\n`, { mode: 0o666 });
    await NodeFSP.chmod(ledger, 0o666);
    expect(await readTerminalRelease(base, compacted)).toBe(false);
  }));
