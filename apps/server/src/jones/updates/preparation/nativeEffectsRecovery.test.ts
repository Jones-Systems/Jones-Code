/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { jonesCandidateHandle, type JonesStagedArtifact } from "@t3tools/shared/jones/jonesActions";
import { OwnedScratchCleanupError, withOwnedScratch } from "../../cloud/ownedScratch.ts";
import { extractQualifiedDarwinRuntime } from "../../cloud/qualifiedDarwinRuntime.ts";
import {
  QualifiedRuntimeBlockedError,
  withQualifiedRuntimeLock,
} from "../../cloud/qualifiedRuntime.ts";
import { preparationLifecycle, readTerminalRelease } from "./lifecycle.ts";
import { describePreparationFailure, PREPARATION_LOCK, preparationJobLock } from "./protocol.ts";
import { releasedLedgerContains } from "./releasedLedger.ts";
import { sweepPreparationLeftovers } from "./sweep.ts";
import {
  makePreparationSupervisor,
  type PreparationJoin,
  type PreparationWorkerExit,
} from "./supervisor.ts";
import {
  actionsFixture,
  BASELINE,
  fixtureHost,
  makePreparationHome,
  sourceWorkerCommand,
} from "./Preparation.testkit.ts";
import {
  inspectHeldPreparationCleanup,
  recoverNativeEffects,
  runNativeEffectsRecoveryCommand,
  type NativeEffectsRecoveryDependencies,
  type NativeEffectsRecoveryRequest,
} from "./nativeEffectsRecovery.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof NodeFSP>();
  return {
    ...original,
    lstat: vi.fn(original.lstat),
    readdir: vi.fn(original.readdir),
    rename: vi.fn(original.rename),
  };
});

const jobId = "99999999-9999-4999-8999-999999999999";
const worker = { pid: 54321, processGroup: 54321 };
const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

async function fixture(
  run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>,
  installedSource = "317c4df82c77d06922a6723e318e09b0de20ff99",
) {
  const created = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-native-recovery-"));
  try {
    await run(await setup(await NodeFSP.realpath(created), installedSource));
  } finally {
    await NodeFSP.rm(created, { recursive: true, force: true });
  }
}

async function setup(base: string, installedSource: string) {
  const runtime = NodePath.join(base, "runtime");
  const root = NodePath.join(runtime, "jones-preparation");
  const jobDir = NodePath.join(root, "jobs", jobId);
  const lifecycleDir = NodePath.join(root, "lifecycle");
  const cache = NodePath.join(runtime, "jones-actions");
  const candidate: JonesStagedArtifact["candidate"] = {
    schema: 1,
    repository: "Jones-Systems/Jones-Code",
    source: "1".repeat(40),
    tree: "2".repeat(40),
    installedSource,
    workflow: ".github/workflows/artifact-desktop-mac.yml",
    workflowId: 1,
    runId: 2,
    runAttempt: 1,
    ciRunId: 3,
    artifactId: 4,
    artifactName: "desktop-mac-arm64",
    artifactDigest: hash("archive"),
    artifactBytes: 7,
    expiresAt: "2027-01-01T00:00:00Z",
    version: "0.1.2-preview.20261102.1",
    platform: "darwin",
    architecture: "arm64",
  };
  const handle = jonesCandidateHandle(candidate);
  const stage = NodePath.join(cache, "attempts", "stage-fixture", handle);
  const mountOwner = NodePath.join(runtime, ".jones-dmg-mount-fixture");
  const mount = NodePath.join(mountOwner, "volume");
  for (const path of [jobDir, lifecycleDir, stage, NodePath.join(cache, "completed"), mount])
    await NodeFSP.mkdir(path, { recursive: true, mode: 0o700 });
  const lifecycle = NodePath.join(lifecycleDir, `${jobId}.json`);
  const effects = NodePath.join(lifecycleDir, `${jobId}.effects.json`);
  const payload = NodePath.join(stage, "candidate.dmg");
  const receipt = {
    schema: 1,
    repository: candidate.repository,
    source: candidate.source,
    tree: candidate.tree,
    workflow: candidate.workflow,
    event: "push",
    ref: "refs/heads/main",
    runId: "2",
    runAttempt: "1",
    version: candidate.version,
    platform: "darwin",
    architecture: "arm64",
    artifact: "candidate.dmg",
    sha256: hash("payload"),
  } as const;
  const artifact: JonesStagedArtifact = {
    schema: 1,
    source: "jones-actions",
    channel: "jones-main",
    stagedHandle: handle,
    candidate,
    receipt,
    payloadPath: payload,
  };
  const write = async (path: string, value: unknown) => {
    const bytes = `${JSON.stringify(value)}\n`;
    await NodeFSP.writeFile(path, bytes, { mode: 0o600 });
    return hash(bytes);
  };
  const expected = {
    request: await write(NodePath.join(jobDir, "request.json"), {
      protocol: 1,
      jobId,
      baseDir: base,
      deadlineMs: 1000,
      processGroup: true,
      job: {
        kind: "stage",
        candidate,
        cacheRoot: cache,
        dbPath: NodePath.join(base, "state.sqlite"),
        activeVersion: candidate.version,
        host: { platform: "darwin", architecture: "arm64" },
      },
    }),
    result: await write(NodePath.join(jobDir, "result.json"), {
      protocol: 1,
      jobId,
      ok: false,
      error: {
        name: "QualifiedRuntimeBlockedError",
        reason: "busy",
        message: `DMG mount ownership needs reconciliation at ${mount}; its directory was retained. Staging=mount cleanup=1/inventory failed-detach=none.`,
      },
    }),
    lifecycle: await write(lifecycle, {
      schema: 1,
      jobId,
      kind: "stage",
      state: "started",
      worker,
    }),
    effects: await write(effects, { schema: 1, jobId, pid: worker.pid, phase: "native-effects" }),
    index: await write(NodePath.join(cache, "completed", `${handle}.json`), {
      schema: 1,
      handle,
      directory: stage,
    }),
    receipt: await write(NodePath.join(stage, "jones-actions-stage.json"), artifact),
    payload: receipt.sha256,
    archive: candidate.artifactDigest,
  };
  await NodeFSP.writeFile(payload, "payload", { mode: 0o600 });
  await NodeFSP.writeFile(NodePath.join(stage, "github-artifact.zip"), "archive", { mode: 0o600 });
  const other = NodePath.join(base, "other.dmg");
  await NodeFSP.writeFile(other, "other", { mode: 0o600 });
  let passes = 0;
  const dependencies: {
    -readonly [K in keyof NativeEffectsRecoveryDependencies]: NativeEffectsRecoveryDependencies[K];
  } = {
    platform: "darwin",
    architecture: "arm64",
    absent: () => true,
    validateArtifact: async () => artifact,
    plist: async (command, args) => {
      if (command.endsWith("diskutil"))
        return {
          WholeDisk: true,
          DeviceNode: args[2],
          TotalSize: 9000,
          Size: 9000,
          IOKitSize: 9000,
        };
      if (args[0] === "imageinfo")
        return {
          Format: "UDZO",
          Properties: { Encrypted: false, Partitioned: false },
          Segments: [payload],
          "Size Information": { "Total Bytes": 1000 },
        };
      passes++;
      return {
        images: [
          {
            "image-path": other,
            "system-entities": [
              { "dev-entry": "/dev/disk8" },
              { "dev-entry": "/dev/disk9s1", "mount-point": "/Volumes/other" },
            ],
          },
        ],
      };
    },
  };
  const input: NativeEffectsRecoveryRequest = {
    schema: 1,
    baseDir: base,
    jobId,
    worker,
    mountPath: mount,
    expected,
  };
  const inspect = () => recoverNativeEffects(input, "inspect", undefined, dependencies);
  const apply = (proof: string) => recoverNativeEffects(input, "apply", proof, dependencies);
  return {
    base,
    jobDir,
    artifact,
    input,
    dependencies,
    candidate,
    inspect,
    apply,
    lifecycle,
    effects,
    payload,
    cache,
    handle,
    sweep: () =>
      sweepPreparationLeftovers({
        baseDir: base,
        cacheRoot: cache,
        keepJob: NodeCrypto.randomUUID(),
        mountInventory: async () => [],
      }),
    passes: () => passes,
    write,
  };
}

