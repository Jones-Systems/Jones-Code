/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import {
  admitStageReplacement,
  stageReplacementAuthority,
} from "../fleetUpdates/stageReplacementAuthority.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  currentQualifiedRuntimeBinding,
  qualifiedPayloadDigest,
  type QualifiedRuntimeReceipt,
  type StagedQualifiedRuntime,
} from "../cloud/qualifiedRuntime.ts";
import {
  replaceStagedSelection,
  retainStagedSelection,
  restoreStagedSelection,
  retireStagedSelection,
  selectionPath,
  stageRetirementAuthoritySettled,
  type StageReplacementAuthority,
} from "./stagedSelection.ts";
import { createFleetHostStore } from "../fleetUpdates/store.ts";

import {
  assertStageNotRevoked,
  confirmNativeStageRevocation,
  hasNativeStageRevocation,
  retireNativeStage,
} from "./stageRevocation.ts";
import {
  operationBinding,
  publishUpdateOperationSettlement,
  reconcileUpdateOperation,
  reserveUpdateOperation,
  writeFailedUpdateOperation,
} from "./launcherOperation.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof NodeFSP>();
  return {
    ...original,
    opendir: vi.fn(original.opendir),
    lstat: vi.fn(original.lstat),
    open: vi.fn(original.open),
  };
});

const roots: string[] = [];
afterEach(async () => {
  const original = await vi.importActual<typeof NodeFSP>("node:fs/promises");
  vi.mocked(NodeFSP.opendir).mockReset().mockImplementation(original.opendir);
  vi.mocked(NodeFSP.lstat).mockReset().mockImplementation(original.lstat);
  vi.mocked(NodeFSP.open).mockReset().mockImplementation(original.open);
  for (const root of roots.splice(0)) {
    await NodeFSP.rm(root, { recursive: true, force: true });
    await expect(NodeFSP.lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
  }
});
async function fixture() {
  const allocatedRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-selection-"));
  roots.push(allocatedRoot);
  const root = await NodeFSP.realpath(allocatedRoot);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Native receipts must bind the host executing these synthetic fixtures.
  const platform = NodeOS.platform();
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Native receipts must bind the host executing these synthetic fixtures.
  const architecture = NodeOS.arch();
  if (
    (platform !== "linux" && platform !== "darwin") ||
    (architecture !== "x64" && architecture !== "arm64") ||
    (platform === "darwin" && architecture !== "arm64")
  )
    throw new Error("Synthetic staging requires a supported native runtime host.");
  const workflow =
    platform === "darwin"
      ? ".github/workflows/artifact-cli-mac.yml"
      : ".github/workflows/artifact-cli-linux.yml";
  await NodeFSP.mkdir(NodePath.join(root, "userdata"));
  await NodeFSP.writeFile(NodePath.join(root, "userdata", "statev2.sqlite"), "unchanged-state");
  await NodeFSP.writeFile(NodePath.join(root, "userdata", "environment-id"), "own-environment");
  const baseline = "0.0.0-preview.20261002.1.1",
    version = "0.0.0-preview.20261002.2.1";
  let candidate: QualifiedRuntimeReceipt | undefined;
  for (const [current, source] of [
    [baseline, "a"],
    [version, "b"],
  ] as const) {
    const runtime = NodePath.join(root, "runtime", "versions", current);
    await NodeFSP.mkdir(runtime, { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(NodePath.join(runtime, "t3"), `#!/bin/sh\necho ${source}\n`, {
      mode: 0o700,
    });
    const receipt: QualifiedRuntimeReceipt = {
      protocol: 1,
      repository: "Jones-Systems/Jones-Code",
      channel: "jones-main",
      sourceSha: source.repeat(40),
      sourceTree: "c".repeat(40),
      installedSourceSha: "a".repeat(40),
      runId: 2,
      runAttempt: 1,
      artifactId: 3,
      workflow,
      artifactDigest: `sha256:${"d".repeat(64)}`,
      archiveSha256: "e".repeat(64),
      platform,
      architecture,
      version: current,
      payloadSha256: await qualifiedPayloadDigest(runtime, platform, workflow),
    };
    await NodeFSP.writeFile(
      NodePath.join(runtime, ".jones-runtime-receipt.json"),
      JSON.stringify(receipt),
      { mode: 0o600 },
    );
    if (current === version) candidate = receipt;
  }
  const selection: StagedQualifiedRuntime = {
    protocol: 1,
    stagedHandle: NodeCrypto.randomUUID(),
    binding: await currentQualifiedRuntimeBinding(root, baseline),
    receipt: candidate!,
  };
  await NodeFSP.mkdir(NodePath.join(root, "runtime", "staged-updates"), { mode: 0o700 });
  await NodeFSP.writeFile(
    NodePath.join(root, "runtime", "staged-updates", `${selection.stagedHandle}.json`),
    JSON.stringify(selection),
    { mode: 0o600 },
  );
  return { root, baseline, selection };
}

describe("durable native staging selection", () => {
  it("restores the exact handle after checker restart without changing live state", async () => {
    const f = await fixture();
    await retainStagedSelection(f.selection);
    await retainStagedSelection(f.selection);
    expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.selection);
    expect(
      await NodeFSP.readFile(NodePath.join(f.root, "userdata", "statev2.sqlite"), "utf8"),
    ).toBe("unchanged-state");
    await expect(
      retainStagedSelection({ ...f.selection, stagedHandle: NodeCrypto.randomUUID() }),
    ).rejects.toThrow("preserved");
    expect((await restoreStagedSelection(f.root, f.baseline))?.stagedHandle).toBe(
      f.selection.stagedHandle,
    );
  });
  it("holds a retained stage if its payload or native binding changes", async () => {
    const f = await fixture();
    await retainStagedSelection(f.selection);
    await NodeFSP.appendFile(
      NodePath.join(f.root, "runtime", "versions", f.selection.receipt.version, "t3"),
      "changed",
    );
    await expect(restoreStagedSelection(f.root, f.baseline)).rejects.toThrow("changed");
    await NodeFSP.writeFile(
      NodePath.join(f.root, "userdata", "environment-id"),
      "another-environment",
    );
    expect(await restoreStagedSelection(f.root, f.baseline)).toBeUndefined();
  });
});

it("retires an exact selection pointer while retaining its qualified receipt and payload", async () => {
  const f = await fixture();
  await retainStagedSelection(f.selection);
  const expected = {
    environmentId: f.selection.binding.environmentId,
    expectedInstalledSource: f.selection.binding.activeSourceSha,
    targetSource: f.selection.receipt.sourceSha,
    stagedHandle: f.selection.stagedHandle,
  };
  await expect(
    retireStagedSelection(f.root, f.baseline, { ...expected, stagedHandle: "other" }),
  ).rejects.toThrow("preserved");
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.selection);
  await retireStagedSelection(f.root, f.baseline, expected);
  await retireStagedSelection(f.root, f.baseline, expected);
  expect(await restoreStagedSelection(f.root, f.baseline)).toBeUndefined();
  expect(
    JSON.parse(
      await NodeFSP.readFile(
        NodePath.join(f.root, "runtime", "staged-updates", `${f.selection.stagedHandle}.json`),
        "utf8",
      ),
    ),
  ).toEqual(f.selection);
  expect(
    await NodeFSP.readFile(
      NodePath.join(f.root, "runtime", "versions", f.selection.receipt.version, "t3"),
      "utf8",
    ),
  ).toContain("echo b");
});

// Generate released revocation files lazily; keep real stage/pointer publication and
// tiny malformed-tail fixtures on disk under the existing afterEach cleanup owner.
async function streamedRevocations(f: Awaited<ReturnType<typeof fixture>>, count: number) {
  const original = await vi.importActual<typeof NodeFSP>("node:fs/promises");
  const path = NodePath.join(f.root, "runtime", "jones-update-revocations");
  await NodeFSP.mkdir(path, { mode: 0o700 });
  const sample = NodePath.join(f.root, "revocation-template");
  await NodeFSP.writeFile(sample, "{}", { mode: 0o600 });
  const stat = await original.lstat(sample);
  const id = (index: number) =>
    `${index.toString(16).padStart(8, "0")}-1234-4234-8234-123456789abc`;
  const indexOf = (file: unknown) => {
    if (typeof file !== "string" || NodePath.dirname(file) !== path) return undefined;
    const index = Number.parseInt(NodePath.basename(file).slice(0, 8), 16);
    return index < count && NodePath.basename(file) === `${id(index)}.json` ? index : undefined;
  };
  const counters = { reads: 0, active: 0, peak: 0, unread: 0, lead: 0, walks: 0, closed: 0 };
  vi.mocked(NodeFSP.opendir).mockImplementation(async (...args) => {
    if (String(args[0]) !== path) return original.opendir(...args);
    counters.walks++;
    return {
      async *[Symbol.asyncIterator]() {
        try {
          for (let i = 0; i < count; i++) {
            counters.unread++;
            counters.lead = Math.max(counters.lead, counters.unread);
            yield { name: `${id(i)}.json`, isFile: () => true };
          }
          for await (const entry of await original.opendir(path)) yield entry;
        } finally {
          counters.closed++;
        }
      },
    } as unknown as Awaited<ReturnType<typeof NodeFSP.opendir>>;
  });
  vi.mocked(NodeFSP.lstat).mockImplementation(async (...args) => {
    vi.mocked(NodeFSP.lstat).mockClear();
    return indexOf(args[0]) === undefined ? original.lstat(...args) : stat;
  });
  vi.mocked(NodeFSP.open).mockImplementation(async (...args) => {
    vi.mocked(NodeFSP.open).mockClear();
    const index = indexOf(args[0]);
    if (index === undefined) return original.open(...args);
    counters.unread = 0;
    counters.reads++;
    counters.active++;
    counters.peak = Math.max(counters.peak, counters.active);
    const bytes = Buffer.from(
      JSON.stringify({
        schema: 1,
        operationId: id(index),
        binding: { ...operationBinding(f.selection), stagedHandle: `retired-${index}` },
      }),
    );
    return {
      stat: async () => stat,
      read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
        bytesRead: bytes.copy(buffer, offset, position, position + length),
        buffer,
      }),
      close: async () => {
        counters.active--;
      },
    } as unknown as Awaited<ReturnType<typeof NodeFSP.open>>;
  });
  return { path, id, counters };
}

