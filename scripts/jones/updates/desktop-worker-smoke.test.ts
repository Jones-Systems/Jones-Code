// oxlint-disable effecttsgo/node-builtin-import -- Portable harness checks; packaged Electron proof runs only in hosted macOS CI.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeEvents from "node:events";
import * as NodeCrypto from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  processAbsence,
  probePackagedIdentity,
  qualificationCancellation,
  verifyPackagedIdentity,
  withSmokeScratch,
  runJob,
} from "./desktop-worker-smoke.ts";

const fixtures = new Set<string>();
afterEach(async () => {
  for (const root of fixtures) {
    await NodeFSP.rm(root, { recursive: true, force: true });
    fixtures.delete(root);
  }
});

async function fixture() {
  const parent =
    process.env.JONES_DESKTOP_SMOKE_TEST_ROOT ??
    NodePath.join(NodeOS.homedir(), ".cache", "jones-updater-test-fixtures");
  await NodeFSP.mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await NodeFSP.mkdtemp(NodePath.join(parent, "desktop-smoke-harness-"));
  fixtures.add(root);
  return root;
}

async function protocolFixture() {
  const root = await fixture();
  const entry = NodePath.join(root, "protocol-worker.cjs");
  await NodeFSP.writeFile(
    entry,
    `
      const os = require('node:os');
      os.setPriority(os.constants.priority.PRIORITY_LOW);
      process.once('message', request => {
        const jobId = request.job?.token;
        if (request.protocol !== 2 || !/^[a-f0-9-]{36}$/.test(jobId ?? '')) {
          process.send({ type: 'error', jobId: jobId ?? '', error: { name: 'BadRequest' } }, () => process.disconnect());
          return;
        }
        const events = JSON.parse(process.env.SYNTHETIC_WORKER_EVENTS ?? '[]');
        const sendEvents = () => {
          for (const event of events) process.send({ jobId, ...event });
        };
        const afterAdmission = process.env.SYNTHETIC_EVENTS_AFTER_ADMISSION === '1';
        if (!afterAdmission) sendEvents();
        if (request.job.kind !== 'prepare') {
          process.send({ type: 'result', jobId: process.env.SYNTHETIC_REPLY_JOB ?? jobId, value: { status: 'absent' } }, () => process.disconnect());
          return;
        }
        process.once('message', admission => {
          if (afterAdmission) sendEvents();
          const matched = admission.type === 'admit' && admission.jobId === jobId && admission.decision === 'continue';
          process.send({ type: 'result', jobId, value: { admitted: matched } }, () => process.disconnect());
        });
        process.send({ type: 'admit-request', jobId });
      });
    `,
  );
  return {
    root,
    runtime: { executable: process.execPath, entry, env: { PATH: process.env.PATH } },
  };
}

function prepareJob(root: string) {
  return {
    kind: "prepare",
    candidate: {
      schema: 1,
      repository: "Jones-Systems/Jones-Code",
      source: "a".repeat(40),
      tree: "b".repeat(40),
      installedSource: "c".repeat(40),
      workflow: "synthetic",
      workflowId: 1,
      runId: 1,
      runAttempt: 1,
      ciRunId: 1,
      artifactId: 1,
      artifactName: "synthetic",
      artifactDigest: "d".repeat(64),
      artifactBytes: 2,
      expiresAt: "2099-01-01T00:00:00Z",
      version: "1.2.3",
      platform: "darwin",
      architecture: "arm64",
    },
    roots: { artifacts: root, apps: root },
    platform: "darwin",
  } as const;
}

const sample = {
  type: "download-progress",
  progress: { receivedBytes: 1, totalBytes: 2, bytesPerSecond: 1, stalled: false },
};