it("inspects owned 0755 shared ancestors without writing proof or changing lifecycle", async () =>
  fixture(async (f) => {
    await NodeFSP.chmod(f.base, 0o755);
    await NodeFSP.chmod(NodePath.join(f.base, "runtime"), 0o755);
    const lifecycle = await NodeFSP.readFile(f.lifecycle);
    const effects = await NodeFSP.readFile(f.effects);
    const inspected = await f.inspect();
    expect(inspected.state).toBe("eligible");
    expect(f.passes()).toBe(2);
    expect(await NodeFSP.readFile(f.lifecycle)).toEqual(lifecycle);
    expect(await NodeFSP.readFile(f.effects)).toEqual(effects);
    await expect(NodeFSP.lstat(inspected.proofPath)).rejects.toMatchObject({ code: "ENOENT" });
  }));

it("derives read-only native proof only for the exact held operation", async () =>
  fixture(async (f) => {
    const lifecycle = await NodeFSP.readFile(f.lifecycle);
    const effects = await NodeFSP.readFile(f.effects);
    const commands: string[] = [];
    const plist = f.dependencies.plist!;
    f.dependencies.plist = (command, args) => {
      commands.push(`${NodePath.basename(command)} ${args[0]}`);
      return plist(command, args);
    };
    const held = {
      phase: "held",
      code: "cleanup-unconfirmed",
      jobId,
      expectedInstalledSource: f.candidate.installedSource,
      action: {
        kind: "download",
        sourceSha: f.candidate.source,
        artifactId: f.candidate.artifactId,
      },
    } as const;
    const inspect = (receipt: typeof held) =>
      inspectHeldPreparationCleanup(f.base, receipt, f.dependencies);
    expect(await inspect({ ...held, action: { ...held.action, artifactId: 5 } })).toBeUndefined();
    expect(commands).toEqual([]);
    const recover = await inspect(held);
    expect(recover?.attachmentState).toBe("absent");
    expect(commands).toEqual([
      "hdiutil imageinfo",
      "hdiutil info",
      "diskutil info",
      "diskutil info",
      "hdiutil info",
      "diskutil info",
      "diskutil info",
    ]);
    expect(await NodeFSP.readFile(f.lifecycle)).toEqual(lifecycle);
    expect(await NodeFSP.readFile(f.effects)).toEqual(effects);
    await expect(
      NodeFSP.lstat(NodePath.join(f.base, "runtime", "jones-preparation-recovery")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await recover!.apply(() => {
        throw new Error("Consent expired.");
      }),
    ).toBe(false);
    expect(await NodeFSP.readFile(f.lifecycle)).toEqual(lifecycle);
    f.dependencies.checkpoint = async (phase) => {
      if (phase === "release-durable") throw new Error("Lost release response.");
    };
    expect(await recover!.apply(() => {})).toBe(true);
    expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("released");
    expect(await NodeFSP.readFile(f.effects)).toEqual(effects);
  }));

it.each([
  ["base", 0o775],
  ["base", 0o777],
  ["runtime", 0o775],
  ["runtime", 0o777],
] as const)("holds a writable %s shared ancestor with mode %s", async (ancestor, mode) =>
  fixture(async (f) => {
    const path = ancestor === "base" ? f.base : NodePath.join(f.base, "runtime");
    await NodeFSP.chmod(path, mode);
    await expect(f.inspect()).rejects.toThrow();
    expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
  }),
);

it("holds a private preparation directory with mode 0755", async () =>
  fixture(async (f) => {
    await NodeFSP.chmod(NodePath.join(f.base, "runtime", "jones-preparation"), 0o755);
    await expect(f.inspect()).rejects.toThrow();
    expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
  }));

it.each([
  "317c4df82c77d06922a6723e318e09b0de20ff99",
  "8dd90ff9e3d41e7ba9ac1c81bceb4f973734314b",
  "245409b7feefd2509b12f2fb7e48e6ec5e8d0b50",
  "47cad979dcb769e511581e6de9e1aa5be99fd461",
  "4608edef6a51733b275a6ccfb5d7bb5f028c78ed",
  "db27743d342b3b25c1e64bb5d2f85ca084d26a62",
  "24a8fddb1adcc0eac2785394218253621bc26727",
  "02f2dc63e2b216dbf5f9033afec52de380b02585",
  "7c92ecf0944474e96e823dcc357b4188be82b47c",
  "16d685c4c81f6b90aa098659e369eb0fa1a89e09",
  "48c7f1f408a1aa61aca33f4deed55162486ed9c9",
])(
  "releases producer %s only after durable proof, preserving native effects and identity",
  async (installedSource) =>
    fixture(async (f) => {
      f.dependencies.buildSource = "b".repeat(40);
      expect(await preparationLifecycle(f.base, jobId).release(() => true)).toBe(
        "cleanup-unconfirmed",
      );
      await NodeFSP.link(
        NodePath.join(f.cache, "completed", `${f.handle}.json`),
        NodePath.join(f.base, "index-link"),
      );
      const inspected = await f.inspect();
      expect(inspected).toMatchObject({
        state: "eligible",
        evidence: { producerContract: { source: installedSource } },
      });
      expect(f.passes()).toBe(2);
      expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
      const proof = String(inspected.proofSha256);
      expect((await f.apply(proof)).state).toBe("released");
      expect(await preparationLifecycle(f.base, jobId).release(() => false)).toBe("released");
      expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8"))).toEqual({
        schema: 1,
        jobId,
        kind: "stage",
        state: "released",
        worker,
      });
      expect(JSON.parse(await NodeFSP.readFile(f.effects, "utf8")).phase).toBe("native-effects");
      expect((await f.apply(proof)).state).toBe("released");
      expect(await NodeFSP.readFile(f.payload, "utf8")).toBe("payload");
    }, installedSource),
);

it("keeps recovered job scratch if the native journal or its proof changes", async () =>
  fixture(async (f) => {
    const inspected = await f.inspect();
    await f.apply(String(inspected.proofSha256));
    for (const path of [f.effects, inspected.proofPath]) {
      const original = await NodeFSP.readFile(path);
      const changed = { ...JSON.parse(original.toString()), device: "/dev/disk901" };
      await f.write(path, changed);
      expect((await f.sweep()).retainedJobIds).toContain(jobId);
      expect((await NodeFSP.lstat(f.jobDir)).isDirectory()).toBe(true);
      await NodeFSP.writeFile(path, original);
    }
    expect((await f.sweep()).removedJobIds).toContain(jobId);
    expect(await NodeFSP.readFile(inspected.proofPath, "utf8")).toContain(
      String(inspected.proofSha256),
    );
  }));

async function interruptRecovery(
  f: Awaited<ReturnType<typeof setup>>,
  phase: "proof-durable" | "release-prepared" | "release-durable",
) {
  const { proofSha256, proofPath } = await f.inspect();
  const proof = String(proofSha256);
  f.dependencies.checkpoint = async (at) => {
    if (at === phase) throw new Error("simulated crash");
  };
  await expect(f.apply(proof)).rejects.toThrow("simulated crash");
  delete f.dependencies.checkpoint;
  return { proof, proofPath };
}

function absentWorker() {
  return vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (Math.abs(pid) !== worker.pid || signal !== 0) throw new Error("Unexpected process probe");
    throw Object.assign(new Error("Synthetic worker exited"), { code: "ESRCH" });
  });
}