it.each([4096, 4097])(
  "validates %i revocations with bounded streaming and permits unrelated stage retirement",
  async (count) => {
    const f = await fixture();
    await retainStagedSelection(f.selection);
    const { path, id, counters } = await streamedRevocations(f, count);
    await assertStageNotRevoked(f.root, f.selection.stagedHandle);
    await expect(assertStageNotRevoked(f.root, `retired-${count - 1}`)).rejects.toThrow(
      "durably retired",
    );
    await expect(assertStageNotRevoked(f.root, "unrelated", id(count - 1))).rejects.toThrow(
      "durably retired",
    );
    const input = {
      operationId: "12345678-1234-4234-8234-123456789abc",
      ...operationBinding(f.selection),
    };
    await expect(
      retireNativeStage(f.root, f.baseline, undefined, { ...input, operationId: id(count - 1) }),
    ).rejects.toThrow("already names another immutable binding");
    expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.selection);
    await retireNativeStage(f.root, f.baseline, undefined, input);
    expect(
      JSON.parse(await NodeFSP.readFile(NodePath.join(path, `${input.operationId}.json`), "utf8")),
    ).toEqual({
      schema: 1,
      operationId: input.operationId,
      binding: operationBinding(f.selection),
    });
    expect(await restoreStagedSelection(f.root, f.baseline)).toBeUndefined();
    await expect(assertStageNotRevoked(f.root, input.stagedHandle)).rejects.toThrow(
      "durably retired",
    );
    expect(counters.reads).toBeGreaterThanOrEqual(count * 6);
    expect(counters.reads).toBeLessThanOrEqual(count * 8);
    expect(counters.peak).toBe(1);
    expect(counters.active).toBe(0);
    expect(counters.lead).toBe(1);
    expect(counters.closed).toBe(counters.walks);
  },
);

