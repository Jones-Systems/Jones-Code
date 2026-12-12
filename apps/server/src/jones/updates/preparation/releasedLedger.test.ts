// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, vi } from "vite-plus/test";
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

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
}));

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

it("refuses a valid older head after the newer release has been retired", async () =>
  fixture(async (base) => {
    const [first, next, pending] = [
      await releasedJob(base),
      await releasedJob(base),
      await releasedJob(base),
    ];
    const file = releasedLedgerPath(base);
    const keepJob = NodeCrypto.randomUUID();
    const compact = (id: string) => compactReleasedJobs({ baseDir: base, released: [id], keepJob });
    expect((await compact(first)).compacted).toBe(1);
    const oldHead = await NodeFSP.readFile(file);
    expect((await compact(next)).compacted).toBe(1);
    const newHead = await NodeFSP.readFile(file);
    await NodeFSP.writeFile(file, oldHead);
    await expect(preparationLifecycle(base, next).reserve("stage")).rejects.toThrow();
    await expect(readReleasedLedger(base)).rejects.toThrow();
    expect(await compact(pending)).toMatchObject({ failed: 1, compacted: 0 });
    expect(await exists(lifecycleFile(base, pending))).toBe(true);
    expect(await exists(lifecycleFile(base, next))).toBe(false);
    await NodeFSP.writeFile(file, newHead);
    expect(await readTerminalRelease(base, next)).toBe(true);
    await NodeFSP.unlink(file + ".required");
    await expect(preparationLifecycle(base, next).reserve("stage")).rejects.toThrow();
    expect(await compact(pending)).toMatchObject({ failed: 1, compacted: 0 });
  }));

it("preserves both generations across a failed commitment rename", async () =>
  fixture(async (base) => {
    const [first, next] = [await releasedJob(base), await releasedJob(base)];
    const keepJob = NodeCrypto.randomUUID();
    const compact = (id: string) => compactReleasedJobs({ baseDir: base, released: [id], keepJob });
    expect((await compact(first)).compacted).toBe(1);
    const rename = NodeFSP.rename;
    const fault = vi.spyOn(NodeFSP, "rename").mockImplementation(async (from, to) => {
      if (to === releasedLedgerPath(base) + ".required") throw new Error("interrupted");
      await rename(from, to);
    });
    try {
      expect(await compact(next)).toMatchObject({ failed: 1, compacted: 0 });
      expect(await exists(lifecycleFile(base, next))).toBe(true);
      expect(await exists(lockFile(base, next))).toBe(true);
      await expect(preparationLifecycle(base, first).reserve("verify")).rejects.toThrow();
    } finally {
      fault.mockRestore();
    }
    expect(await compact(next)).toMatchObject({ failed: 0, compacted: 1 });
    expect(await readReleasedLedger(base)).toEqual(new Set([first, next]));
  }));