async function expectHeldThroughSweep(
  f: Awaited<ReturnType<typeof setup>>,
  mount = f.input.mountPath,
) {
  const lock = NodePath.join(f.base, "runtime", preparationJobLock(jobId) + ".sqlite");
  const owner = await NodeFSP.lstat(lock);
  const sweep = await f.sweep();
  expect({ sweep, compacted: await releasedLedgerContains(f.base, jobId) }).toMatchObject({
    sweep: { removed: 0, failed: 0, removedJobIds: [], retainedJobIds: [jobId] },
    compacted: false,
  });
  expect((await NodeFSP.lstat(lock)).ino).toBe(owner.ino);
  expect((await NodeFSP.lstat(mount)).isDirectory()).toBe(true);
  expect(await readTerminalRelease(f.base, jobId)).toBe(false);
  const supervisor = makePreparationSupervisor({
    baseDir: f.base,
    cacheRoot: f.cache,
    command: { file: "unused", args: [] },
  });
  expect(await supervisor.unreleasedJobs!()).toEqual([jobId]);
}

it.each([
  ["proof-durable", "transfer"],
  ["proof-durable", "clean"],
  ["release-prepared", "transfer"],
  ["release-prepared", "clean"],
] as const)(
  "keeps interrupted recovery at %s held through a sweep with a restored %s journal",
  async (cut, phase) =>
    fixture(async (f) => {
      using _gone = absentWorker();
      const { proof, proofPath } = await interruptRecovery(f, cut);
      await f.write(f.effects, { schema: 1, jobId, pid: worker.pid, phase });
      const files = [
        NodePath.join(f.jobDir, "request.json"),
        NodePath.join(f.jobDir, "result.json"),
        f.lifecycle,
        f.effects,
        proofPath,
        ...(cut === "release-prepared" ? [`${f.lifecycle}.recovery-${proof}.partial`] : []),
      ];
      const snapshot = () => Promise.all(files.map((file) => NodeFSP.readFile(file)));
      const before = await snapshot();
      await expectHeldThroughSweep(f);
      const passes = f.passes();
      await expect(f.apply(proof)).rejects.toThrow("unproved");
      expect(f.passes()).toBe(passes);
      expect(await snapshot()).toEqual(before);
    }),
);

it.each(["proof-durable", "release-prepared", "release-durable"] as const)(
  "retries a crash at %s with the same exact proof",
  async (phase) =>
    fixture(async (f) => {
      using _gone = absentWorker();
      const { proof } = await interruptRecovery(f, phase);
      if (phase !== "release-durable") {
        expect((await f.sweep()).retainedJobIds).toContain(jobId);
        expect(await preparationLifecycle(f.base, jobId).release()).toBe("cleanup-unconfirmed");
      }
      expect((await f.apply(proof)).state).toBe("released");
      expect(await readTerminalRelease(f.base, jobId)).toBe(true);
      expect((await f.sweep()).removedJobIds).toContain(jobId);
    }),
);

it.each([PREPARATION_LOCK, preparationJobLock(jobId)])(
  "refuses a competing %s lock",
  async (name) =>
    fixture(async (f) => {
      await withQualifiedRuntimeLock(f.base, name, async () => {
        await expect(f.inspect()).rejects.toThrow();
      });
    }),
);

it("requires durable release readback after a rename whose directory sync failed", async () =>
  fixture(async (f) => {
    const proof = String((await f.inspect()).proofSha256);
    f.dependencies.syncLifecycleDirectory = async () => {
      throw new Error("simulated directory sync failure");
    };
    await expect(f.apply(proof)).rejects.toThrow("simulated directory sync failure");
    const visible = await NodeFSP.readFile(f.lifecycle, "utf8");
    expect(JSON.parse(visible).state).toBe("released");
    await expect(f.apply(proof)).rejects.toThrow("simulated directory sync failure");
    delete f.dependencies.syncLifecycleDirectory;
    expect((await f.apply(proof)).state).toBe("released");
    expect(await NodeFSP.readFile(f.lifecycle, "utf8")).toBe(visible);
  }));

it.each([worker.pid, -worker.processGroup])("holds a live or reused identity %s", async (live) =>
  fixture(async (f) => {
    f.dependencies.absent = (pid) => pid !== live;
    await expect(f.inspect()).rejects.toThrow();
  }),
);

it("rechecks liveness and all captured bytes after proof persistence", async () =>
  fixture(async (f) => {
    const proof = String((await f.inspect()).proofSha256);
    f.dependencies.checkpoint = async () => {
      f.dependencies.absent = () => false;
    };
    await expect(f.apply(proof)).rejects.toThrow();
    expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
    f.dependencies.absent = () => true;
    f.dependencies.checkpoint = async () => {
      await NodeFSP.appendFile(f.effects, " ");
    };
    await expect(f.apply(proof)).rejects.toThrow();
    expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
  }));

it.each([
  "equal",
  "conflict",
  "partial",
  "changing",
  "error",
  "candidate-path",
  "candidate-mount",
  "missing-capacity",
  "partitioned",
  "multi-segment",
])("holds %s inventories without changing lifecycle", async (kind) =>
  fixture(async (f) => {
    const original = f.dependencies.plist!;
    let pass = 0;
    f.dependencies.plist = async (command, args) => {
      if (kind === "error") throw new Error("command failed");
      const value = (await original(command, args)) as Record<string, unknown>;
      if (command.endsWith("diskutil")) {
        if (kind === "equal") return { ...value, TotalSize: 1000, Size: 1000, IOKitSize: 1000 };
        if (kind === "conflict") return { ...value, IOKitSize: 9001 };
        if (kind === "missing-capacity") return { ...value, WholeDisk: undefined };
        return value;
      }
      if (args[0] !== "info") {
        if (kind === "partitioned")
          return { ...value, Properties: { Encrypted: false, Partitioned: true } };
        if (kind === "multi-segment") return { ...value, Segments: [f.payload, f.payload] };
        return value;
      }
      pass++;
      if (kind === "partial") return { images: [{ "image-path": f.payload }] };
      if (kind === "changing" && pass === 2) return { images: [] };
      if (kind === "candidate-path")
        return { images: [{ "image-path": f.payload, "system-entities": [] }] };
      if (kind === "candidate-mount")
        return {
          images: [
            {
              "image-path": NodePath.join(f.base, "other.dmg"),
              "system-entities": [{ "dev-entry": "/dev/disk8", "mount-point": f.input.mountPath }],
            },
          ],
        };
      return value;
    };
    await expect(f.inspect()).rejects.toThrow();
    expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
  }),
);

it("rejects changed artifact bytes even when native geometry remains disjoint", async () =>
  fixture(async (f) => {
    const original = f.dependencies.validateArtifact!;
    let validations = 0;
    f.dependencies.validateArtifact = async (...args) => {
      if (++validations === 2) await NodeFSP.appendFile(f.payload, "changed");
      return original(...args);
    };
    await expect(f.inspect()).rejects.toThrow();
  }));

it("requires the exact inspect proof and rejects request CAS mismatch", async () =>
  fixture(async (f) => {
    await expect(f.apply("0".repeat(64))).rejects.toThrow();
    await expect(
      recoverNativeEffects(
        { ...f.input, expected: { ...f.input.expected, request: "0".repeat(64) } },
        "inspect",
        undefined,
        f.dependencies,
      ),
    ).rejects.toThrow();
  }));

it("refuses a private mount path that differs from the saved worker result", async () =>
  fixture(async (f) => {
    const proof = String((await f.inspect()).proofSha256);
    const mountPath = NodePath.join(f.base, "runtime", ".jones-dmg-mount-other", "volume");
    await NodeFSP.mkdir(mountPath, { recursive: true, mode: 0o700 });
    const input = { ...f.input, mountPath };
    await expect(
      recoverNativeEffects(input, "inspect", undefined, f.dependencies),
    ).rejects.toThrow();
    await expect(recoverNativeEffects(input, "apply", proof, f.dependencies)).rejects.toThrow();
  }));

const unlisted = "a".repeat(40);