it.each(["malformed", "public", "symlink", "unknown", "interrupted"])(
  "holds %s revocation evidence after the old cap before pointer mutation or admission",
  async (damage) => {
    const f = await fixture();
    await retainStagedSelection(f.selection);
    const { path, counters } = await streamedRevocations(f, 4097);
    const input = {
      operationId: "12345678-1234-4234-8234-123456789abc",
      ...operationBinding(f.selection),
    };
    const tail = NodePath.join(path, `${input.operationId}.json`);
    const row = JSON.stringify({
      schema: 1,
      operationId: input.operationId,
      binding: operationBinding(f.selection),
    });
    if (damage === "interrupted") {
      const walk = vi.mocked(NodeFSP.opendir).getMockImplementation()!;
      vi.mocked(NodeFSP.opendir).mockImplementation(async (...args) => {
        const directory = await walk(...args);
        if (String(args[0]) !== path) return directory;
        return {
          async *[Symbol.asyncIterator]() {
            for await (const entry of directory) yield entry;
            throw new Error("injected incomplete revocation traversal");
          },
        } as unknown as Awaited<ReturnType<typeof NodeFSP.opendir>>;
      });
    } else if (damage === "symlink") {
      const target = NodePath.join(f.root, "revocation-copy");
      await NodeFSP.writeFile(target, row, { mode: 0o600 });
      await NodeFSP.symlink(target, tail);
    } else {
      await NodeFSP.writeFile(
        damage === "unknown" ? NodePath.join(path, "unknown-entry") : tail,
        damage === "malformed" ? "{" : row,
        { mode: damage === "public" ? 0o644 : 0o600 },
      );
    }
    // A restrictive host umask must not turn the public-file fixture into a private file.
    if (damage === "public") {
      await NodeFSP.chmod(tail, 0o644);
      expect((await NodeFSP.stat(tail)).mode & 0o777).toBe(0o644);
    }
    await expect(assertStageNotRevoked(f.root, f.selection.stagedHandle)).rejects.toThrow();
    await expect(retireNativeStage(f.root, f.baseline, undefined, input)).rejects.toThrow();
    expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.selection);
    expect(counters.reads).toBe(4097 * 2);
    expect(counters.active).toBe(0);
    expect(counters.closed).toBe(counters.walks);
  },
);

it("persists exact revocation before retirement and safely replays a lost reply", async () => {
  const f = await fixture();
  await retainStagedSelection(f.selection);
  const input = {
    operationId: "12345678-1234-4234-8234-123456789abc",
    ...operationBinding(f.selection),
  };
  await retireNativeStage(f.root, f.baseline, undefined, input);
  await retireNativeStage(f.root, f.baseline, undefined, input);
  expect(await restoreStagedSelection(f.root, f.baseline)).toBeUndefined();
  await expect(assertStageNotRevoked(f.root, input.stagedHandle)).rejects.toThrow(
    "durably retired",
  );
  await expect(
    retireNativeStage(f.root, f.baseline, undefined, { ...input, targetSource: "f".repeat(40) }),
  ).rejects.toThrow("binding");
  const replacement = { ...f.selection, stagedHandle: NodeCrypto.randomUUID() };
  await NodeFSP.writeFile(
    NodePath.join(f.root, "runtime", "staged-updates", `${replacement.stagedHandle}.json`),
    JSON.stringify(replacement),
    { mode: 0o600 },
  );
  await expect(
    retireNativeStage(f.root, f.baseline, undefined, {
      ...input,
      stagedHandle: replacement.stagedHandle,
    }),
  ).rejects.toThrow("already names another");
  await expect(
    assertStageNotRevoked(f.root, replacement.stagedHandle, input.operationId),
  ).rejects.toThrow("durably retired");
  await assertStageNotRevoked(f.root, replacement.stagedHandle);
  expect(
    await NodeFSP.readFile(
      NodePath.join(f.root, "runtime", "versions", f.selection.receipt.version, "t3"),
      "utf8",
    ),
  ).toContain("echo b");
});

it("keeps a torn scratch write out of the authoritative revocation scan", async () => {
  const f = await fixture();
  await retainStagedSelection(f.selection);
  const input = { operationId: NodeCrypto.randomUUID(), ...operationBinding(f.selection) };
  const runtime = NodePath.join(f.root, "runtime");
  const directory = NodePath.join(runtime, "jones-update-revocations");
  const orphan = NodePath.join(runtime, `.jones-revocation-${NodeCrypto.randomUUID()}.tmp`);
  const original = await vi.importActual<typeof NodeFSP>("node:fs/promises");
  vi.mocked(NodeFSP.open).mockImplementation(async (...args) => {
    const file = await original.open(...args);
    if (String(args[0]).startsWith(NodePath.join(runtime, ".jones-revocation-")))
      vi.spyOn(file, "writeFile").mockImplementation(async () => {
        await file.write("{");
        throw new Error("torn scratch write");
      });
    return file;
  });

  await expect(retireNativeStage(f.root, f.baseline, undefined, input)).rejects.toThrow(
    "torn scratch write",
  );
  expect(await NodeFSP.readdir(directory)).toEqual([]);
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.selection);
  // Simulate abrupt process exit before it could clean up its scratch inode.
  await NodeFSP.writeFile(orphan, "{", { mode: 0o600 });
  await assertStageNotRevoked(f.root, f.selection.stagedHandle);
  await assertStageNotRevoked(f.root, NodeCrypto.randomUUID());
  vi.mocked(NodeFSP.open).mockImplementation(original.open);
  await retireNativeStage(f.root, f.baseline, undefined, input);
  expect(await NodeFSP.readdir(directory)).toEqual([`${input.operationId}.json`]);
  expect(await NodeFSP.readFile(orphan, "utf8")).toBe("{");
});