describe("desktop packaged-worker qualification harness", () => {
  it("binds external protocol-v2 requests and joins copy admission before accepting a result", async () => {
    const { root, runtime } = await protocolFixture();
    const jobs: Parameters<typeof runJob>[2] = [];
    const reply = await runJob(runtime, prepareJob(root), jobs, new AbortController().signal);
    expect(reply).toMatchObject({ type: "result", value: { admitted: true } });
    expect(jobs[0]).toMatchObject({
      phases: ["verifying"],
      childAbsence: "pass",
      groupAbsence: "pass",
      forcedCleanup: false,
    });
    const absent = await runJob(
      runtime,
      { kind: "reclaim", updatesRoot: root, handle: "a".repeat(64) },
      jobs,
      new AbortController().signal,
    );
    expect(absent).toMatchObject({ type: "result", value: { status: "absent" } });
    expect(jobs[0]!.jobId).not.toBe(jobs[1]!.jobId);
    expect(jobs[1]).toMatchObject({
      phases: [],
      childAbsence: "pass",
      groupAbsence: "pass",
      forcedCleanup: false,
    });
    await expect(
      runJob(
        { ...runtime, env: { ...runtime.env, SYNTHETIC_REPLY_JOB: "other-job" } },
        { kind: "reclaim", updatesRoot: root, handle: "a".repeat(64) },
        jobs,
        new AbortController().signal,
      ),
    ).rejects.toThrow("Unknown packaged worker IPC message");
    expect(jobs[2]?.reply).toBeUndefined();
  });

  it("accepts download progress and its clear before copy admission", async () => {
    const { root, runtime } = await protocolFixture();
    const jobs: Parameters<typeof runJob>[2] = [];
    const events = [sample, { ...sample, progress: null }];
    await expect(
      runJob(
        { ...runtime, env: { ...runtime.env, SYNTHETIC_WORKER_EVENTS: JSON.stringify(events) } },
        prepareJob(root),
        jobs,
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ type: "result", value: { admitted: true } });
    expect(jobs[0]).toMatchObject({
      phases: ["verifying"],
      reply: "result",
      childAbsence: "pass",
      groupAbsence: "pass",
      forcedCleanup: false,
    });
  });

  it.each([
    {
      case: "malformed progress",
      message: { ...sample, progress: { ...sample.progress, receivedBytes: -1 } },
    },
    { case: "progress without a payload", message: { type: sample.type } },
    { case: "progress for another job", message: { ...sample, jobId: "other-job" } },
    { case: "progress after copy admission", message: sample, afterAdmission: true },
    { case: "progress on a reclaim job", message: sample, reclaim: true },
    { case: "an unknown IPC message", message: { type: "unknown" } },
  ])("rejects $case", async ({ message, afterAdmission, reclaim }) => {
    const { root, runtime } = await protocolFixture();
    await expect(
      runJob(
        {
          ...runtime,
          env: {
            ...runtime.env,
            SYNTHETIC_WORKER_EVENTS: JSON.stringify([message]),
            ...(afterAdmission ? { SYNTHETIC_EVENTS_AFTER_ADMISSION: "1" } : {}),
          },
        },
        reclaim ? { kind: "reclaim", updatesRoot: root, handle: "a".repeat(64) } : prepareJob(root),
        [],
        new AbortController().signal,
      ),
    ).rejects.toThrow("Unknown packaged worker IPC message");
  });

  const expected = {
    source: "a".repeat(40),
    tree: "b".repeat(40),
    version: "1.2.3-preview.20261022.1.1",
  };
  const identity = {
    metadata: {
      version: expected.version,
      jonesSource: {
        repository: "Jones-Systems/Jones-Code",
        sha: expected.source,
        tree: expected.tree,
      },
    },
    electron: "42.0.0",
    platform: "darwin",
    arch: "arm64",
    workerEntry: "apps/desktop/dist-electron/jones/updates/jonesStagingWorker.cjs",
    workerSha256: "c".repeat(64),
  };

  it("probes the packaged desktop subtree and retains a missing-entry diagnostic", async () => {
    const root = await fixture();
    // Portable directory fixture matches build-desktop-artifact's app layout; hosted CI proves ASAR/Electron.
    const asar = NodePath.join(root, "app.asar");
    const entry = NodePath.join(
      asar,
      "apps/desktop/dist-electron/jones/updates/jonesStagingWorker.cjs",
    );
    const worker = "process.exitCode = 0;\n";
    await NodeFSP.mkdir(NodePath.dirname(entry), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(asar, "package.json"), JSON.stringify(identity.metadata));
    await NodeFSP.writeFile(entry, worker);
    const env = { PATH: process.env.PATH };
    await expect(probePackagedIdentity(process.execPath, asar, env)).resolves.toMatchObject({
      metadata: identity.metadata,
      workerEntry: identity.workerEntry,
      workerSha256: NodeCrypto.createHash("sha256").update(worker).digest("hex"),
    });
    await NodeFSP.unlink(entry);
    await expect(probePackagedIdentity(process.execPath, asar, env)).rejects.toThrow(/ENOENT/);
  });

  it("requires packaged Electron and the desktop entry bound to the exact source, tree and version", () => {
    expect(() => verifyPackagedIdentity(identity, expected)).not.toThrow();
    for (const invalid of [
      { ...identity, electron: undefined },
      { ...identity, platform: "linux" },
      { ...identity, arch: "x64" },
      { ...identity, workerEntry: "apps/server/dist/bin.mjs" },
      { ...identity, workerSha256: "" },
      { ...identity, metadata: { ...identity.metadata, version: "different" } },
      ...["repository", "sha", "tree"].map((field) => ({
        ...identity,
        metadata: {
          ...identity.metadata,
          jonesSource: { ...identity.metadata.jonesSource, [field]: "different" },
        },
      })),
    ])
      expect(() => verifyPackagedIdentity(invalid, expected)).toThrow("binding failed");
  });

  it("counts only ESRCH as absence for a captured child or process group", () => {
    for (const pid of [42, -42]) {
      expect(processAbsence(pid, () => true)).toBe("fail");
      expect(
        processAbsence(pid, () => {
          throw Object.assign(new Error(), { code: "ESRCH" });
        }),
      ).toBe("pass");
      expect(
        processAbsence(pid, () => {
          throw Object.assign(new Error(), { code: "EPERM" });
        }),
      ).toBe("unknown");
    }
  });

  it("removes exact success and failure roots while preserving the original failure", async () => {
    const parent = await fixture();
    const sentinel = NodePath.join(parent, "sibling-evidence");
    await NodeFSP.writeFile(sentinel, "preserved");
    const failure = new Error("deliberate job failure");
    const roots: string[] = [];
    for (const fail of [false, true]) {
      const operation = withSmokeScratch(parent, async (root) => {
        roots.push(root);
        await NodeFSP.writeFile(NodePath.join(root, "owned"), "fixture");
        if (fail) throw failure;
        return "success";
      });
      if (fail) await expect(operation).rejects.toBe(failure);
      else await expect(operation).resolves.toBe("success");
    }
    for (const root of roots)
      await expect(NodeFSP.lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await NodeFSP.readFile(sentinel, "utf8")).toBe("preserved");
  });

  it("keeps overlapping invocations independent", async () => {
    const parent = await fixture();
    await withSmokeScratch(parent, async (outer) => {
      await NodeFSP.writeFile(NodePath.join(outer, "owned"), "outer");
      await withSmokeScratch(parent, async (inner) => {
        expect(inner).not.toBe(outer);
        await NodeFSP.writeFile(NodePath.join(inner, "owned"), "inner");
      });
      expect(await NodeFSP.readFile(NodePath.join(outer, "owned"), "utf8")).toBe("outer");
    });
    expect(await NodeFSP.readdir(parent)).toEqual([]);
  });

  it("preserves the root and both failures when mount or process absence is unknown", async () => {
    const parent = await fixture();
    const primary = new Error("job failed");
    const cleanup = new Error("captured process-group absence unknown");
    let owned: string | undefined;
    const result = await withSmokeScratch(
      parent,
      async (root) => {
        owned = root;
        await NodeFSP.writeFile(NodePath.join(root, "evidence"), "retained");
        throw primary;
      },
      async () => {
        throw cleanup;
      },
    ).catch((cause: unknown) => cause);
    expect(result).toBeInstanceOf(AggregateError);
    expect((result as AggregateError).errors).toEqual([primary, cleanup]);
    expect(await NodeFSP.readFile(NodePath.join(owned!, "evidence"), "utf8")).toBe("retained");
  });

  it("fails a successful job when cleanup cannot be proved", async () => {
    const parent = await fixture();
    const cleanup = new Error("mount absence unknown");
    await expect(
      withSmokeScratch(
        parent,
        async () => "success",
        async () => {
          throw cleanup;
        },
      ),
    ).rejects.toBe(cleanup);
    expect(await NodeFSP.readdir(parent)).toHaveLength(1);
  });

  it.each(["SIGTERM", "SIGINT"])(
    "routes %s through failure cleanup and removes its handlers",
    async (signal) => {
      const parent = await fixture();
      const events = new NodeEvents.EventEmitter();
      const cancellation = qualificationCancellation(events);
      try {
        await expect(
          withSmokeScratch(parent, async (root) => {
            await NodeFSP.writeFile(NodePath.join(root, "owned"), "fixture");
            events.emit(signal);
            cancellation.signal.throwIfAborted();
          }),
        ).rejects.toThrow("qualification cancelled");
        expect(await NodeFSP.readdir(parent)).toEqual([]);
      } finally {
        cancellation.dispose();
      }
      expect(events.listenerCount("SIGTERM")).toBe(0);
      expect(events.listenerCount("SIGINT")).toBe(0);
    },
  );
});