it.each([
  ["an unstamped", null, false],
  ["another build's", "b".repeat(40), false],
  ["its own", unlisted, true],
] as const)(
  "qualifies an unlisted producer only for %s build source",
  async (_label, buildSource, eligible) =>
    fixture(async (f) => {
      f.dependencies.buildSource = buildSource;
      if (!eligible) {
        await expect(f.inspect()).rejects.toThrow();
        expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
        return;
      }
      const inspected = await f.inspect();
      expect(inspected).toMatchObject({
        state: "eligible",
        evidence: { producerContract: { source: unlisted } },
      });
      expect((await f.apply(String(inspected.proofSha256))).state).toBe("released");
      expect(JSON.parse(await NodeFSP.readFile(f.effects, "utf8")).phase).toBe("native-effects");
    }, unlisted),
);

async function rewriteRequest(
  f: Awaited<ReturnType<typeof setup>>,
  change: (job: Record<string, unknown>) => void,
) {
  const path = NodePath.join(f.base, "runtime", "jones-preparation", "jobs", jobId, "request.json");
  const request = JSON.parse(await NodeFSP.readFile(path, "utf8"));
  change(request.job);
  return { ...f.input, expected: { ...f.input.expected, request: await f.write(path, request) } };
}

it.each(["private", "legacy"])("recovers a stage request with %s storage", async (storage) =>
  fixture(async (f) => {
    const input = await rewriteRequest(f, (job) => {
      job.storage = storage;
    });
    const inspected = await recoverNativeEffects(input, "inspect", undefined, f.dependencies);
    expect(inspected.state).toBe("eligible");
    const proof = String(inspected.proofSha256);
    expect((await recoverNativeEffects(input, "apply", proof, f.dependencies)).state).toBe(
      "released",
    );
  }, "16d685c4c81f6b90aa098659e369eb0fa1a89e09"),
);

it.each(["producer", "shadow", "storage-shadow", "storage-value"])(
  "holds a stage request outside the verified %s contract",
  async (kind) =>
    fixture(async (f) => {
      const path = NodePath.join(
        f.base,
        "runtime",
        "jones-preparation",
        "jobs",
        jobId,
        "request.json",
      );
      const request = JSON.parse(await NodeFSP.readFile(path, "utf8"));
      if (kind === "producer") request.job.candidate.installedSource = "0".repeat(40);
      else if (kind === "storage-value") request.job.storage = "shared";
      else {
        if (kind === "storage-shadow") request.job.storage = "private";
        request.job.shadow = true;
      }
      const requestHash = await f.write(path, request);
      await expect(
        recoverNativeEffects(
          { ...f.input, expected: { ...f.input.expected, request: requestHash } },
          "inspect",
          undefined,
          f.dependencies,
        ),
      ).rejects.toThrow();
    }),
);

it("retains lifecycle when full artifact qualification refuses", async () =>
  fixture(async (f) => {
    f.dependencies.validateArtifact = async () => {
      throw new Error("invalid archive digest");
    };
    await expect(f.inspect()).rejects.toThrow("invalid archive digest");
    expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
  }));

it.each([
  "unqualified producer",
  "abrupt native kill (missing result)",
  "missing effects",
] as const)(
  "synthetic interrupted staging holds %s with evidence retained and zero stage replay",
  async (scenario) =>
    fixture(
      async (f) => {
        const jobs = NodePath.join(f.base, "runtime", "jones-preparation", "jobs");
        const result = NodePath.join(jobs, jobId, "result.json");
        if (scenario === "abrupt native kill (missing result)") await NodeFSP.unlink(result);
        if (scenario === "missing effects") await NodeFSP.unlink(f.effects);
        const files = [
          NodePath.join(jobs, jobId, "request.json"),
          f.lifecycle,
          ...(scenario === "missing effects" ? [] : [f.effects]),
          f.payload,
          NodePath.join(NodePath.dirname(f.payload), "github-artifact.zip"),
          NodePath.join(NodePath.dirname(f.payload), "jones-actions-stage.json"),
          NodePath.join(f.cache, "completed", `${f.handle}.json`),
          ...(scenario === "abrupt native kill (missing result)" ? [] : [result]),
        ];
        const before = await Promise.all(files.map((file) => NodeFSP.readFile(file)));
        let nativeCalls = 0;
        let artifactValidations = 0;
        f.dependencies.plist = async () => {
          nativeCalls++;
          throw new Error("Unqualified evidence must not reach native inspection.");
        };
        f.dependencies.validateArtifact = async () => {
          artifactValidations++;
          throw new Error("Unqualified evidence must not reach artifact validation.");
        };
        const launches: string[] = [];
        const supervisor = makePreparationSupervisor({
          baseDir: f.base,
          cacheRoot: f.cache,
          command: { file: NodePath.join(f.base, "must-not-launch"), args: [] },
          observe: (exit) => launches.push(exit.kind),
        });
        try {
          for (let repeat = 0; repeat < 2; repeat++) {
            expect(await preparationLifecycle(f.base, jobId).release(() => true)).toBe(
              "cleanup-unconfirmed",
            );
            await expect(f.inspect()).rejects.toThrow();
            await expect(f.apply("0".repeat(64))).rejects.toThrow();
            const replay = supervisor.start(
              {
                kind: "stage",
                candidate: f.candidate,
                cacheRoot: f.cache,
                dbPath: NodePath.join(f.base, "state.sqlite"),
                activeVersion: f.candidate.version,
                host: { platform: "darwin", architecture: "arm64" },
              },
              { jobId: NodeCrypto.randomUUID() },
            );
            await expect(replay.outcome).rejects.toMatchObject({ reason: "unreaped" });
            expect((await replay.settled).kind).toBe("not-started");
            const sweep = await sweepPreparationLeftovers({
              baseDir: f.base,
              cacheRoot: f.cache,
              keepJob: NodeCrypto.randomUUID(),
            });
            expect(sweep.retainedJobIds).toContain(jobId);
            expect(await Promise.all(files.map((file) => NodeFSP.readFile(file)))).toEqual(before);
          }
        } finally {
          // Join failure cleanup before the fixture removes its synthetic root, even on assertion failure.
          await supervisor.sweep().catch(() => undefined);
        }
        expect(launches).not.toContain("stage");
        expect(nativeCalls).toBe(0);
        expect(artifactValidations).toBe(0);
        expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
        await expect(
          NodeFSP.lstat(
            NodePath.join(f.base, "runtime", "jones-preparation-recovery", `${jobId}.json`),
          ),
        ).rejects.toMatchObject({ code: "ENOENT" });
        if (scenario === "abrupt native kill (missing result)")
          await expect(NodeFSP.lstat(result)).rejects.toMatchObject({ code: "ENOENT" });
        if (scenario === "missing effects")
          await expect(NodeFSP.lstat(f.effects)).rejects.toMatchObject({ code: "ENOENT" });
      },
      scenario === "unqualified producer" ? "0".repeat(40) : undefined,
    ),
);