it("keeps the pointer until an exact linked revocation is durably confirmed", async () => {
  const f = await fixture();
  await retainStagedSelection(f.selection);
  const input = { operationId: NodeCrypto.randomUUID(), ...operationBinding(f.selection) };
  const directory = NodePath.join(f.root, "runtime", "jones-update-revocations");
  const original = await vi.importActual<typeof NodeFSP>("node:fs/promises");
  const failSync = vi.fn(async () => {
    throw new Error("revocation fsync reply lost");
  });
  vi.mocked(NodeFSP.open).mockImplementation(async (...args) => {
    const file = await original.open(...args);
    if (args[0] === directory) vi.spyOn(file, "sync").mockImplementation(failSync);
    return file;
  });

  await expect(retireNativeStage(f.root, f.baseline, undefined, input)).rejects.toThrow(
    "revocation fsync reply lost",
  );
  expect(failSync).toHaveBeenCalledTimes(2);
  expect(await hasNativeStageRevocation(input.operationId, f.selection)).toBe(true);
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.selection);
  await assertStageNotRevoked(f.root, NodeCrypto.randomUUID());

  vi.mocked(NodeFSP.open).mockImplementation(original.open);
  await retireNativeStage(f.root, f.baseline, undefined, input);
  expect(await NodeFSP.readdir(directory)).toEqual([`${input.operationId}.json`]);
  expect(await restoreStagedSelection(f.root, f.baseline)).toBeUndefined();
});

it("permits retirement after settlement while refusing reuse of the accepted operation", async () => {
  const f = await fixture();
  await retainStagedSelection(f.selection);
  const operationId = "12345678-1234-4234-8234-123456789abc";
  const failed = {
    id: operationId,
    status: "failed" as const,
    reason: "launcher-restarted",
    fromVersion: f.baseline,
    targetVersion: f.selection.receipt.version,
    qualified: f.selection,
  };
  await reserveUpdateOperation(f.root, operationId, operationBinding(f.selection));
  const digests = await writeFailedUpdateOperation(f.root, failed);
  const input = {
    operationId: "32345678-1234-4234-8234-123456789abc",
    ...operationBinding(f.selection),
  };
  await expect(retireNativeStage(f.root, f.baseline, failed, input)).rejects.toMatchObject({
    code: "failed-operation-unsettled",
    operationId,
  });
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.selection);
  await publishUpdateOperationSettlement(f.root, {
    schema: 1,
    operationId,
    basis: "launcher-recorded",
    status: "failed",
    settlement: "no-effect",
    ...digests,
    evidence: {
      phaseAtFailure: "accepted",
      nativeReason: "launcher-restarted",
      candidateStarted: false,
      activeVersion: f.baseline,
      activeSourceSha: f.selection.binding.activeSourceSha,
      recoveryPayload: "absent",
      restorePending: false,
      cause: null,
      writerLauncherVersion: f.baseline,
      recordedAt: "2026-10-23T04:00:00.000Z",
    },
  });
  await expect(
    retireNativeStage(f.root, f.baseline, failed, { ...input, operationId }),
  ).rejects.toThrow("may have been accepted");
  await retireNativeStage(f.root, f.baseline, failed, input);
  expect(await restoreStagedSelection(f.root, f.baseline)).toBeUndefined();
  expect(await reconcileUpdateOperation(f.root, operationId, undefined)).toMatchObject({
    state: "blocked",
    updateId: operationId,
    settlement: { basis: "launcher-recorded" },
  });
  expect(await NodeFSP.readFile(NodePath.join(f.root, "userdata", "statev2.sqlite"), "utf8")).toBe(
    "unchanged-state",
  );
});

it("preserves a stage after ambiguous native acceptance or revocation publication", async () => {
  const f = await fixture();
  await retainStagedSelection(f.selection);
  const input = {
    operationId: "12345678-1234-4234-8234-123456789abc",
    ...operationBinding(f.selection),
  };
  const revocations = NodePath.join(f.root, "runtime", "jones-update-revocations");
  await NodeFSP.mkdir(revocations);
  await NodeFSP.writeFile(NodePath.join(revocations, `${input.operationId}.json`), "{", {
    mode: 0o600,
  });
  await expect(retireNativeStage(f.root, f.baseline, undefined, input)).rejects.toThrow();
  await expect(assertStageNotRevoked(f.root, input.stagedHandle)).rejects.toThrow();
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.selection);
  await reserveUpdateOperation(f.root, input.operationId, operationBinding(f.selection));
  await expect(retireNativeStage(f.root, f.baseline, undefined, input)).rejects.toThrow(
    "may have been accepted",
  );
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.selection);
});

