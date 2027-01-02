// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Completion ordering uses explicit synthetic file mtimes.
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { aroundEach, describe, expect, it } from "vite-plus/test";
import { withQualifiedRuntimeLock } from "../../cloud/qualifiedRuntime.ts";
import { ADOPTION_RECEIPT } from "../../hostService/adoption.ts";
import {
  listStageReservations,
  privateStagePath,
  reserveStageStorage,
  stageOwnerLock,
} from "../../cloud/stageStorage.ts";
import {
  retainStagedSelection,
  retireStaleStagedSelections,
  selectionPath,
} from "../stagedSelection.ts";
import { PREPARATION_LIMITS, preparationJobLock, preparationJobsDirectory } from "./protocol.ts";
import { describeFullStageSlots } from "./stageSlots.ts";
import {
  decodeMountInventory,
  RETAINED_COMPLETED_STAGES,
  sweepPreparationLeftovers,
} from "./sweep.ts";
import type { StagedQualifiedRuntime } from "../../cloud/qualifiedRuntime.ts";
import {
  BASELINE,
  VERSION,
  makePreparationHome,
  stageFixtureRuntime,
  type PreparationHome,
} from "./Preparation.testkit.ts";
import { readReleasedLedger, releasedLedgerPath } from "./releasedLedger.ts";
import { preparationLifecycle, readTerminalRelease } from "./lifecycle.ts";

const testHomes = new NodeAsyncHooks.AsyncLocalStorage<PreparationHome[]>();
aroundEach(async (runTest) => {
  const localHomes: PreparationHome[] = [];
  try {
    await testHomes.run(localHomes, runTest);
  } finally {
    await Promise.allSettled(localHomes.splice(0).map((h) => h.remove()));
  }
});
async function home(): Promise<PreparationHome> {
  const created = await makePreparationHome();
  testHomes.getStore()!.push(created);
  return created;
}
const exists = (path: string) =>
  NodeFSP.lstat(path).then(
    () => true,
    () => false,
  );
async function file(path: string, content = "fixture"): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(path, content, { mode: 0o600 });
}
/** An Actions download attempt, optionally published by a completion index at `published`. */
async function attempt(
  cacheRoot: string,
  name: string,
  handle: string,
  published?: { readonly at: Date } | { readonly unreadable: true },
): Promise<string> {
  const directory = NodePath.join(cacheRoot, "attempts", name, handle);
  await file(NodePath.join(directory, "github-artifact.zip"));
  const index = NodePath.join(cacheRoot, "completed", `${handle}.json`);
  if (published !== undefined && "unreadable" in published) await file(index, "{");
  else if (published !== undefined) {
    await file(index, JSON.stringify({ schema: 1, handle, directory }));
    await NodeFSP.utimes(index, published.at, published.at);
  }
  return NodePath.dirname(directory);
}

async function recordAllocation(
  fixture: PreparationHome,
  handle: string,
  version: string,
  mode: "private" | "legacy" = "private",
) {
  const scratch = NodePath.join(preparationJobsDirectory(fixture.base), handle);
  await NodeFSP.mkdir(scratch, { recursive: true, mode: 0o700 });
  await file(
    NodePath.join(fixture.base, "runtime", "jones-preparation", "lifecycle", `${handle}.json`),
    JSON.stringify({
      schema: 1,
      jobId: handle,
      kind: "stage",
      state: "released",
      worker: { pid: 54321, processGroup: 54321 },
    }),
  );
  await withQualifiedRuntimeLock(fixture.base, "qualified-runtime-lock", () =>
    reserveStageStorage(fixture.base, fixture.cacheRoot, 1, { handle, version, mode }, scratch),
  );
}

async function recordService(fixture: PreparationHome) {
  await file(
    NodePath.join(fixture.base, "runtime", "service-state.json"),
    JSON.stringify({ protocol: 4, activeVersion: BASELINE }),
  );
}

/** A private stage the launcher accepted and promoted into the shared version cache. */
async function publishedTrial(
  fixture: PreparationHome,
  template: StagedQualifiedRuntime,
  version: string,
): Promise<StagedQualifiedRuntime> {
  const stage = {
    ...template,
    stagedHandle: NodeCrypto.randomUUID(),
    receipt: { ...template.receipt, version },
    privateStage: true as const,
  };
  await recordAllocation(fixture, stage.stagedHandle, version);
  await file(
    NodePath.join(fixture.base, "runtime", "staged-updates", `${stage.stagedHandle}.json`),
    JSON.stringify(stage),
  );
  await file(NodePath.join(fixture.base, "runtime", "versions", version, "t3"));
  return stage;
}

async function recordUpdate(
  fixture: PreparationHome,
  stage: StagedQualifiedRuntime,
  status: "committed" | "rolled-back",
  activeVersion = status === "committed" ? stage.receipt.version : BASELINE,
) {
  await file(
    NodePath.join(fixture.base, "runtime", "service-state.json"),
    JSON.stringify({
      protocol: 4,
      activeVersion,
      update: {
        id: NodeCrypto.randomUUID(),
        fromVersion: BASELINE,
        targetVersion: stage.receipt.version,
        qualified: stage,
        status,
      },
    }),
  );
}

function sweepStorage(fixture: PreparationHome) {
  return sweepPreparationLeftovers({
    baseDir: fixture.base,
    cacheRoot: fixture.cacheRoot,
    keepJob: NodeCrypto.randomUUID(),
  });
}