it("synthetic qualified cleanup inspects, guards consent, retains proof and admits a fresh source-worker stage", async () => {
  const home = await makePreparationHome();
  let supervisor: ReturnType<typeof makePreparationSupervisor> | undefined;
  let settled: Promise<PreparationJoin> | undefined;
  const controller = new AbortController();
  const exits: PreparationWorkerExit[] = [];
  try {
    const f = await setup(home.base, "8dd90ff9e3d41e7ba9ac1c81bceb4f973734314b");
    const effects = await NodeFSP.readFile(f.effects);
    const held = {
      phase: "held",
      code: "cleanup-unconfirmed",
      jobId,
      expectedInstalledSource: f.candidate.installedSource,
      action: {
        kind: "download",
        sourceSha: f.candidate.source,
        artifactId: f.candidate.artifactId,
      },
    } as const;
    const inspected = await f.inspect();
    expect(inspected.state).toBe("eligible");
    const recover = await inspectHeldPreparationCleanup(home.base, held, f.dependencies);
    expect(recover?.attachmentState).toBe("absent");
    expect(
      await recover!.apply(() => {
        throw new Error("Consent no longer covers this operation.");
      }),
    ).toBe(false);
    expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
    expect(await recover!.apply(() => {})).toBe(true);
    const proof = await NodeFSP.readFile(inspected.proofPath);
    expect(JSON.parse(proof.toString()).proofSha256).toBe(inspected.proofSha256);
    expect(await NodeFSP.readFile(f.effects)).toEqual(effects);
    const sweep = await sweepPreparationLeftovers({
      baseDir: home.base,
      cacheRoot: home.cacheRoot,
      keepJob: NodeCrypto.randomUUID(),
    });
    expect(sweep.failed).toBe(0);
    expect(sweep.retainedJobIds).not.toContain(jobId);
    await expect(
      NodeFSP.lstat(NodePath.join(home.base, "runtime", "jones-preparation", "jobs", jobId)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const actions = await actionsFixture(home);
    supervisor = makePreparationSupervisor({
      baseDir: home.base,
      cacheRoot: home.cacheRoot,
      command: sourceWorkerCommand,
      env: actions.env,
      observe: (exit) => exits.push(exit),
      limits: { graceMs: 1_000, reapMs: 5_000 },
    });
    const restage = supervisor.start(
      {
        kind: "stage",
        candidate: actions.candidate,
        cacheRoot: home.cacheRoot,
        dbPath: home.dbPath,
        activeVersion: BASELINE,
        host: fixtureHost,
      },
      {
        jobId: NodeCrypto.randomUUID(),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
      },
    );
    settled = restage.settled;
    const outcome = await restage.outcome;
    expect((await restage.settled).kind).toBe("completed");
    expect(outcome.staged.receipt.sourceSha).toBe(actions.candidate.source);
    expect(await NodeFSP.readFile(inspected.proofPath)).toEqual(proof);
    expect(await NodeFSP.readFile(f.effects)).toEqual(effects);
  } finally {
    controller.abort(new Error("Synthetic restage cleanup"));
    try {
      const join = await settled;
      if (join !== undefined) expect(["completed", "stopped", "not-started"]).toContain(join.kind);
      if (supervisor) {
        expect((await supervisor.sweep()).failed).toBe(0);
        expect(await supervisor.unreleasedJobs?.()).toEqual([]);
      }
      for (const exit of exits) {
        expect(exit.reaped).toBe(true);
        const workerPid = exit.pid;
        if (workerPid === undefined || workerPid <= 1)
          // oxlint-disable-next-line eslint/no-unsafe-finally -- legacy Jones cleanup deliberately overrides the pending completion
          throw new Error("Restage worker identity is unproved.");
        for (const pid of [workerPid, -workerPid]) {
          let absent = false;
          try {
            process.kill(pid, 0);
          } catch (cause) {
            absent = (cause as NodeJS.ErrnoException).code === "ESRCH";
          }
          expect(absent).toBe(true);
        }
      }
    } catch (cause) {
      // oxlint-disable-next-line eslint/no-unsafe-finally -- legacy Jones cleanup deliberately overrides the pending completion
      throw new Error(`Restage cleanup unproved; retained ${home.root}`, { cause });
    }
    await home.remove();
  }
});

it("holds a symlinked effects record even when the target has the expected bytes", async () =>
  fixture(async (f) => {
    const original = `${f.effects}.original`;
    await NodeFSP.rename(f.effects, original);
    await NodeFSP.symlink(original, f.effects);
    await expect(f.inspect()).rejects.toThrow();
  }));

it("replaces an incomplete lifecycle temporary left by an interrupted apply", () =>
  fixture(async (f) => {
    const inspected = await f.inspect();
    const proof = String(inspected.proofSha256);
    const temporary = `${f.lifecycle}.recovery-${proof}.partial`;
    f.dependencies.checkpoint = async (phase) => {
      if (phase !== "proof-durable") return;
      await NodeFSP.writeFile(temporary, '{"schema":1,', { flag: "wx", mode: 0o600 });
      throw new Error("simulated interruption during lifecycle write");
    };
    await expect(f.apply(proof)).rejects.toThrow("simulated interruption");
    const retainedProof = await NodeFSP.readFile(inspected.proofPath);
    expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");

    delete f.dependencies.checkpoint;
    expect((await f.apply(proof)).state).toBe("released");
    expect(await NodeFSP.readFile(inspected.proofPath)).toEqual(retainedProof);
    await expect(NodeFSP.lstat(temporary)).rejects.toMatchObject({ code: "ENOENT" });
  }));

it.each(["proof", "release temporary"] as const)(
  "finishes after the disk was full while it wrote the %s",
  async (kind) =>
    fixture(async (f) => {
      const inspected = await f.inspect();
      const proof = String(inspected.proofSha256);
      const target =
        kind === "proof" ? inspected.proofPath : `${f.lifecycle}.recovery-${proof}.partial`;
      const originalOpen = NodeFSP.open;
      const open = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (args[0] === target && args[1] === "wx")
          vi.spyOn(handle, "writeFile").mockRejectedValue(new Error("synthetic full disk"));
        return handle;
      });
      try {
        await expect(f.apply(proof)).rejects.toThrow("synthetic full disk");
      } finally {
        open.mockRestore();
      }
      expect((await f.apply(proof)).state).toBe("released");
    }),
);

it.each(["proof", "release temporary"] as const)(
  "syncs a retained %s after write-before-sync failure before releasing lifecycle",
  async (kind) =>
    fixture(async (f) => {
      const inspected = await f.inspect();
      const proof = String(inspected.proofSha256);
      const target =
        kind === "proof" ? inspected.proofPath : `${f.lifecycle}.recovery-${proof}.partial`;
      let failedSyncs = 0;
      const checkpoints: string[] = [];
      f.dependencies.checkpoint = async (phase) => {
        checkpoints.push(phase);
      };
      f.dependencies.syncFile = async (file, descriptor) => {
        if (file === target) {
          failedSyncs++;
          throw new Error("simulated file sync failure");
        }
        await descriptor.sync();
      };
      await expect(f.apply(proof)).rejects.toThrow("simulated file sync failure");
      expect(JSON.parse(await NodeFSP.readFile(target, "utf8"))).toBeDefined();
      expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
      await expect(f.apply(proof)).rejects.toThrow("simulated file sync failure");
      expect(failedSyncs).toBe(2);
      expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
      expect(await preparationLifecycle(f.base, jobId).release(() => true)).toBe(
        "cleanup-unconfirmed",
      );
      expect(checkpoints).not.toContain("release-prepared");
      expect(checkpoints).not.toContain("release-durable");

      const events: string[] = [];
      f.dependencies.syncFile = async (file, descriptor) => {
        await descriptor.sync();
        if (file === target) events.push("retained-file-synced");
      };
      f.dependencies.checkpoint = async (phase) => {
        if (phase === "release-prepared") {
          expect(events).toEqual(["retained-file-synced"]);
          expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
          events.push(phase);
        } else if (phase === "release-durable") {
          events.push(phase);
        }
      };
      expect((await f.apply(proof)).state).toBe("released");
      expect(events).toEqual(["retained-file-synced", "release-prepared", "release-durable"]);
    }),
);