it("retries directory durability after a pointer removal succeeded but fsync failed", async () => {
  const f = await fixture();
  await retainStagedSelection(f.selection);
  const expected = {
    environmentId: f.selection.binding.environmentId,
    expectedInstalledSource: f.selection.binding.activeSourceSha,
    targetSource: f.selection.receipt.sourceSha,
    stagedHandle: f.selection.stagedHandle,
  };
  const synced: string[] = [];
  const syncDirectory = async (directory: string) => {
    synced.push(directory);
    if (synced.length <= 2)
      throw Object.assign(new Error("injected directory fsync failure"), { code: "EIO" });
    const parent = await NodeFSP.open(directory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  };
  await expect(retireStagedSelection(f.root, f.baseline, expected, syncDirectory)).rejects.toThrow(
    "fsync failure",
  );
  expect(await restoreStagedSelection(f.root, f.baseline)).toBeUndefined();
  await expect(retireStagedSelection(f.root, f.baseline, expected, syncDirectory)).rejects.toThrow(
    "fsync failure",
  );
  await retireStagedSelection(f.root, f.baseline, expected, syncDirectory);
  expect(synced).toEqual(
    Array(3).fill(NodePath.join(f.root, "runtime", "jones-updates", "selections")),
  );
  expect(
    JSON.parse(
      await NodeFSP.readFile(
        NodePath.join(f.root, "runtime", "staged-updates", `${f.selection.stagedHandle}.json`),
        "utf8",
      ),
    ),
  ).toEqual(f.selection);
});

it("reestablishes pointer durability after publication succeeds but directory fsync fails", async () => {
  const f = await fixture();
  let attempts = 0;
  const syncDirectory = async (directory: string) => {
    attempts += 1;
    if (attempts < 3) throw new Error("injected pointer fsync failure");
    const parent = await NodeFSP.open(directory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  };
  await expect(retainStagedSelection(f.selection, syncDirectory)).rejects.toThrow(
    "pointer fsync failure",
  );
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.selection);
  await expect(retainStagedSelection(f.selection, syncDirectory)).rejects.toThrow(
    "pointer fsync failure",
  );
  await retainStagedSelection(f.selection, syncDirectory);
  expect(attempts).toBe(3);
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.selection);
});

const admitReplacement = async (
  _next: StagedQualifiedRuntime,
  _authority: StageReplacementAuthority,
  dispatch?: () => Promise<void>,
) => {
  await dispatch?.();
};

async function replacementFixture() {
  const f = await fixture();
  const previous = f.selection;
  const version = "0.0.0-preview.20261002.3.1";
  const runtime = NodePath.join(f.root, "runtime", "versions", version);
  await NodeFSP.mkdir(runtime);
  await NodeFSP.writeFile(NodePath.join(runtime, "t3"), "#!/bin/sh\necho replacement\n", {
    mode: 0o700,
  });
  const receipt = {
    ...previous.receipt,
    sourceSha: "f".repeat(40),
    version,
    payloadSha256: await qualifiedPayloadDigest(
      runtime,
      previous.receipt.platform,
      previous.receipt.workflow,
    ),
  };
  await NodeFSP.writeFile(
    NodePath.join(runtime, ".jones-runtime-receipt.json"),
    JSON.stringify(receipt),
    { mode: 0o600 },
  );
  const next = { ...previous, stagedHandle: NodeCrypto.randomUUID(), receipt };
  await NodeFSP.writeFile(
    NodePath.join(f.root, "runtime", "staged-updates", `${next.stagedHandle}.json`),
    JSON.stringify(next),
    { mode: 0o600 },
  );
  await retainStagedSelection(previous);
  const retirement: Parameters<typeof replaceStagedSelection>[1] = {
    operationId: NodeCrypto.randomUUID(),
    environmentId: previous.binding.environmentId,
    currentVersion: previous.binding.activeVersion,
    expectedInstalledSource: previous.binding.activeSourceSha,
    targetSource: previous.receipt.sourceSha,
    stagedHandle: previous.stagedHandle,
  };
  const retire = (input: typeof retirement) =>
    retireNativeStage(f.root, f.baseline, undefined, input);
  const options = { mode: "receipt", retainVerification: false } as const;
  const replay = {
    retire,
    authority: { kind: "local" } as const,
    admit: admitReplacement,
    assertAvailable: (selection: StagedQualifiedRuntime) =>
      assertStageNotRevoked(f.root, selection.stagedHandle),
    retirementRecorded: hasNativeStageRevocation,
  };
  return { ...f, previous, next, retirement, retire, options, replay };
}

async function automaticReplacementFixture() {
  const f = await replacementFixture();
  const store = createFleetHostStore(f.root);
  const enrollment = await store.editEnrollment(() => ({
    enrollmentId: NodeCrypto.randomUUID(),
    environmentId: EnvironmentId.make(f.next.binding.environmentId),
    enabled: true,
    continueRunningThreads: true,
  }));
  const leader = {
    enrollmentId: enrollment.enrollmentId,
    committedSource: f.next.receipt.sourceSha,
    committedTree: f.next.receipt.sourceTree,
    publishedAt: "2026-10-02T00:00:00.000Z",
    revision: "9".repeat(64),
  };
  const follower = await store.editFollower(() => ({
    schema: 1,
    leader,
    operation: null,
    lastAutomaticActivationAt: null,
  }));
  const authority = stageReplacementAuthority({
    origin: "automatic",
    environmentId: enrollment.environmentId,
    source: leader.committedSource,
    tree: leader.committedTree,
    enrollment,
    follower,
  });
  if (authority?.kind !== "automatic-leader") throw new Error("Missing fixture authority.");
  const replay = {
    ...f.replay,
    authority,
    confirmRetirementOrdering: async () => true,
    admit: (
      next: StagedQualifiedRuntime,
      selected: StageReplacementAuthority,
      dispatch?: () => Promise<void>,
    ) => admitStageReplacement(store, next, selected, dispatch),
  };
  return { ...f, store, enrollment, leader, follower, replay, authority };
}