describe.concurrent("preparation sweep", () => {
  it("compacts thousands of released records once but locks unknown, unreaped and never-started history", async () => {
    const fixture = await home();
    const directory = NodePath.join(fixture.base, "runtime", "jones-preparation", "lifecycle");
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    for (let batch = 0; batch < 8; batch++)
      await Promise.all(
        Array.from({ length: 250 }, (_, i) => {
          const id = `00000000-0000-4000-8000-${String(batch * 250 + i).padStart(12, "0")}`;
          return NodeFSP.writeFile(
            NodePath.join(directory, `${id}.json`),
            JSON.stringify({
              schema: 1,
              jobId: id,
              kind: "stage",
              state: "released",
              worker: { pid: 54321, processGroup: 54321 },
            }),
            { mode: 0o600 },
          );
        }),
      );
    const unknown = "11111111-1111-4111-8111-111111111111";
    const unreaped = "22222222-2222-4222-8222-222222222222";
    const reserved = "33333333-3333-4333-8333-333333333333";
    await file(NodePath.join(directory, `${unknown}.json`), "{");
    const launch = await preparationLifecycle(fixture.base, unreaped).reserve("stage");
    await launch.started({ pid: process.pid, processGroup: process.pid });
    await preparationLifecycle(fixture.base, reserved).reserve("stage");
    const scratch = NodePath.join(fixture.base, "runtime", "versions", ".jones-stage-held");
    await file(NodePath.join(scratch, "payload", "t3"));
    await withQualifiedRuntimeLock(fixture.base, preparationJobLock(reserved), async () => {
      const result = await sweepPreparationLeftovers({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        keepJob: NodeCrypto.randomUUID(),
      });
      // Released records are compacted into the ledger; the unresolved ones hold scratch.
      expect(result).toMatchObject({ removed: 0, retained: 0, failed: 0 });
      expect(await exists(scratch)).toBe(true);
    });
    expect((await NodeFSP.readdir(directory)).toSorted()).toEqual(
      [unknown, unreaped, reserved].map((id) => `${id}.json`).toSorted(),
    );
    expect(
      (await NodeFSP.readdir(NodePath.join(fixture.base, "runtime", "jones-preparation")))
        .filter((name) => name.startsWith("job-owner-"))
        .toSorted(),
    ).toEqual(
      [unknown, unreaped, reserved]
        .map((id) => `${NodePath.basename(preparationJobLock(id))}.sqlite`)
        .toSorted(),
    );
    // Both the sealed page and the current head remain authoritative on a fresh read.
    const ledger = await readReleasedLedger(fixture.base);
    expect(ledger.size).toBe(2000);
    for (const index of [0, 1999]) {
      const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
      expect(ledger.has(id)).toBe(true);
      expect(await readTerminalRelease(fixture.base, id)).toBe(true);
      await expect(preparationLifecycle(fixture.base, id).reserve("stage")).rejects.toThrow(
        "already released",
      );
    }
    const head = releasedLedgerPath(fixture.base);
    const { previous } = JSON.parse(await NodeFSP.readFile(head, "utf8"));
    expect(previous).toMatch(/^[a-f0-9]{64}$/);
    await NodeFSP.unlink(head + "." + previous);
    await expect(
      preparationLifecycle(fixture.base, NodeCrypto.randomUUID()).reserve("stage"),
    ).rejects.toThrow("malformed");
  });

  it("refuses a writable jobs parent before deleting any job scratch", async () => {
    const fixture = await home();
    const id = NodeCrypto.randomUUID();
    const jobs = preparationJobsDirectory(fixture.base);
    const scratch = NodePath.join(jobs, id, "request.json");
    await file(scratch);
    await preparationLifecycle(fixture.base, id).reserve("stage");
    await NodeFSP.chmod(jobs, 0o770);
    await expect(sweepStorage(fixture)).rejects.toThrow("Unsafe preparation history directory");
    expect(await NodeFSP.readFile(scratch, "utf8")).toBe("fixture");
  });

  it("keeps writable or substituted job scratch under a private jobs parent", async () => {
    const fixture = await home();
    const jobs = preparationJobsDirectory(fixture.base);
    const unsafe = NodeCrypto.randomUUID();
    const alias = NodeCrypto.randomUUID();
    await file(NodePath.join(jobs, unsafe, "request.json"));
    await NodeFSP.chmod(NodePath.join(jobs, unsafe), 0o770);
    await NodeFSP.symlink(unsafe, NodePath.join(jobs, alias));
    for (const id of [unsafe, alias]) await preparationLifecycle(fixture.base, id).reserve("stage");
    expect((await sweepStorage(fixture)).removed).toBe(0);
    expect((await NodeFSP.lstat(NodePath.join(jobs, alias))).isSymbolicLink()).toBe(true);
    expect(await exists(NodePath.join(jobs, unsafe, "request.json"))).toBe(true);
  });

  it("keeps job and shared scratch when native effects contradict a released launch", async () => {
    const fixture = await home();
    const id = NodeCrypto.randomUUID();
    await recordService(fixture);
    await recordAllocation(fixture, id, VERSION);
    const runtime = NodePath.join(fixture.base, "runtime");
    const request = NodePath.join(preparationJobsDirectory(fixture.base), id, "request.json");
    const copy = NodePath.join(runtime, "versions", ".jones-stage-held", "t3");
    const mount = NodePath.join(runtime, ".jones-dmg-mount-held", "volume");
    await file(request);
    await file(copy);
    await NodeFSP.mkdir(mount, { recursive: true, mode: 0o700 });
    const lifecycle = preparationLifecycle(fixture.base, id);
    await lifecycle.effects(54321, "native-effects");
    const sweep = () =>
      sweepPreparationLeftovers({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        keepJob: NodeCrypto.randomUUID(),
        mountInventory: async () => [],
      });
    for (const conflict of ["native", "wrong-worker", "partial"]) {
      if (conflict === "wrong-worker") await lifecycle.effects(54322, "clean");
      if (conflict === "partial") {
        await lifecycle.effects(54321, "clean");
        await file(
          NodePath.join(runtime, "jones-preparation", "lifecycle", id + ".effects.json.partial"),
        );
      }
      expect(await sweep()).toMatchObject({ removed: 0, retainedJobIds: [id] });
      expect(await readTerminalRelease(fixture.base, id)).toBe(false);
      expect(await lifecycle.release()).toBe("unknown");
      for (const path of [request, copy, mount]) expect(await exists(path)).toBe(true);
      expect(await listStageReservations(fixture.base)).toHaveLength(1);
    }
  });

  it("keeps empty mount and extraction paths after the adoption lock owner exits", async () => {
    const fixture = await home();
    const runtime = NodePath.join(fixture.base, "runtime");
    const receipt = NodePath.join(runtime, ADOPTION_RECEIPT);
    const volume = NodePath.join(runtime, ".jones-dmg-mount-adoption", "volume");
    const extract = NodePath.join(runtime, ".jones-extract-adoption");
    const sweep = () =>
      sweepPreparationLeftovers({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        keepJob: NodeCrypto.randomUUID(),
        mountInventory: async () => [],
      });
    await withQualifiedRuntimeLock(fixture.base, "qualified-runtime-lock", async () => {
      await file(receipt, JSON.stringify({ schema: 1, status: "pending", baseDir: fixture.base }));
      await NodeFSP.mkdir(volume, { recursive: true, mode: 0o700 });
      await NodeFSP.mkdir(extract, { mode: 0o700 });
    });
    const applied = { schema: 1, status: "applied", baseDir: fixture.base, processId: 54321 };
    for (const state of [undefined, "{", JSON.stringify({ ...applied, baseDir: "/other" })]) {
      if (state !== undefined) await file(receipt, state);
      expect(await sweep()).toMatchObject({ removed: 0, retained: 2 });
      expect(await exists(volume)).toBe(true);
      expect(await exists(extract)).toBe(true);
    }
    await file(receipt, JSON.stringify(applied));
    await file(receipt + ".write-incomplete");
    expect(await sweep()).toMatchObject({ removed: 0, retained: 2 });
    await NodeFSP.unlink(receipt + ".write-incomplete");
    expect(await sweep()).toMatchObject({ removed: 2, failed: 0 });
  });

  it("keeps the ready stage and reuses the incoming slot across ten superseded preparations", async () => {
    const fixture = await home();
    await recordService(fixture);
    const legacy = await stageFixtureRuntime(fixture);
    const selected = {
      ...legacy,
      stagedHandle: NodeCrypto.randomUUID(),
      privateStage: true as const,
    };
    await recordAllocation(fixture, selected.stagedHandle, selected.receipt.version);
    const ready = privateStagePath(fixture.base, selected.stagedHandle);
    await file(NodePath.join(ready, "t3"));
    await retainStagedSelection(selected);

    for (let index = 0; index < 10; index++) {
      const handle = NodeCrypto.randomUUID();
      await recordAllocation(fixture, handle, `0.0.0-preview.20261002.${200 + index}`);
      const incoming = privateStagePath(fixture.base, handle);
      await file(NodePath.join(incoming, "t3"));
      expect(await listStageReservations(fixture.base)).toHaveLength(2);
      await expect(recordAllocation(fixture, NodeCrypto.randomUUID(), BASELINE)).rejects.toThrow(
        /Both server update slots are in use/,
      );
      await withQualifiedRuntimeLock(fixture.base, stageOwnerLock(handle), async () => {
        await sweepStorage(fixture);
        expect(await exists(incoming)).toBe(true);
      });
      await sweepStorage(fixture);
      expect(await exists(incoming)).toBe(false);
      expect(await exists(ready)).toBe(true);
    }
    await NodeFSP.unlink(selectionPath(selected.binding));
    await sweepStorage(fixture);
    expect(await listStageReservations(fixture.base)).toEqual([]);
    expect(await exists(ready)).toBe(false);
    expect(
      await exists(NodePath.join(fixture.base, "runtime", "versions", legacy.receipt.version)),
    ).toBe(true);
  });

  it("holds storage on an unknown allocation identity or selection record", async () => {
    const fixture = await home();
    await recordService(fixture);
    const handle = NodeCrypto.randomUUID();
    await recordAllocation(fixture, handle, BASELINE);
    const payload = privateStagePath(fixture.base, handle);
    await file(NodePath.join(payload, "t3"));
    const unknown = NodePath.join(
      fixture.base,
      "runtime",
      "jones-updates",
      "selections",
      "unknown",
    );
    await file(unknown);
    expect((await sweepStorage(fixture)).failed).toBe(1);
    expect(await exists(payload)).toBe(true);
    await NodeFSP.unlink(unknown);
    const allocation = NodePath.dirname(payload);
    await NodeFSP.rename(allocation, NodePath.join(fixture.root, "displaced-allocation"));
    await file(NodePath.join(payload, "foreign"));
    expect((await sweepStorage(fixture)).failed).toBe(1);
    expect(await exists(NodePath.join(payload, "foreign"))).toBe(true);
    await expect(recordAllocation(fixture, NodeCrypto.randomUUID(), BASELINE)).rejects.toThrow(
      /changed/,
    );
  });

  it("charges a failed published trial until a later update settles, keeping its shared copy", async () => {
    const fixture = await home();
    const failed = await publishedTrial(fixture, await stageFixtureRuntime(fixture), VERSION);
    await recordUpdate(fixture, failed, "rolled-back");
    await retainStagedSelection(failed); // An install never removes the pointer it selected.
    await sweepStorage(fixture);
    expect(await listStageReservations(fixture.base)).toHaveLength(1);

    const next = await publishedTrial(fixture, failed, "0.0.0-preview.20261002.102");
    await recordUpdate(fixture, next, "committed");
    await sweepStorage(fixture);
    expect(await listStageReservations(fixture.base)).toEqual([]);
    expect(await exists(NodePath.join(fixture.base, "runtime", "versions", VERSION))).toBe(true);
    expect(await exists(selectionPath(failed.binding))).toBe(true);
  });

  it("frees slots after two rolled-back builds so downloads resume", async () => {
    const fixture = await home();
    const first = await publishedTrial(fixture, await stageFixtureRuntime(fixture), VERSION);
    await recordUpdate(fixture, first, "rolled-back");
    const second = await publishedTrial(fixture, first, "0.0.0-preview.20261002.102");
    await recordUpdate(fixture, second, "rolled-back");
    await retainStagedSelection(second); // The current pointer still selects the latest trial.
    await sweepStorage(fixture);
    // The selected failed trial stays charged; the one it superseded is released.
    expect((await listStageReservations(fixture.base)).map((entry) => entry.handle)).toEqual([
      second.stagedHandle,
    ]);
    await NodeFSP.unlink(selectionPath(second.binding));

    const fix = await publishedTrial(fixture, first, "0.0.0-preview.20261002.103");
    await recordUpdate(fixture, fix, "committed");
    await sweepStorage(fixture);
    expect(await listStageReservations(fixture.base)).toEqual([]);
    await recordAllocation(fixture, NodeCrypto.randomUUID(), "0.0.0-preview.20261002.104");
    await recordAllocation(fixture, NodeCrypto.randomUUID(), "0.0.0-preview.20261002.105");
    expect(await listStageReservations(fixture.base)).toHaveLength(2);
  });

  it("releases an unselected rolled-back build while a downloaded build waits to install", async () => {
    const fixture = await home();
    const legacy = await stageFixtureRuntime(fixture);
    const failed = await publishedTrial(fixture, legacy, VERSION);
    await recordUpdate(fixture, failed, "rolled-back");
    // The next download replaced the failed trial's pointer.
    const ready = {
      ...legacy,
      stagedHandle: NodeCrypto.randomUUID(),
      receipt: { ...legacy.receipt, version: "0.0.0-preview.20261002.102" },
      privateStage: true as const,
    };
    await recordAllocation(fixture, ready.stagedHandle, ready.receipt.version);
    await file(NodePath.join(privateStagePath(fixture.base, ready.stagedHandle), "t3"));
    await retainStagedSelection(ready);
    await sweepStorage(fixture);
    expect(await listStageReservations(fixture.base)).toMatchObject([
      { handle: ready.stagedHandle },
    ]);
    expect(await exists(NodePath.join(fixture.base, "runtime", "versions", VERSION))).toBe(true);
    await recordAllocation(fixture, NodeCrypto.randomUUID(), "0.0.0-preview.20261002.103");
  });

  it("refuses to retire a stale pointer that changed to another stage", async () => {
    const fixture = await home();
    const legacy = await stageFixtureRuntime(fixture);
    const other = { ...legacy, stagedHandle: NodeCrypto.randomUUID(), privateStage: true as const };
    await retainStagedSelection(other);
    const path = selectionPath(other.binding);
    await expect(retireStaleStagedSelections(NodeCrypto.randomUUID(), [path])).rejects.toThrow(
      /changed during cleanup/,
    );
    expect(await exists(path)).toBe(true);
  });

  it("keeps a stage held by a replacement intent from an earlier version", async () => {
    const fixture = await home();
    await recordService(fixture);
    const legacy = await stageFixtureRuntime(fixture);
    const [previous, next] = [0, 1].map(() => ({
      ...legacy,
      stagedHandle: NodeCrypto.randomUUID(),
      privateStage: true as const,
    }));
    for (const stage of [previous!, next!]) {
      await recordAllocation(fixture, stage.stagedHandle, stage.receipt.version);
      await file(NodePath.join(privateStagePath(fixture.base, stage.stagedHandle), "t3"));
    }
    await file(
      `${selectionPath(legacy.binding)}.replacement`,
      JSON.stringify({ schema: 1, operationId: NodeCrypto.randomUUID(), previous, next }),
    );
    await file(
      NodePath.join(fixture.base, "runtime", "service-state.json"),
      JSON.stringify({ protocol: 4, activeVersion: "0.0.0-preview.20261002.150" }),
    );
    const result = await sweepStorage(fixture);
    expect(result.failed).toBe(0);
    expect(await listStageReservations(fixture.base)).toHaveLength(2);
    expect(await exists(privateStagePath(fixture.base, next!.stagedHandle))).toBe(true);
  });

  it.each([
    ["active", VERSION, BASELINE, VERSION],
    [
      "the committed rollback target",
      "0.0.0-preview.20261002.103",
      VERSION,
      "0.0.0-preview.20261002.103",
    ],
  ])(
    "keeps a failed trial charged while its version is %s",
    async (_case, activeVersion, fromVersion, targetVersion) => {
      const fixture = await home();
      const failed = await publishedTrial(fixture, await stageFixtureRuntime(fixture), VERSION);
      // A later install outside this stage's handle settled with the failed version runnable.
      await file(
        NodePath.join(fixture.base, "runtime", "service-state.json"),
        JSON.stringify({
          protocol: 4,
          activeVersion,
          update: { id: NodeCrypto.randomUUID(), fromVersion, targetVersion, status: "committed" },
        }),
      );
      const result = await sweepStorage(fixture);
      expect(result.failed).toBe(0);
      expect(await listStageReservations(fixture.base)).toMatchObject([
        { handle: failed.stagedHandle },
      ]);
    },
  );

  it("does not let a pointer for a superseded binding hold its private stage", async () => {
    const fixture = await home();
    await recordService(fixture);
    const legacy = await stageFixtureRuntime(fixture);
    const held = { ...legacy, stagedHandle: NodeCrypto.randomUUID(), privateStage: true as const };
    await recordAllocation(fixture, held.stagedHandle, held.receipt.version);
    const payload = privateStagePath(fixture.base, held.stagedHandle);
    await file(NodePath.join(payload, "t3"));
    await retainStagedSelection(held);
    await sweepStorage(fixture);
    expect(await listStageReservations(fixture.base)).toHaveLength(1);

    // The active version changed without this host's update flow retiring the pointer.
    await file(
      NodePath.join(fixture.base, "runtime", "service-state.json"),
      JSON.stringify({ protocol: 4, activeVersion: "0.0.0-preview.20261002.150" }),
    );
    await sweepStorage(fixture);
    expect(await listStageReservations(fixture.base)).toEqual([]);
    expect(await exists(payload)).toBe(false);
    expect(await exists(selectionPath(held.binding))).toBe(false);
  });

  const legacyVersions = ["0.0.0-preview.20261002.201", "0.0.0-preview.20261002.202"] as const;
  /** Two finished downloads for an older launcher, unpacked straight into the shared cache. */
  async function legacyDownloads(fixture: PreparationHome) {
    for (const version of legacyVersions) {
      await recordAllocation(fixture, NodeCrypto.randomUUID(), version, "legacy");
      await file(NodePath.join(fixture.base, "runtime", "versions", version, "t3"));
    }
  }
  const legacyStage = (template: StagedQualifiedRuntime, version: string) => ({
    ...template,
    stagedHandle: NodeCrypto.randomUUID(),
    receipt: { ...template.receipt, version },
  });
  const chargedVersions = async (fixture: PreparationHome) =>
    (await listStageReservations(fixture.base)).map((entry) => entry.version).sort();
  /** What a third download is told while both slots are taken. */
  const refusal = async (fixture: PreparationHome) => {
    const text = await describeFullStageSlots(
      fixture.base,
      await listStageReservations(fixture.base),
    );
    // A longer failure is cut off before it reaches Install Status.
    expect(text.length).toBeLessThanOrEqual(PREPARATION_LIMITS.messageChars);
    return text;
  };

  it("frees two abandoned legacy slots without touching their shared copies", async () => {
    const fixture = await home();
    await recordService(fixture);
    await legacyDownloads(fixture);
    await expect(
      recordAllocation(fixture, NodeCrypto.randomUUID(), BASELINE, "legacy"),
    ).rejects.toThrow(/Both server update slots are in use/);
    expect(await refusal(fixture)).toContain(
      "No build is ready to install. Try the download again",
    );
    await sweepStorage(fixture);
    expect(await listStageReservations(fixture.base)).toEqual([]);
    for (const version of legacyVersions)
      expect(await exists(NodePath.join(fixture.base, "runtime", "versions", version, "t3"))).toBe(
        true,
      );
    await recordAllocation(fixture, NodeCrypto.randomUUID(), BASELINE, "legacy");
  });

  it("keeps a ready legacy slot, names that build, and frees only the abandoned one", async () => {
    const fixture = await home();
    await recordService(fixture);
    await legacyDownloads(fixture);
    const ready = legacyStage(await stageFixtureRuntime(fixture), legacyVersions[0]);
    await retainStagedSelection(ready);
    expect(await refusal(fixture)).toContain(`Install build ${legacyVersions[0]} to free a slot.`);
    await sweepStorage(fixture);
    expect(await chargedVersions(fixture)).toEqual([legacyVersions[0]]);
  });

  it("keeps both legacy sides of an interrupted replacement", async () => {
    const fixture = await home();
    await recordService(fixture);
    await legacyDownloads(fixture);
    const template = await stageFixtureRuntime(fixture);
    await file(
      `${selectionPath(template.binding)}.replacement`,
      JSON.stringify({
        schema: 1,
        operationId: NodeCrypto.randomUUID(),
        previous: legacyStage(template, legacyVersions[0]),
        next: legacyStage(template, legacyVersions[1]),
      }),
    );
    await sweepStorage(fixture);
    expect(await chargedVersions(fixture)).toEqual([...legacyVersions]);
  });

  it("keeps legacy slots during an install and when the evidence cannot be read", async () => {
    const fixture = await home();
    await legacyDownloads(fixture);
    const template = await stageFixtureRuntime(fixture);
    const state = NodePath.join(fixture.base, "runtime", "service-state.json");
    await file(
      state,
      JSON.stringify({
        protocol: 4,
        activeVersion: BASELINE,
        update: {
          id: NodeCrypto.randomUUID(),
          fromVersion: BASELINE,
          targetVersion: legacyVersions[0],
          dbPath: fixture.dbPath,
          status: "pending",
          phase: "accepted",
          qualified: legacyStage(template, legacyVersions[0]),
        },
      }),
    );
    await sweepStorage(fixture);
    expect(await chargedVersions(fixture)).toEqual([...legacyVersions]);
    expect(await refusal(fixture)).not.toContain("Install build");

    await file(state, "{");
    await sweepStorage(fixture);
    expect(await chargedVersions(fixture)).toEqual([...legacyVersions]);
    const unknown = await refusal(fixture);
    expect(unknown).toContain("could not be checked");
    expect(unknown).toContain("No build is ready to install, so installing cannot free a slot.");

    await recordService(fixture);
    await file(
      NodePath.join(fixture.base, "runtime", "jones-updates", "selections", "unknown"),
      "{}",
    );
    expect((await sweepStorage(fixture)).failed).toBe(2);
    expect(await chargedVersions(fixture)).toEqual([...legacyVersions]);
  });

  it("keeps a legacy slot whose download has not been proved stopped", async () => {
    const fixture = await home();
    await recordService(fixture);
    await legacyDownloads(fixture);
    const [held] = await listStageReservations(fixture.base);
    await NodeFSP.rm(
      NodePath.join(
        fixture.base,
        "runtime",
        "jones-preparation",
        "lifecycle",
        `${held!.handle}.json`,
      ),
    );
    expect(await refusal(fixture)).toContain("has not been confirmed stopped");
    await sweepStorage(fixture);
    expect(await chargedVersions(fixture)).toContain(held!.version);
  });

  it("keeps the legacy build an undone or committed update can still return to", async () => {
    const fixture = await home();
    await legacyDownloads(fixture);
    const [first, second] = legacyVersions;
    const template = await stageFixtureRuntime(fixture);
    const undone = legacyStage(template, second);
    await recordUpdate(fixture, undone, "rolled-back");
    await retainStagedSelection(undone);
    const text = await refusal(fixture);
    expect(text).toContain(`Build ${second} was installed and then undone`);
    expect(text).not.toContain("Install build");
    await sweepStorage(fixture);
    expect(await chargedVersions(fixture)).toEqual([second]);

    await recordAllocation(fixture, NodeCrypto.randomUUID(), first, "legacy");
    await file(
      NodePath.join(fixture.base, "runtime", "service-state.json"),
      JSON.stringify({
        protocol: 4,
        activeVersion: second,
        update: {
          id: NodeCrypto.randomUUID(),
          fromVersion: first,
          targetVersion: second,
          status: "committed",
        },
      }),
    );
    await sweepStorage(fixture);
    expect(await chargedVersions(fixture)).toEqual([first]);
  });

  it("never treats a never-started record as immutable even without remaining job scratch", async () => {
    const fixture = await home();
    const id = NodeCrypto.randomUUID();
    const launch = await preparationLifecycle(fixture.base, id).reserve("stage");
    const scratch = NodePath.join(fixture.base, "runtime", "versions", ".jones-stage-reserved");
    await file(NodePath.join(scratch, "payload", "t3"));
    const sweep = () =>
      sweepPreparationLeftovers({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        keepJob: NodeCrypto.randomUUID(),
      });
    await withQualifiedRuntimeLock(fixture.base, preparationJobLock(id), async () => {
      await sweep();
      expect(await exists(scratch)).toBe(true);
      await launch.spawning();
    });
    await sweep(); // Missing spawn identity must be re-read as unknown, never cached as safe.
    expect(await exists(scratch)).toBe(true);
  });

  it("removes only leftovers whose owner is gone", async () => {
    const fixture = await home();
    const jobs = preparationJobsDirectory(fixture.base);
    const [keep, dead, live] = [
      NodeCrypto.randomUUID(),
      NodeCrypto.randomUUID(),
      NodeCrypto.randomUUID(),
    ];
    for (const id of [keep, dead, live])
      await file(NodePath.join(jobs, id, "tmp", ".jones-extract-1", "payload", "t3"));
    for (const id of [dead, live]) await preparationLifecycle(fixture.base, id).reserve("stage");
    await NodeFSP.mkdir(NodePath.join(jobs, "not-a-job"));
    await NodeFSP.mkdir(fixture.cacheRoot, { recursive: true });
    const cacheRoot = await NodeFSP.realpath(fixture.cacheRoot);
    const selected = await attempt(cacheRoot, "stage-selected", "1".repeat(64), {
      at: new Date("2026-01-01T00:00:00.000Z"),
    });
    const unselected = await attempt(cacheRoot, "stage-unselected", "2".repeat(64));
    const unreadable = await attempt(cacheRoot, "stage-unreadable", "3".repeat(64), {
      unreadable: true,
    });
    await NodeFSP.mkdir(NodePath.join(cacheRoot, "attempts", "unknown"));
    const runtime = NodePath.join(fixture.base, "runtime");
    await file(NodePath.join(runtime, "versions", ".jones-stage-1", "payload", "t3"));
    await NodeFSP.mkdir(NodePath.join(runtime, ".jones-dmg-mount-1"));
    await NodeFSP.mkdir(NodePath.join(runtime, ".jones-extract-1"));

    const sweep = await withQualifiedRuntimeLock(fixture.base, preparationJobLock(live), () =>
      sweepPreparationLeftovers({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        keepJob: keep,
      }),
    );

    expect(sweep).toMatchObject({ removed: 1, retained: 2, failed: 0 });
    expect(sweep.removedJobIds).toEqual([dead]);
    expect(sweep.retainedJobIds).toEqual([live]);
    expect(await NodeFSP.readdir(jobs).then((names) => names.sort())).toEqual(
      [keep, live, "not-a-job"].sort(),
    );
    expect(await exists(NodePath.join(jobs, live, "tmp", ".jones-extract-1"))).toBe(true);
    expect(await exists(unselected)).toBe(true);
    expect(await NodeFSP.readdir(NodePath.join(runtime, "versions"))).toContain(".jones-stage-1");
    // Once the owner lock is free, positive never-started evidence permits normal cleanup.
    const released = await sweepPreparationLeftovers({
      baseDir: fixture.base,
      cacheRoot: fixture.cacheRoot,
      keepJob: keep,
      mountInventory: async () => undefined,
    });
    expect(released).toMatchObject({ removed: 3, retained: 6, failed: 0, removedJobIds: [live] });
    expect(await exists(selected)).toBe(true);
    expect(await exists(unreadable)).toBe(true);
    expect(await exists(unselected)).toBe(false);
    expect(await NodeFSP.readdir(NodePath.join(runtime, "versions"))).not.toContain(
      ".jones-stage-1",
    );
    expect(await exists(NodePath.join(runtime, ".jones-dmg-mount-1"))).toBe(true);
    expect(await exists(NodePath.join(runtime, ".jones-extract-1"))).toBe(true);
  });

  it("keeps only the newest completed downloads so failed candidates cannot accumulate", async () => {
    const fixture = await home();
    await NodeFSP.mkdir(fixture.cacheRoot, { recursive: true });
    const cacheRoot = await NodeFSP.realpath(fixture.cacheRoot);
    const day = 24 * 60 * 60 * 1000;
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const legacy = NodePath.join(cacheRoot, "4".repeat(64));
    await file(NodePath.join(legacy, "github-artifact.zip"));
    await file(
      NodePath.join(cacheRoot, "completed", `${"4".repeat(64)}.json`),
      JSON.stringify({ schema: 1, handle: "4".repeat(64), directory: legacy }),
    );
    await NodeFSP.utimes(
      NodePath.join(cacheRoot, "completed", `${"4".repeat(64)}.json`),
      new Date(now - 9 * day),
      new Date(now - 9 * day),
    );
    const oldest = await attempt(cacheRoot, "stage-a", "5".repeat(64), {
      at: new Date(now - 3 * day),
    });
    const older = await attempt(cacheRoot, "stage-b", "6".repeat(64), {
      at: new Date(now - 2 * day),
    });
    const newer = await attempt(cacheRoot, "stage-c", "7".repeat(64), { at: new Date(now - day) });
    const newest = await attempt(cacheRoot, "stage-d", "8".repeat(64), { at: new Date(now) });
    expect(RETAINED_COMPLETED_STAGES).toBe(2);

    const sweep = await sweepPreparationLeftovers({
      baseDir: fixture.base,
      cacheRoot: fixture.cacheRoot,
      keepJob: NodeCrypto.randomUUID(),
    });

    expect(sweep).toMatchObject({ removed: 2, retained: 2, failed: 0 });
    expect(await exists(newest)).toBe(true);
    expect(await exists(newer)).toBe(true);
    expect(await exists(older)).toBe(false);
    expect(await exists(oldest)).toBe(false);
    expect(
      await NodeFSP.readdir(NodePath.join(cacheRoot, "completed")).then((names) => names.sort()),
    ).toEqual([`${"4".repeat(64)}.json`, `${"7".repeat(64)}.json`, `${"8".repeat(64)}.json`]);
    expect(await exists(legacy)).toBe(true);
  });

  it("reclaims empty DMG mount owners and extraction scratch only once detach is proved", async () => {
    const fixture = await home();
    const runtime = NodePath.join(await NodeFSP.realpath(fixture.base), "runtime");
    const owner = (name: string) => NodePath.join(runtime, name);
    await NodeFSP.mkdir(owner(".jones-dmg-mount-detached/volume"), {
      recursive: true,
      mode: 0o700,
    });
    await NodeFSP.mkdir(owner(".jones-dmg-mount-bare"), { recursive: true, mode: 0o700 });
    await NodeFSP.mkdir(owner(".jones-dmg-mount-listed/volume"), { recursive: true, mode: 0o700 });
    await file(owner(".jones-dmg-mount-occupied/volume/Jones Code.app/Contents/Info.plist"));
    await file(owner(".jones-dmg-mount-extra/other"));
    await NodeFSP.mkdir(owner(".jones-dmg-mount-linked"), { recursive: true, mode: 0o700 });
    await NodeFSP.symlink(owner(".jones-dmg-mount-bare"), owner(".jones-dmg-mount-linked/volume"));
    await NodeFSP.mkdir(owner(".jones-extract-empty"), { recursive: true, mode: 0o700 });
    await file(owner(".jones-extract-legacy/Jones Code.app/Contents/Info.plist"));
    await NodeFSP.mkdir(owner(".jones-adoption-1"), { recursive: true, mode: 0o700 });
    const sweep = (mountInventory: () => Promise<ReadonlyArray<string> | undefined>) =>
      sweepPreparationLeftovers({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        keepJob: NodeCrypto.randomUUID(),
        mountInventory,
      });

    // Without a readable attachment inventory, detach is unproved and nothing is reclaimed.
    expect(await sweep(async () => undefined)).toMatchObject({ removed: 0, retained: 8 });
    expect(await sweep(async () => [owner(".jones-dmg-mount-listed/volume")])).toMatchObject({
      removed: 3,
      retained: 5,
      failed: 0,
    });
    expect(
      (await NodeFSP.readdir(runtime)).filter((name) => name.startsWith(".jones-")).sort(),
    ).toEqual(
      [
        ".jones-adoption-1",
        ".jones-dmg-mount-extra",
        ".jones-dmg-mount-linked",
        ".jones-dmg-mount-listed",
        ".jones-dmg-mount-occupied",
        ".jones-extract-legacy",
      ].sort(),
    );
    // A dangling volume link is never followed, even once its target is gone.
    expect(await exists(owner(".jones-dmg-mount-linked/volume"))).toBe(true);
    expect(await exists(owner(".jones-extract-legacy/Jones Code.app/Contents/Info.plist"))).toBe(
      true,
    );
  });

  it("retains detached mount owners while the runtime lock is held", async () => {
    const fixture = await home();
    const runtime = NodePath.join(fixture.base, "runtime");
    await NodeFSP.mkdir(NodePath.join(runtime, ".jones-dmg-mount-1", "volume"), {
      recursive: true,
    });
    const sweep = await withQualifiedRuntimeLock(fixture.base, "qualified-runtime-lock", () =>
      sweepPreparationLeftovers({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        keepJob: NodeCrypto.randomUUID(),
        mountInventory: async () => [],
      }),
    );
    expect(sweep).toMatchObject({ removed: 0, retained: 1, failed: 0 });
    expect(await exists(NodePath.join(runtime, ".jones-dmg-mount-1", "volume"))).toBe(true);
  });

  it("compacts released job evidence, even while another job is unresolved", async () => {
    const fixture = await home();
    const base = await NodeFSP.realpath(fixture.base);
    const releasedIds = [NodeCrypto.randomUUID(), NodeCrypto.randomUUID()];
    await NodeFSP.mkdir(NodePath.join(base, "runtime", "jones-preparation"), {
      recursive: true,
      mode: 0o700,
    });
    for (const id of releasedIds)
      await withQualifiedRuntimeLock(base, preparationJobLock(id), async () => {
        const lifecycle = preparationLifecycle(base, id);
        const launch = await lifecycle.reserve("verify");
        await launch.started({ pid: 54321, processGroup: 54321 });
        await lifecycle.effects(54321, "clean");
        expect(await lifecycle.release(() => true)).toBe("released");
      });
    const unresolved = NodeCrypto.randomUUID();
    const launch = await preparationLifecycle(base, unresolved).reserve("verify");
    await launch.started({ pid: process.pid, processGroup: process.pid });
    const lifecycle = NodePath.join(base, "runtime", "jones-preparation", "lifecycle");

    const sweep = await sweepPreparationLeftovers({
      baseDir: fixture.base,
      cacheRoot: fixture.cacheRoot,
      keepJob: NodeCrypto.randomUUID(),
    });

    expect(sweep).toMatchObject({ removed: 0, failed: 0 });
    expect(await NodeFSP.readdir(lifecycle)).toEqual([`${unresolved}.json`]);
    for (const id of releasedIds) {
      expect(await readTerminalRelease(base, id)).toBe(true);
      expect(await exists(NodePath.join(base, "runtime", `${preparationJobLock(id)}.sqlite`))).toBe(
        false,
      );
    }
  });

  it("retains a killed stage's runtime copy while the runtime lock is held", async () => {
    const fixture = await home();
    const scratch = NodePath.join(fixture.base, "runtime", "versions", ".jones-stage-1");
    await file(NodePath.join(scratch, "payload", "t3"));
    const sweep = await withQualifiedRuntimeLock(fixture.base, "qualified-runtime-lock", () =>
      sweepPreparationLeftovers({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        keepJob: NodeCrypto.randomUUID(),
      }),
    );
    expect(sweep).toMatchObject({ removed: 0, retained: 1, failed: 0 });
    expect(await exists(scratch)).toBe(true);
  });
  it("requires a complete mount inventory and decodes Linux escapes", () => {
    const root = "1 0 8:1 / / rw,relatime shared:2 - ext4 /dev/sda rw\n";
    const mount = "2 1 8:1 /dir /a\\040b\\134c rw - ext4 /dev/sda rw\n";
    expect(decodeMountInventory("linux", root + mount)).toEqual(["/", "/a b\\c"]);
    for (const bad of [
      "",
      mount,
      root.trimEnd(),
      root + "\n",
      root + "short\n",
      root + root,
      root + mount.replace("/a", "relative"),
      root + mount.replace("040", "777"),
      root + mount.replace(" - ", " "),
      root + mount.slice(0, -2),
    ]) {
      expect(decodeMountInventory("linux", bad)).toBeUndefined();
    }

    const disk = { "dev-entry": "/dev/disk8" };
    const volume = { "dev-entry": "/dev/disk8s1", "mount-point": "/fixture/volume" };
    const image = (entities: unknown[]) => ({
      "image-path": "/fixture/a.dmg",
      "system-entities": entities,
    });
    const decode = (images: unknown[]) =>
      decodeMountInventory("darwin", JSON.stringify({ images }));
    expect(decode([])).toEqual([]);
    expect(decode([image([disk, volume])])).toEqual(["/fixture/volume"]);
    for (const bad of [
      null,
      {},
      image([]),
      image([disk]),
      image([null, volume]),
      image([{}, volume]),
      image([volume, volume]),
      image([{ ...volume, "mount-point": "../volume" }]),
      image([{ ...volume, "mount-point": null }]),
    ]) {
      expect(decode([bad])).toBeUndefined();
    }
    expect(decodeMountInventory("darwin", "{")).toBeUndefined();
  });

  it("retains scratch on unknown aliases, symlinked owners, unsafe modes and recovery references", async () => {
    const fixture = await home();
    const runtime = NodePath.join(fixture.base, "runtime");
    const owner = NodePath.join(runtime, ".jones-dmg-mount-protected");
    const volume = NodePath.join(owner, "volume");
    const link = NodePath.join(runtime, ".jones-extract-link");
    const unsafe = NodePath.join(runtime, ".jones-extract-writable");
    await NodeFSP.mkdir(volume, { recursive: true, mode: 0o700 });
    await NodeFSP.symlink(owner, link);
    await NodeFSP.mkdir(unsafe);
    await NodeFSP.chmod(unsafe, 0o777);
    const sweep = (paths: string[]) =>
      sweepPreparationLeftovers({
        baseDir: fixture.base,
        cacheRoot: fixture.cacheRoot,
        keepJob: NodeCrypto.randomUUID(),
        mountInventory: async () => paths,
      });
    for (const paths of [["relative"], [NodePath.join(runtime, "missing")], [link]]) {
      expect(await sweep(paths)).toMatchObject({ removed: 0, retained: 3 });
    }
    await file(
      NodePath.join(runtime, "jones-preparation-recovery", NodeCrypto.randomUUID() + ".json"),
      JSON.stringify({ input: { mountPath: volume } }),
    );
    expect(await sweep([])).toMatchObject({ removed: 0, retained: 3 });
    expect(await exists(volume)).toBe(true);
    expect((await NodeFSP.lstat(link)).isSymbolicLink()).toBe(true);
  });

  it("keeps empty scratch when orphan effects or partial launch evidence have no known owner", async () => {
    const fixture = await home();
    const runtime = NodePath.join(fixture.base, "runtime");
    const owner = NodePath.join(runtime, ".jones-dmg-mount-held");
    await NodeFSP.mkdir(owner, { mode: 0o700 });
    const prefix = NodePath.join(
      runtime,
      "jones-preparation",
      "lifecycle",
      NodeCrypto.randomUUID(),
    );
    for (const suffix of [".effects.json", ".json.partial"]) {
      await file(prefix + suffix, "unknown");
      expect(
        await sweepPreparationLeftovers({
          baseDir: fixture.base,
          cacheRoot: fixture.cacheRoot,
          keepJob: NodeCrypto.randomUUID(),
          mountInventory: async () => [],
        }),
      ).toMatchObject({ removed: 0, retained: 1 });
      expect(await exists(owner)).toBe(true);
      await NodeFSP.unlink(prefix + suffix);
    }
  });
});