describe("orphaned DMG attachment of the held payload", () => {
  async function withOrphan(
    f: Awaited<ReturnType<typeof setup>>,
    options: {
      readonly journal?: string;
      readonly entities?: ReadonlyArray<Record<string, string>>;
      readonly survivesDetach?: boolean;
      readonly imagePath?: string;
      readonly duplicate?: boolean;
    } = {},
  ) {
    if (options.journal !== undefined)
      (f.input.expected as { effects: string }).effects = await f.write(f.effects, {
        schema: 1,
        jobId,
        pid: worker.pid,
        phase: "native-effects",
        device: options.journal,
      });
    let attached = true;
    let unmounted = false;
    const detached: string[] = [];
    const effects: Array<readonly [string, string?]> = [];
    const plist = f.dependencies.plist!;
    f.dependencies.plist = async (command, args) => {
      const value = await plist(command, args);
      if (!command.endsWith("hdiutil") || args[0] !== "info" || !attached) return value;
      effects.push(["info"]);
      const listed = value as { images: unknown[] };
      const entities = options.entities ?? [
        { "dev-entry": "/dev/disk12" },
        { "dev-entry": "/dev/disk12s1" },
      ];
      const image = {
        "image-path": options.imagePath ?? f.payload,
        "system-entities": unmounted
          ? entities.map(({ "mount-point": _, ...entity }) => entity)
          : entities,
      };
      return { images: [...listed.images, image, ...(options.duplicate ? [image] : [])] };
    };
    f.dependencies.unmount = async (mountPath) => {
      effects.push(["unmount", mountPath]);
      unmounted = true;
    };
    f.dependencies.detach = async (device) => {
      effects.push(["detach", device]);
      detached.push(device);
      if (options.survivesDetach !== true) attached = false;
    };
    return {
      detached,
      effects,
      isAttached: () => attached,
      isUnmounted: () => unmounted,
      reattach: () => {
        attached = true;
      },
    };
  }

  it("detaches only the journaled device without force, proves absence and releases", async () =>
    fixture(async (f) => {
      const orphan = await withOrphan(f, { journal: "/dev/disk12" });
      const inspected = await f.inspect();
      expect(inspected).toMatchObject({
        state: "eligible",
        evidence: {
          orphanedAttachment: { device: "/dev/disk12", entities: ["/dev/disk12", "/dev/disk12s1"] },
        },
      });
      // Inspection never detaches.
      expect(orphan.detached).toEqual([]);
      expect((await f.apply(String(inspected.proofSha256))).state).toBe("released");
      expect(orphan.detached).toEqual(["/dev/disk12"]);
      expect(orphan.isAttached()).toBe(false);
      // The verified, already-downloaded payload is retained for reuse by the next download.
      expect(await NodeFSP.readFile(f.payload, "utf8")).toBe("payload");
      expect(
        JSON.parse(
          await NodeFSP.readFile(NodePath.join(f.cache, "completed", `${f.handle}.json`), "utf8"),
        ).handle,
      ).toBe(f.handle);
    }));

  it("identifies an unjournaled orphan by its exact payload and single whole device", async () =>
    fixture(async (f) => {
      const orphan = await withOrphan(f);
      const inspected = await f.inspect();
      expect((await f.apply(String(inspected.proofSha256))).state).toBe("released");
      expect(orphan.detached).toEqual(["/dev/disk12"]);
    }));

  it.each([
    ["absent", false, true],
    ["attached", false, true],
    ["mounted", false, false],
    ["mounted", true, true],
  ] as const)(
    "applies %s cleanup through the maintenance CLI with opt-in %s",
    (state, allowMountedDetach, released) =>
      fixture(async (f) => {
        const orphan =
          state === "absent"
            ? undefined
            : await withOrphan(f, {
                entities: [
                  { "dev-entry": "/dev/disk12" },
                  {
                    "dev-entry": "/dev/disk12s1",
                    ...(state === "mounted" ? { "mount-point": f.input.mountPath } : {}),
                  },
                ],
              });
        const inspected = await f.inspect();
        expect(inspected.attachmentState).toBe(state);
        const request = NodePath.join(f.base, "recovery-request.json");
        await f.write(request, f.input);
        const exitCode = process.exitCode;
        const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
        try {
          process.exitCode = 0;
          await runNativeEffectsRecoveryCommand(
            [
              "apply",
              "--request",
              request,
              "--expect-proof",
              String(inspected.proofSha256),
              ...(allowMountedDetach ? ["--allow-mounted-detach"] : []),
            ],
            f.dependencies,
          );
          expect(process.exitCode).toBe(released ? 0 : 2);
          expect(JSON.parse(String(stdout.mock.lastCall?.[0]))).toMatchObject({
            state: released ? "released" : "held",
          });
        } finally {
          stdout.mockRestore();
          process.exitCode = exitCode;
        }
        expect(
          orphan?.effects.filter(([effect]) => effect === "unmount" || effect === "detach") ?? [],
        ).toEqual(
          !released || state === "absent"
            ? []
            : [
                ...(state === "mounted" ? [["unmount", f.input.mountPath]] : []),
                ["detach", "/dev/disk12"],
              ],
        );
        expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe(
          released ? "released" : "started",
        );
        if (!released)
          await expect(NodeFSP.lstat(inspected.proofPath)).rejects.toMatchObject({
            code: "ENOENT",
          });
      }),
  );

  it.each(["attached", "mounted"] as const)(
    "inspects and recovers a disk image in the %s state with separate detach and proof budgets",
    async (attachmentState) =>
      fixture(async (f) => {
        const mount = f.input.mountPath;
        const mounted = attachmentState === "mounted";
        const orphan = await withOrphan(f, {
          journal: "/dev/disk12",
          entities: [
            { "dev-entry": "/dev/disk12" },
            { "dev-entry": "/dev/disk12s1", ...(mounted ? { "mount-point": mount } : {}) },
          ],
        });
        const { lstat: originalLstat } = await vi.importActual<typeof NodeFSP>("node:fs/promises");
        const stat = vi.mocked(NodeFSP.lstat).mockImplementation(async (...args) => {
          const facts = await originalLstat(...args);
          return args[0] === mount && mounted && orphan.isAttached() && !orphan.isUnmounted()
            ? Object.assign(facts, {
                dev: Number(facts.dev) + 1,
                mode: 0o40755,
                uid: Number(facts.uid) + 1,
              })
            : facts;
        });
        const clock = vi.spyOn(performance, "now").mockReturnValue(0);
        vi.stubEnv("JONES_DMG_DETACH_TIMEOUT_MS", "60000");
        try {
          const inspection = await inspectHeldPreparationCleanup(
            f.base,
            {
              phase: "held",
              code: "cleanup-unconfirmed",
              jobId,
              expectedInstalledSource: f.candidate.installedSource,
              action: {
                kind: "download",
                sourceSha: f.candidate.source,
                artifactId: f.candidate.artifactId,
              },
            },
            f.dependencies,
          );
          expect(inspection?.attachmentState).toBe(attachmentState);
          expect(orphan.detached).toEqual([]);
          const unmount = f.dependencies.unmount!;
          f.dependencies.unmount = async (mountPath, timeoutMs) => {
            expect(timeoutMs).toBe(60_000);
            clock.mockReturnValue(84_000);
            await unmount(mountPath, timeoutMs);
          };
          const detach = f.dependencies.detach!;
          f.dependencies.detach = async (device, timeoutMs) => {
            expect(timeoutMs).toBe(60_000);
            clock.mockReturnValue(mounted ? 144_000 : 84_000);
            await detach(device, timeoutMs);
          };
          const plist = f.dependencies.plist!;
          f.dependencies.plist = (command, args, remaining) => {
            if (args[0] === "imageinfo") clock.mockReturnValue(24_000);
            expect(remaining?.()).toBe(
              orphan.isAttached() && !orphan.isUnmounted() ? 1000 : 25_000,
            );
            return plist(command, args);
          };
          expect(await inspection!.apply(() => {})).toBe(true);
          expect(orphan.detached).toEqual(["/dev/disk12"]);
          const unmountAt = orphan.effects.findIndex(([effect]) => effect === "unmount");
          if (mounted)
            expect(orphan.effects.slice(unmountAt, unmountAt + 3)).toEqual([
              ["unmount", mount],
              ["info"],
              ["detach", "/dev/disk12"],
            ]);
          else expect(unmountAt).toBe(-1);
          const proof = JSON.parse(
            await NodeFSP.readFile(
              NodePath.join(f.base, "runtime", "jones-preparation-recovery", `${jobId}.json`),
              "utf8",
            ),
          );
          expect(proof.orphanedAttachment.mountedAt).toBe(mounted ? mount : undefined);
          expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("released");
        } finally {
          stat.mockRestore();
          clock.mockRestore();
          vi.unstubAllEnvs();
        }
      }),
  );

  it.each(["unmount failed", "remounted elsewhere", "replaced device"] as const)(
    "keeps the hold when the inspected mount cannot be safely ejected: %s",
    (reason) =>
      fixture(async (f) => {
        const orphan = await withOrphan(f, {
          entities: [
            { "dev-entry": "/dev/disk12" },
            { "dev-entry": "/dev/disk12s1", "mount-point": f.input.mountPath },
          ],
        });
        const unmount = f.dependencies.unmount!;
        f.dependencies.unmount = async (path, timeout) => {
          expect(path).toBe(f.input.mountPath);
          if (reason === "unmount failed") throw new Error("busy mount");
          await unmount(path, timeout);
        };
        const plist = f.dependencies.plist!;
        f.dependencies.plist = async (command, args) => {
          const inventory = await plist(command, args);
          if (!command.endsWith("hdiutil") || args[0] !== "info" || !orphan.isUnmounted())
            return inventory;
          const images = (inventory as { images: Record<string, unknown>[] }).images.slice(0, -1);
          return {
            images: [
              ...images,
              {
                "image-path": f.payload,
                "system-entities":
                  reason === "replaced device"
                    ? [{ "dev-entry": "/dev/disk13" }]
                    : [{ "dev-entry": "/dev/disk12", "mount-point": "/Volumes/Jones" }],
              },
            ],
          };
        };
        const inspected = await f.inspect();
        await expect(f.apply(String(inspected.proofSha256))).rejects.toThrow();
        expect(orphan.detached).toEqual([]);
        expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
        await expect(NodeFSP.lstat(inspected.proofPath)).rejects.toMatchObject({ code: "ENOENT" });
      }),
  );

  it("refuses release if the mount directory contains an unexpected entry after detach", () =>
    fixture(async (f) => {
      const orphan = await withOrphan(f);
      const detach = f.dependencies.detach!;
      f.dependencies.detach = async (device, timeout) => {
        await detach(device, timeout);
        await NodeFSP.writeFile(NodePath.join(f.input.mountPath, ".unexpected"), "retained");
      };
      const inspected = await f.inspect();
      await expect(f.apply(String(inspected.proofSha256))).rejects.toThrow();
      expect(orphan.detached).toEqual(["/dev/disk12"]);
      expect(await NodeFSP.readdir(f.input.mountPath)).toEqual([".unexpected"]);
      expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
      await expect(NodeFSP.lstat(inspected.proofPath)).rejects.toMatchObject({ code: "ENOENT" });
    }));

  it("resumes the exact durable detach proof after a failed rename and an unrelated DMG eject", () =>
    fixture(async (f) => {
      const orphan = await withOrphan(f, { journal: "/dev/disk12" });
      const inspected = await f.inspect();
      const expected = String(inspected.proofSha256);
      const { rename } = await vi.importActual<typeof NodeFSP>("node:fs/promises");
      const renamed = vi.mocked(NodeFSP.rename).mockImplementation(async (source, destination) => {
        if (destination === f.lifecycle) throw new Error("simulated rename failure");
        await rename(source, destination);
      });
      try {
        await expect(f.apply(expected)).rejects.toThrow("simulated rename failure");
      } finally {
        renamed.mockRestore();
      }
      expect(orphan.detached).toEqual(["/dev/disk12"]);
      expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
      const retained = await NodeFSP.readFile(inspected.proofPath, "utf8");
      const plist = f.dependencies.plist!;
      f.dependencies.plist = (command, args) =>
        command.endsWith("hdiutil") && args[0] === "info"
          ? Promise.resolve({ images: [] })
          : plist(command, args);
      expect(await f.inspect()).toMatchObject({
        attachmentState: "absent",
        proofSha256: expected,
        evidence: { orphanedAttachment: { device: "/dev/disk12" } },
      });
      expect((await f.apply(expected)).state).toBe("released");
      expect(await NodeFSP.readFile(inspected.proofPath, "utf8")).toBe(retained);
      expect(orphan.detached).toEqual(["/dev/disk12"]);
    }));

  it.each(["reattached job DMG", "tampered proof", "dirty mount"] as const)(
    "refuses a partial release with %s",
    (reason) =>
      fixture(async (f) => {
        const orphan = await withOrphan(f);
        const inspected = await f.inspect();
        const expected = String(inspected.proofSha256);
        f.dependencies.checkpoint = async (phase) => {
          if (phase === "proof-durable") throw new Error("simulated interruption");
        };
        await expect(f.apply(expected)).rejects.toThrow("simulated interruption");
        delete f.dependencies.checkpoint;
        if (reason === "reattached job DMG") {
          orphan.reattach();
        } else if (reason === "tampered proof") {
          const { proofSha256: _, ...evidence } = JSON.parse(
            await NodeFSP.readFile(inspected.proofPath, "utf8"),
          );
          evidence.artifact.archiveIdentity = [];
          await f.write(inspected.proofPath, {
            ...evidence,
            proofSha256: hash(JSON.stringify(evidence)),
          });
        } else if (reason === "dirty mount") {
          await NodeFSP.writeFile(NodePath.join(f.input.mountPath, ".unexpected"), "retained");
        }
        await expect(f.inspect()).rejects.toThrow();
        await expect(f.apply(expected)).rejects.toThrow();
        if (reason === "reattached job DMG") expect(orphan.isAttached()).toBe(true);
        expect(orphan.detached).toEqual(["/dev/disk12"]);
        expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
      }),
  );

  it("checks live inventory again just before resuming the lifecycle rename", () =>
    fixture(async (f) => {
      const orphan = await withOrphan(f);
      const inspected = await f.inspect();
      const proof = String(inspected.proofSha256);
      f.dependencies.checkpoint = async (phase) => {
        if (phase === "proof-durable") throw new Error("simulated interruption");
      };
      await expect(f.apply(proof)).rejects.toThrow("simulated interruption");
      f.dependencies.checkpoint = async (phase) => {
        if (phase === "release-prepared") orphan.reattach();
      };
      await expect(f.apply(proof)).rejects.toThrow("Native preparation recovery is unproved.");
      expect(orphan.detached).toEqual(["/dev/disk12"]);
      expect(orphan.isAttached()).toBe(true);
      expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
    }));

  it("holds a resumed release if the job DMG reattaches unmounted after the final mount check", () =>
    fixture(async (f) => {
      const orphan = await withOrphan(f);
      const inspected = await f.inspect();
      const proof = String(inspected.proofSha256);
      f.dependencies.checkpoint = async (phase) => {
        if (phase === "proof-durable") throw new Error("simulated interruption");
      };
      await expect(f.apply(proof)).rejects.toThrow("simulated interruption");
      const started = await NodeFSP.readFile(f.lifecycle);
      const retained = await NodeFSP.readFile(inspected.proofPath);
      let releasePrepared = false;
      f.dependencies.checkpoint = async (phase) => {
        if (phase === "release-prepared") releasePrepared = true;
      };
      const { readdir } = await vi.importActual<typeof NodeFSP>("node:fs/promises");
      const readMount = vi.mocked(NodeFSP.readdir).mockImplementation(async (...args) => {
        const entries = await readdir(...args);
        if (releasePrepared && args[0] === f.input.mountPath) orphan.reattach();
        return entries;
      });
      try {
        await expect(f.apply(proof)).rejects.toThrow("Native preparation recovery is unproved.");
      } finally {
        readMount.mockRestore();
      }
      expect(orphan.detached).toEqual(["/dev/disk12"]);
      expect(orphan.isAttached()).toBe(true);
      expect(await NodeFSP.readdir(f.input.mountPath)).toEqual([]);
      expect(await NodeFSP.readFile(f.lifecycle)).toEqual(started);
      expect(await NodeFSP.readFile(inspected.proofPath)).toEqual(retained);
    }));

  it.each([
    [
      "a mount under /Volumes",
      {
        entities: [
          { "dev-entry": "/dev/disk12" },
          { "dev-entry": "/dev/disk12s1", "mount-point": "/Volumes/Jones" },
        ],
      },
    ],
    ["a different journaled device", { journal: "/dev/disk13" }],
    ["a second attachment", { duplicate: true }],
    [
      "two whole devices",
      { entities: [{ "dev-entry": "/dev/disk12" }, { "dev-entry": "/dev/disk14" }] },
    ],
    [
      "a foreign slice",
      { entities: [{ "dev-entry": "/dev/disk12" }, { "dev-entry": "/dev/disk15s1" }] },
    ],
  ] as const)("stays held for %s", async (_name, options) =>
    fixture(async (f) => {
      const orphan = await withOrphan(f, options);
      await expect(f.inspect()).rejects.toThrow();
      expect(orphan.detached).toEqual([]);
      expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
    }),
  );

  it.each(["child", "prefix", "second mounted entity"] as const)(
    "stays held for a %s matching the private mount path",
    async (kind) =>
      fixture(async (f) => {
        const mount = f.input.mountPath;
        const orphan = await withOrphan(f, {
          entities: [
            { "dev-entry": "/dev/disk12" },
            {
              "dev-entry": "/dev/disk12s1",
              "mount-point":
                kind === "child" ? `${mount}/child` : kind === "prefix" ? `${mount}-other` : mount,
            },
            ...(kind === "second mounted entity"
              ? [{ "dev-entry": "/dev/disk12s2", "mount-point": mount }]
              : []),
          ],
        });
        await expect(f.inspect()).rejects.toThrow();
        expect(orphan.detached).toEqual([]);
      }),
  );

  it("does not reclaim a payload attached through a different path with the same inode", async () =>
    fixture(async (f) => {
      const alias = NodePath.join(f.base, "alias.dmg");
      await NodeFSP.link(f.payload, alias);
      const orphan = await withOrphan(f, { imagePath: alias });
      await expect(f.inspect()).rejects.toThrow();
      expect(orphan.detached).toEqual([]);
    }));

  it.each(["transfer", "clean"] as const)(
    "stays held when the device survives an ordinary detach and a %s journal resurfaces",
    async (phase) =>
      fixture(async (f) => {
        using _gone = absentWorker();
        const orphan = await withOrphan(f, { survivesDetach: true });
        const inspected = await f.inspect();
        await expect(f.apply(String(inspected.proofSha256))).rejects.toThrow();
        expect(orphan.detached).toEqual(["/dev/disk12"]);
        expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
        await expect(NodeFSP.lstat(inspected.proofPath)).rejects.toMatchObject({ code: "ENOENT" });

        await f.write(f.effects, { schema: 1, jobId, pid: worker.pid, phase });
        const files = [
          NodePath.join(f.jobDir, "request.json"),
          NodePath.join(f.jobDir, "result.json"),
          f.lifecycle,
          f.effects,
          f.payload,
        ];
        const snapshot = () => Promise.all(files.map((file) => NodeFSP.readFile(file)));
        const before = await snapshot();
        await expectHeldThroughSweep(f);
        expect(await preparationLifecycle(f.base, jobId).release()).toBe("cleanup-unconfirmed");
        expect(await snapshot()).toEqual(before);
        expect(orphan.isAttached()).toBe(true);
        expect(orphan.detached).toEqual(["/dev/disk12"]);
      }),
  );

  it.each(["transfer", "clean"] as const)(
    "keeps a wrapped detach failure through a sweep with a restored %s journal",
    async (phase) =>
      fixture(async (f) => {
        using _gone = absentWorker();
        const image = {
          "image-path": f.payload,
          "system-entities": [{ "dev-entry": "/dev/disk12" }],
        };
        let mount = "";
        const detaches: string[][] = [];
        const failure = await withOwnedScratch(
          f.jobDir,
          ".jones-extract-",
          (destination) =>
            extractQualifiedDarwinRuntime({
              artifact: f.artifact,
              baseDir: f.base,
              destination,
              run: async ({ args, stdin }) => {
                if (args[0] === "info")
                  return { code: 0, stdout: JSON.stringify({ images: mount ? [image] : [] }) };
                if (args[0] === "-convert") return { code: 0, stdout: stdin! };
                // Attach failed after creating a device. Both detach attempts leave it behind.
                if (args[0] === "attach") mount = args[args.indexOf("-mountpoint") + 1]!;
                if (args[0] === "detach") detaches.push([...args]);
                return { code: 1, stdout: "" };
              },
            }),
          async () => {
            throw new Error("Synthetic extraction scratch removal failure.");
          },
        ).catch((cause: unknown) => cause);
        expect(detaches).toEqual([
          ["detach", "/dev/disk12"],
          ["detach", "/dev/disk12", "-force"],
        ]);
        if (!(failure instanceof OwnedScratchCleanupError))
          throw new Error("Expected cleanup failure");
        const error = describePreparationFailure(failure);
        expect(error.name).toBe("OwnedScratchCleanupError");
        expect(error.reason).toBeUndefined();
        expect(error.message).toContain(mount);
        const resultFile = NodePath.join(f.jobDir, "result.json");
        const result = await f.write(resultFile, { protocol: 1, jobId, ok: false, error });
        const input = { ...f.input, mountPath: mount, expected: { ...f.input.expected, result } };
        // A wrapped result can veto ordinary release without authorizing native recovery.
        await expect(
          recoverNativeEffects(input, "inspect", undefined, f.dependencies),
        ).rejects.toThrow("unproved");
        expect(f.passes()).toBe(0);
        await f.write(f.effects, { schema: 1, jobId, pid: worker.pid, phase });
        const files = [
          NodePath.join(f.jobDir, "request.json"),
          resultFile,
          f.lifecycle,
          f.effects,
          f.payload,
        ];
        const snapshot = () => Promise.all(files.map((file) => NodeFSP.readFile(file)));
        const before = await snapshot();
        await expectHeldThroughSweep(f, mount);
        expect(await preparationLifecycle(f.base, jobId).release()).toBe("cleanup-unconfirmed");
        expect(await snapshot()).toEqual(before);
        expect((await NodeFSP.lstat(failure.leftover.path)).isDirectory()).toBe(true);
        await expect(
          NodeFSP.lstat(
            NodePath.join(f.base, "runtime", "jones-preparation-recovery", jobId + ".json"),
          ),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }),
  );

  it("rejects an ordinary release already written over a held worker result", async () =>
    fixture(async (f) => {
      await f.inspect();
      await f.write(f.effects, { schema: 1, jobId, pid: worker.pid, phase: "clean" });
      await f.write(f.lifecycle, { schema: 1, jobId, kind: "stage", state: "released", worker });
      expect(await readTerminalRelease(f.base, jobId)).toBe(false);
      await expectHeldThroughSweep(f);
    }));

  it.each([
    ["transfer", "direct"],
    ["clean", "direct"],
    ["clean", "wrapped"],
  ] as const)("releases a %s journal with an unrelated %s busy result", async (phase, kind) =>
    fixture(async (f) => {
      using _gone = absentWorker();
      await f.write(f.effects, { schema: 1, jobId, pid: worker.pid, phase });
      const busy = new QualifiedRuntimeBlockedError("busy", "Lock busy.");
      const failure =
        kind === "direct"
          ? busy
          : new OwnedScratchCleanupError(busy, {
              path: f.jobDir,
              cause: new Error("Scratch removal failed."),
            });
      await f.write(NodePath.join(f.jobDir, "result.json"), {
        protocol: 1,
        jobId,
        ok: false,
        error: describePreparationFailure(failure),
      });
      expect((await f.sweep()).removedJobIds).toEqual([jobId]);
      expect(await releasedLedgerContains(f.base, jobId)).toBe(true);
    }),
  );

  it("keeps the hold without writing proof when another image changes during detach", async () =>
    fixture(async (f) => {
      const orphan = await withOrphan(f);
      const inspected = await f.inspect();
      const plist = f.dependencies.plist!;
      f.dependencies.plist = (command, args) =>
        args[0] === "info" && command.endsWith("hdiutil") && !orphan.isAttached()
          ? Promise.resolve({ images: [] })
          : plist(command, args);
      await expect(f.apply(String(inspected.proofSha256))).rejects.toThrow();
      expect(orphan.detached).toEqual(["/dev/disk12"]);
      await expect(NodeFSP.lstat(inspected.proofPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(JSON.parse(await NodeFSP.readFile(f.lifecycle, "utf8")).state).toBe("started");
    }));
});