it("keeps a timed-out automatic retirement fenced until the queued native revoke is durable", async () => {
  const f = await automaticReplacementFixture();
  const pendingPath = `${selectionPath(f.previous.binding)}.replacement`;
  const release = Promise.withResolvers<void>();
  let queued: Promise<void> | undefined;
  const confirmRetirementOrdering = vi.fn(async () => queued === undefined);
  const cause = new Error("Native retirement reply timed out");
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...f.replay,
      confirmRetirementOrdering,
      onUnconfirmed: () => {},
      retire: async (input) => {
        queued = release.promise.then(() => f.retire(input));
        throw cause;
      },
    }),
  ).rejects.toBe(cause);
  expect(confirmRetirementOrdering).toHaveBeenCalledTimes(2);
  expect(await NodeFSP.lstat(pendingPath)).toBeDefined();

  const settled = () =>
    stageRetirementAuthoritySettled(
      f.root,
      f.baseline,
      f.enrollment.enrollmentId,
      undefined,
      f.options,
      {
        confirmRetirementOrdering,
        retirementRecorded: async (operationId, previous) =>
          (await confirmNativeStageRevocation(previous, operationId)) !== undefined,
      },
    );
  expect(await settled()).toBe(false);
  expect((await f.store.readEnrollment())?.enabled).toBe(true);
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.previous);

  expect(queued).toBeDefined();
  release.resolve();
  await queued;
  const original = await vi.importActual<typeof NodeFSP>("node:fs/promises");
  const revocationDirectory = NodePath.join(f.root, "runtime", "jones-update-revocations");
  vi.mocked(NodeFSP.open).mockImplementation(async (...args) => {
    const file = await original.open(...args);
    if (args[0] === revocationDirectory)
      vi.spyOn(file, "sync").mockRejectedValue(new Error("Unconfirmed revocation directory"));
    return file;
  });
  await expect(settled()).rejects.toThrow("Unconfirmed revocation directory");
  vi.mocked(NodeFSP.open).mockImplementation(original.open);
  expect(await settled()).toBe(true);
  expect(confirmRetirementOrdering).toHaveBeenCalledTimes(3);
  expect(await NodeFSP.lstat(pendingPath)).toBeDefined();
});

it("keeps the predecessor with a retirement-capable launcher that cannot prove ordering", async () => {
  const f = await automaticReplacementFixture();
  const retire = vi.fn(f.retire);
  const { confirmRetirementOrdering: _ignored, ...legacy } = f.replay;
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...legacy,
      retire,
      onUnconfirmed: () => {},
    }),
  ).rejects.toThrow("ordered native retirement proof");
  expect(retire).not.toHaveBeenCalled();
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.previous);
  await expect(
    NodeFSP.lstat(`${selectionPath(f.previous.binding)}.replacement`),
  ).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it.each(["off", "re-enrolled", "consent changed", "leader replaced", "review required"])(
  "discards an unused automatic replacement after %s only with ordered native absence",
  async (change) => {
    const f = await automaticReplacementFixture();
    const pendingPath = `${selectionPath(f.previous.binding)}.replacement`;
    await expect(
      replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
        ...f.replay,
        confirmRetirementOrdering: vi.fn(async () => false).mockResolvedValueOnce(true),
        retire: async () => {
          throw new Error("interrupted native dispatch");
        },
        onUnconfirmed: () => {},
      }),
    ).rejects.toThrow("interrupted native dispatch");
    expect(JSON.parse(await NodeFSP.readFile(pendingPath, "utf8"))).toMatchObject({
      schema: 2,
      operationId: f.retirement.operationId,
      authority: f.authority,
    });

    if (change === "off") await f.store.editEnrollment(() => ({ ...f.enrollment, enabled: false }));
    if (change === "re-enrolled") {
      const enrollmentId = NodeCrypto.randomUUID();
      await f.store.editEnrollment(() => ({ ...f.enrollment, enrollmentId }));
      await f.store.editFollower(() => ({ ...f.follower, leader: { ...f.leader, enrollmentId } }));
    }
    if (change === "consent changed")
      await f.store.editEnrollment(() => ({ ...f.enrollment, continueRunningThreads: false }));
    if (change === "leader replaced")
      await f.store.editFollower(() => ({
        ...f.follower,
        leader: { ...f.leader, revision: "7".repeat(64) },
      }));
    if (change === "review required")
      await f.store.editFollower(() => ({
        ...f.follower,
        directive: {
          enrollmentId: f.enrollment.enrollmentId,
          directiveId: NodeCrypto.randomUUID(),
          targetSource: "6".repeat(40),
          targetTree: "5".repeat(40),
          mode: "manual-review",
          issuedAt: f.leader.publishedAt,
          leaderAtIssue: f.leader,
        },
      }));

    const retire = vi.fn(f.retire);
    await expect(
      restoreStagedSelection(f.root, f.baseline, undefined, f.options, {
        ...f.replay,
        retire,
        confirmRetirementOrdering: async () => false,
      }),
    ).rejects.toThrow("ordered native retirement proof");
    expect(await NodeFSP.lstat(pendingPath)).toBeDefined();
    expect(
      await restoreStagedSelection(f.root, f.baseline, undefined, f.options, {
        ...f.replay,
        retire,
        confirmRetirementOrdering: async () => true,
      }),
    ).toEqual(f.previous);
    expect(retire).not.toHaveBeenCalled();
    await expect(NodeFSP.lstat(pendingPath)).rejects.toMatchObject({ code: "ENOENT" });
    await assertStageNotRevoked(f.root, f.previous.stagedHandle);
    await expect(
      NodeFSP.lstat(NodePath.join(f.root, "runtime", "versions", f.next.receipt.version, "t3")),
    ).resolves.toBeDefined();
  },
);

it("checks Off again before the first retirement and orders its dispatch with a later Off", async () => {
  const f = await automaticReplacementFixture();
  const retire = vi.fn(f.retire);
  const turnOff = () => f.store.editEnrollment(() => ({ ...f.enrollment, enabled: false }));
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...f.replay,
      retire,
      onUnconfirmed: () => {},
      admit: async (staged, authority, dispatch) => {
        if (dispatch !== undefined) await turnOff();
        await f.replay.admit(staged, authority, dispatch);
      },
    }),
  ).rejects.toThrow("authority for this exact staged replacement changed");
  expect(retire).not.toHaveBeenCalled();
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.previous);

  await f.store.editEnrollment(() => f.enrollment);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  const replacement = replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
    ...f.replay,
    onUnconfirmed: () => {},
    retire: async (input) => {
      entered.resolve();
      await release.promise;
      await f.retire(input);
      order.push("native revocation");
    },
  });
  await Promise.race([entered.promise, replacement]);
  const off = f.store.editEnrollment(() => {
    order.push("Off");
    return { ...f.enrollment, enabled: false };
  });
  release.resolve();
  await Promise.all([replacement, off]);
  expect(order).toEqual(["native revocation", "Off"]);
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.next);
});