it("allows a restart sweep to finish only a serialized, exact extension across a page boundary", async () =>
  fixture(async (base) => {
    const next = await releasedJob(base);
    const keepJob = NodeCrypto.randomUUID();
    const file = releasedLedgerPath(base);
    const marker = file + ".required";
    const ids = Array.from(
      { length: 1024 },
      (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    );
    const sha256 = NodeCrypto.createHash("sha256")
      .update(JSON.stringify([null, ids]))
      .digest("hex");
    const commitment = { schema: 1, count: ids.length, sha256 };
    await NodeFSP.writeFile(file, JSON.stringify({ schema: 1, previous: null, ids, sha256 }), {
      mode: 0o600,
    });
    await NodeFSP.writeFile(marker, JSON.stringify(commitment), { mode: 0o600 });
    const compact = () =>
      compactReleasedJobs({ baseDir: base, released: [next], keepJob, budgetMs: 0 });
    expect((await compact()).retained).toBe(1);
    const reserve = () => preparationLifecycle(base, keepJob).reserve("sweep");
    // The new head reached disk but the old commitment survived.
    await NodeFSP.writeFile(marker, JSON.stringify({ ...commitment, sha256: "0".repeat(64) }));
    await expect(reserve()).rejects.toThrow("prefix changed");
    await NodeFSP.writeFile(marker, JSON.stringify(commitment));
    await withQualifiedRuntimeLock(base, "jones-preparation/released-ids-lock", async () => {
      await expect(reserve()).rejects.toMatchObject({ reason: "busy" });
    });
    await expect(preparationLifecycle(base, keepJob).reserve("verify")).rejects.toThrow();
    await reserve();
    expect(await readReleasedLedger(base)).toEqual(new Set([...ids, next]));
    await expect(preparationLifecycle(base, ids[0]!).reserve("sweep")).rejects.toThrow(
      "already released",
    );
    expect(await exists(lifecycleFile(base, next))).toBe(true);
  }));

it("does not turn a missing head or contradictory residue into fresh permission", async () =>
  fixture(async (base) => {
    const id = await releasedJob(base);
    const keepJob = NodeCrypto.randomUUID();
    await compactReleasedJobs({ baseDir: base, released: [id], keepJob });
    const effect = lifecycleFile(base, id, "effects.json");
    for (const path of [effect, effect + ".partial", lifecycleFile(base, id) + ".partial"]) {
      await NodeFSP.writeFile(path, "unknown", { mode: 0o600 });
      expect(await readTerminalRelease(base, id)).toBe(false);
      expect(await preparationLifecycle(base, id).release()).toBe("unknown");
      await NodeFSP.unlink(path);
    }
    expect(await readTerminalRelease(base, id)).toBe(true);
    await NodeFSP.unlink(releasedLedgerPath(base));
    await expect(preparationLifecycle(base, id).reserve("stage")).rejects.toThrow("missing");
    expect(await exists(lifecycleFile(base, id))).toBe(false);
  }));

it("checks terminal evidence independently of the candidate list and keeps ambiguous files", async () =>
  fixture(async (base) => {
    const setup = async (change: (id: string, effects: string) => Promise<unknown>) => {
      const id = await releasedJob(base);
      await change(id, lifecycleFile(base, id, "effects.json"));
      return id;
    };
    const ids = [
      await setup((id) =>
        NodeFSP.writeFile(
          lifecycleFile(base, id),
          JSON.stringify({ schema: 1, jobId: id, kind: "stage", state: "started", worker }),
        ),
      ),
      await setup((_, effects) => NodeFSP.writeFile(effects, "{")),
      await setup((id, effects) =>
        NodeFSP.writeFile(
          effects,
          JSON.stringify({ schema: 1, jobId: id, pid: worker.pid + 1, phase: "clean" }),
        ),
      ),
      await setup((id) => preparationLifecycle(base, id).effects(worker.pid, "native-effects")),
      await setup(async (id, effects) => {
        await NodeFSP.unlink(effects);
        await NodeFSP.symlink(lifecycleFile(base, id), effects);
      }),
      await setup((id, effects) => NodeFSP.link(effects, lifecycleFile(base, id, "unrecognized"))),
      await setup((id) =>
        NodeFSP.writeFile(lifecycleFile(base, id) + ".recovery-unknown.partial", "proof"),
      ),
      await setup((id) => NodeFSP.writeFile(lockFile(base, id), "unknown")),
      await setup((id) =>
        NodeFSP.mkdir(NodePath.join(base, "runtime", "jones-preparation", "jobs", id), {
          recursive: true,
          mode: 0o700,
        }),
      ),
    ];
    const keepJob = NodeCrypto.randomUUID();
    const unknown = NodeCrypto.randomUUID();
    const result = await compactReleasedJobs({
      baseDir: base,
      released: [...ids, unknown],
      keepJob,
    });
    expect(result.compacted).toBe(0);
    expect(await releasedLedgerContains(base, unknown)).toBe(false);
    for (const id of ids) {
      expect(await exists(lifecycleFile(base, id))).toBe(true);
      expect(await exists(lifecycleFile(base, id, "effects.json"))).toBe(true);
      expect(await exists(lockFile(base, id))).toBe(true);
    }
  }));

it("serializes ledger writers and never overwrites unknown partials", async () =>
  fixture(async (base) => {
    const first = await releasedJob(base);
    const second = await releasedJob(base);
    const partial = releasedLedgerPath(base) + ".partial";
    await NodeFSP.writeFile(partial, "interrupted");
    const keepJob = NodeCrypto.randomUUID();
    const compact = (released: string[]) =>
      compactReleasedJobs({ baseDir: base, released, keepJob });
    const concurrent = await Promise.all([compact([first]), compact([second])]);
    expect(concurrent.filter((result) => result.compacted === 1)).toHaveLength(1);
    expect(concurrent.filter((result) => result.retained === 1)).toHaveLength(1);
    expect(await compact([first, second])).toMatchObject({ compacted: 1, failed: 0 });
    expect([...(await readReleasedLedger(base))].sort()).toEqual([first, second].sort());
    expect(await NodeFSP.readFile(partial, "utf8")).toBe("interrupted");
    for (const id of [first, second])
      await expect(preparationLifecycle(base, id).reserve("verify")).rejects.toThrow(
        "already released",
      );
  }));

it("requires the directory sync even on a retry after visible ledger publication", async () =>
  fixture(async (base) => {
    const id = await releasedJob(base);
    const keepJob = NodeCrypto.randomUUID();
    const ledger = releasedLedgerPath(base);
    const compact = () => compactReleasedJobs({ baseDir: base, released: [id], keepJob });
    const open = NodeFSP.open;
    const fault = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === NodePath.dirname(ledger))
        handle.sync = async () => {
          throw new Error("synthetic sync failure");
        };
      return handle;
    });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await compact()).toMatchObject({ compacted: 0, failed: 1 });
        expect(await exists(ledger)).toBe(true);
        expect(await exists(lifecycleFile(base, id))).toBe(true);
        expect(await exists(lifecycleFile(base, id, "effects.json"))).toBe(true);
        expect(await exists(lockFile(base, id))).toBe(true);
      }
    } finally {
      fault.mockRestore();
    }
    expect(await compact()).toMatchObject({ compacted: 1, failed: 0 });
    await expect(preparationLifecycle(base, id).reserve("verify")).rejects.toThrow(
      "already released",
    );
  }));

it("keeps a replacement effects file even when the release was already ledgered", async () =>
  fixture(async (base) => {
    const id = await releasedJob(base);
    const ledger = releasedLedgerPath(base);
    const effects = lifecycleFile(base, id, "effects.json");
    const rename = NodeFSP.rename;
    const fault = vi.spyOn(NodeFSP, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (to === ledger) {
        await rename(effects, effects + ".saved");
        await NodeFSP.writeFile(effects, "new evidence", { mode: 0o600 });
      }
    });
    try {
      expect(
        await compactReleasedJobs({
          baseDir: base,
          released: [id],
          keepJob: NodeCrypto.randomUUID(),
        }),
      ).toEqual({ compacted: 0, retained: 1, failed: 0 });
    } finally {
      fault.mockRestore();
    }
    expect(await NodeFSP.readFile(effects, "utf8")).toBe("new evidence");
    expect(await exists(lifecycleFile(base, id))).toBe(true);
    expect(await exists(lockFile(base, id))).toBe(true);
  }));