it("allows legacy intent replay only for an exact recorded revocation", async () => {
  const f = await replacementFixture();
  const pending = `${selectionPath(f.previous.binding)}.replacement`;
  const writeLegacy = () =>
    NodeFSP.writeFile(
      pending,
      JSON.stringify({
        schema: 1,
        operationId: f.retirement.operationId,
        previous: f.previous,
        next: f.next,
      }),
      { mode: 0o600 },
    );
  await writeLegacy();
  const retire = vi.fn(f.retire);
  const replay = { ...f.replay, retire, confirmRetirementOrdering: async () => true };
  expect(await restoreStagedSelection(f.root, f.baseline, undefined, f.options, replay)).toEqual(
    f.previous,
  );
  expect(retire).not.toHaveBeenCalled();
  await expect(NodeFSP.lstat(pending)).rejects.toMatchObject({ code: "ENOENT" });

  await writeLegacy();
  await f.retire(f.retirement);
  expect(await restoreStagedSelection(f.root, f.baseline, undefined, f.options, replay)).toEqual(
    f.next,
  );
  expect(retire).toHaveBeenCalledExactlyOnceWith(f.retirement);
});

it("finishes an already-recorded automatic retirement after Off", async () => {
  const f = await automaticReplacementFixture();
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...f.replay,
      retirementRecorded: async () => false,
      onUnconfirmed: () => {},
      retire: async (input) => {
        await f.retire(input);
        throw new Error("completed before the reply was lost");
      },
    }),
  ).rejects.toThrow("completed before the reply was lost");
  await f.store.editEnrollment(() => ({ ...f.enrollment, enabled: false }));
  const retire = vi.fn(f.retire);
  const admit = vi.fn(f.replay.admit);
  expect(
    await restoreStagedSelection(f.root, f.baseline, undefined, f.options, {
      ...f.replay,
      retire,
      admit,
    }),
  ).toEqual(f.next);
  expect(admit).not.toHaveBeenCalled();
  expect(retire).toHaveBeenCalledExactlyOnceWith(f.retirement);
  await expect(assertStageNotRevoked(f.root, f.previous.stagedHandle)).rejects.toThrow(
    "durably retired",
  );
});

it("resumes a first automatic retirement only when the original authority still applies", async () => {
  const f = await automaticReplacementFixture();
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...f.replay,
      confirmRetirementOrdering: vi.fn(async () => false).mockResolvedValueOnce(true),
      onUnconfirmed: () => {},
      retire: async () => {
        throw new Error("launcher reply unknown");
      },
    }),
  ).rejects.toThrow("launcher reply unknown");
  const retire = vi.fn(f.retire);
  const barrier = vi.fn(async () => true);
  expect(
    await restoreStagedSelection(f.root, f.baseline, undefined, f.options, {
      ...f.replay,
      retire,
      confirmRetirementOrdering: barrier,
    }),
  ).toEqual(f.next);
  expect(barrier).toHaveBeenCalledExactlyOnceWith(f.retirement.operationId);
  expect(retire).toHaveBeenCalledExactlyOnceWith(f.retirement);
});

it("keeps the old selection when replacement verification fails before retirement", async () => {
  const f = await replacementFixture();
  await NodeFSP.appendFile(
    NodePath.join(f.root, "runtime", "versions", f.next.receipt.version, "t3"),
    "changed",
  );
  const retire = vi.fn(f.retire);
  const admit = vi.fn(admitReplacement);
  const onUnconfirmed = vi.fn();
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...f.replay,
      retire,
      admit,
      onUnconfirmed,
    }),
  ).rejects.toThrow();
  expect(retire).not.toHaveBeenCalled();
  expect(onUnconfirmed).not.toHaveBeenCalled();
  expect(
    await restoreStagedSelection(f.root, f.baseline, undefined, f.options, {
      ...f.replay,
      retire,
      admit,
    }),
  ).toEqual(f.previous);
  await assertStageNotRevoked(f.root, f.previous.stagedHandle);
});

it("settles a lost retirement reply in-process after exact native readback", async () => {
  const f = await replacementFixture();
  const onUnconfirmed = vi.fn();
  let attempts = 0;
  const retire = vi.fn(async (input: typeof f.retirement) => {
    await f.retire(input);
    if (++attempts === 1) throw new Error("Native reply lost");
  });
  await replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
    ...f.replay,
    retire,
    onUnconfirmed,
  });
  expect(onUnconfirmed).not.toHaveBeenCalled();
  expect(retire.mock.calls).toEqual([[f.retirement], [f.retirement]]);
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.next);
});

it("settles the exact retirement on startup even if the follower has moved on", async () => {
  const f = await replacementFixture();
  const onUnconfirmed = vi.fn();
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...f.replay,
      onUnconfirmed,
      retirementRecorded: async () => false,
      retire: async (input) => {
        await f.retire(input);
        throw new Error("Native reply lost");
      },
    }),
  ).rejects.toThrow("Native reply lost");
  expect(onUnconfirmed).toHaveBeenCalledOnce();
  expect(await restoreStagedSelection(f.root, f.baseline)).toBeUndefined();
  expect(await hasNativeStageRevocation(NodeCrypto.randomUUID(), f.previous)).toBe(false);
  await expect(hasNativeStageRevocation(f.retirement.operationId, f.next)).rejects.toThrow(
    "immutable replacement binding",
  );
  const admit = vi.fn(async () => {
    throw new Error("Follower moved to another source");
  });
  const retire = vi.fn(f.retire);
  expect(
    await restoreStagedSelection(f.root, f.baseline, undefined, f.options, {
      ...f.replay,
      retire,
      admit,
    }),
  ).toEqual(f.next);
  expect(admit).not.toHaveBeenCalled();
  expect(retire).toHaveBeenCalledExactlyOnceWith(f.retirement);
  await expect(assertStageNotRevoked(f.root, f.previous.stagedHandle)).rejects.toThrow(
    "durably retired",
  );
});

it("preserves A on startup when C supersedes B and prior retirement remains unproved", async () => {
  const f = await replacementFixture();
  const onUnconfirmed = vi.fn();
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...f.replay,
      onUnconfirmed,
      retire: async () => {
        throw new Error("Native reply lost");
      },
    }),
  ).rejects.toThrow("Native reply lost");
  expect(onUnconfirmed).toHaveBeenCalledOnce();
  const retire = vi.fn(f.retire);
  await expect(
    restoreStagedSelection(f.root, f.baseline, undefined, f.options, {
      ...f.replay,
      retire,
      admit: async () => {
        throw new Error("Follower moved to another source");
      },
    }),
  ).rejects.toThrow("ordered native retirement proof");
  expect(retire).not.toHaveBeenCalled();
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.previous);
  await assertStageNotRevoked(f.root, f.previous.stagedHandle);
});

it("discards an unused manual intent after ordered absence without a first retirement", async () => {
  const f = await replacementFixture();
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...f.replay,
      onUnconfirmed: () => {},
      retire: async () => {
        throw new Error("Stopped before native dispatch");
      },
    }),
  ).rejects.toThrow("Stopped before native dispatch");
  const observations: string[] = [];
  const retire = vi.fn(f.retire);
  const admit = vi.fn(admitReplacement);
  const confirmRetirementOrdering = vi.fn(async () => {
    observations.push("launcher barrier");
    return true;
  });
  const restored = await restoreStagedSelection(f.root, f.baseline, undefined, f.options, {
    ...f.replay,
    retire,
    admit,
    confirmRetirementOrdering,
    retirementRecorded: async (operationId, previous) => {
      observations.push("revocation read");
      return hasNativeStageRevocation(operationId, previous);
    },
  });
  expect(restored).toEqual(f.previous);
  expect(confirmRetirementOrdering).toHaveBeenCalledExactlyOnceWith(f.retirement.operationId);
  expect(observations).toEqual(["revocation read", "launcher barrier", "revocation read"]);
  expect(admit).not.toHaveBeenCalled();
  expect(retire).not.toHaveBeenCalled();
  expect(await restoreStagedSelection(f.root, f.baseline, undefined, f.options, f.replay)).toEqual(
    f.previous,
  );
  await assertStageNotRevoked(f.root, f.previous.stagedHandle);
});

it("reads back the exact replacement published before fsync without another native retirement", async () => {
  const f = await replacementFixture();
  const retire = vi.fn(f.retire);
  const admit = vi.fn(admitReplacement);
  const onUnconfirmed = vi.fn();
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...f.replay,
      retire,
      admit,
      onUnconfirmed,
      syncDirectory: async () => {
        throw new Error("Replacement pointer fsync reply lost");
      },
    }),
  ).rejects.toThrow("Replacement pointer fsync reply lost");
  expect(onUnconfirmed).toHaveBeenCalledOnce();
  expect(retire).toHaveBeenCalledExactlyOnceWith(f.retirement);
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(f.next);
  const replay = { ...f.replay, retire, admit };
  expect(await restoreStagedSelection(f.root, f.baseline, undefined, f.options, replay)).toEqual(
    f.next,
  );
  expect(await restoreStagedSelection(f.root, f.baseline, undefined, f.options, replay)).toEqual(
    f.next,
  );
  expect(retire).toHaveBeenCalledTimes(1);
  await assertStageNotRevoked(f.root, f.next.stagedHandle);
});

it("retains the old pointer if admission is withdrawn immediately before recording the intent", async () => {
  const f = await replacementFixture();
  const retire = vi.fn(f.retire);
  const admit = vi.fn(admitReplacement);
  const onUnconfirmed = vi.fn();
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...f.replay,
      retire,
      admit,
      onUnconfirmed,
      beforeIntent: () => {
        throw new Error("The replacement request was cancelled");
      },
    }),
  ).rejects.toThrow("request was cancelled");
  expect(retire).not.toHaveBeenCalled();
  expect(onUnconfirmed).not.toHaveBeenCalled();
  expect(
    await restoreStagedSelection(f.root, f.baseline, undefined, f.options, {
      ...f.replay,
      retire,
      admit,
    }),
  ).toEqual(f.previous);
});

it("holds instead of replacing an unrelated pointer found after an interrupted retirement", async () => {
  const f = await replacementFixture();
  const admit = vi.fn(admitReplacement);
  await expect(
    replaceStagedSelection(f.next, f.retirement, undefined, f.options, {
      ...f.replay,
      admit,
      retirementRecorded: async () => false,
      onUnconfirmed: () => {},
      retire: async (input) => {
        await f.retire(input);
        throw new Error("Native reply lost");
      },
    }),
  ).rejects.toThrow("Native reply lost");
  const other = { ...f.next, stagedHandle: NodeCrypto.randomUUID() };
  await NodeFSP.writeFile(
    NodePath.join(f.root, "runtime", "staged-updates", `${other.stagedHandle}.json`),
    JSON.stringify(other),
    { mode: 0o600 },
  );
  await retainStagedSelection(other);
  const retire = vi.fn(f.retire);
  await expect(
    restoreStagedSelection(f.root, f.baseline, undefined, f.options, {
      ...f.replay,
      retire,
      admit,
    }),
  ).rejects.toThrow("Another staged selection occupies the replacement binding");
  expect(retire).not.toHaveBeenCalled();
  expect(await restoreStagedSelection(f.root, f.baseline)).toEqual(other);
});
