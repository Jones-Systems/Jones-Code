// oxlint-disable effecttsgo/node-builtin-import -- Isolated private-journal fixtures; each captured root is removed in teardown.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  JONES_INSTALL_PLAN_HISTORY_LIMIT,
  type JonesInstallPlanCommandReceipt,
} from "@t3tools/contracts/jones/installPlan";
import { startPlan } from "@t3tools/client-runtime/jones/install-plan/model";
import { readPrivateJson } from "@t3tools/shared/jones/privateJournal";
import { admitPlanWork, archiveCurrent, commitRevision } from "./journal.ts";
import { createInstallPlanStore, retainedPlans, type PlanSnapshot } from "./store.ts";

const roots = new Set<string>();
afterEach(async () => {
  for (const root of roots) {
    await NodeFSP.rm(root, { recursive: true, force: true });
    roots.delete(root);
  }
});
const target = {
  repository: "Jones-Systems/Jones-Code",
  sourceSha: "a".repeat(40),
  sourceTree: "b".repeat(40),
  version: "new",
} as const;
const plan = (planId = "11111111-1111-4111-8111-111111111111") =>
  startPlan({
    planId,
    origin: "update-button",
    target,
    from: { version: "old" },
    laptopEnvironmentId: EnvironmentId.make("laptop"),
    select: [],
    now: "2026-10-27T00:00:00Z",
  });
async function fixture() {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-plan-"));
  roots.add(home);
  const directory = NodePath.join(
    home,
    "runtime",
    "jones-install-plan",
    `desktop-${NodeCrypto.createHash("sha256").update("").digest("hex")}`,
  );
  const store = createInstallPlanStore({ home, profile: undefined });
  const read = () => store.transact(async (snapshot) => ({ ...snapshot, result: snapshot }));
  return { home, directory, store, read };
}
describe("native install plan storage", () => {
  it("retains the prebinding and a paused gate with its legacy blocked latch", async () => {
    const f = await fixture();
    const base = plan();
    const generation = "d".repeat(64);
    const current = {
      ...base,
      laptop: {
        ...base.laptop,
        operations: [
          {
            operationId: "33333333-3333-4333-8333-333333333333",
            step: "install",
            requestedAt: base.createdAt,
            prebinding: {
              fromGeneration: generation,
              fromSource: target.sourceSha,
              fromTree: target.sourceTree,
              stagedHandle: "stage",
            },
          },
        ],
        gate: {
          openedAt: base.createdAt,
          basis: "prior-verified",
          transactionId: generation,
          activeGeneration: generation,
          activeSource: target.sourceSha,
          activeTree: target.sourceTree,
        },
        gatePause: true,
        gateClosed: { at: base.createdAt, reason: "blocked" },
      },
    } satisfies NonNullable<PlanSnapshot["document"]["current"]>;
    const restarted = createInstallPlanStore({ home: f.home, profile: undefined });
    await f.store.transact(async (s) => ({
      ...s,
      document: { ...s.document, current },
      result: undefined,
    }));
    const saved = await restarted.transact(async (s) => ({ ...s, result: s.document }));
    expect(saved.current).toEqual(current);

    const { gateClosed: _blocked, ...laptop } = current.laptop;
    await expect(
      restarted.transact(async (s) => ({
        ...s,
        document: { ...s.document, current: { ...current, laptop } },
        result: undefined,
      })),
    ).rejects.toMatchObject({ code: "bounds" });
    expect((await f.read()).document.current).toEqual(current);
  });

  it("retains the exact client command binding beside its native reservation across store recreation", async () => {
    const f = await fixture(),
      current = plan();
    const entry = {
      body: "e".repeat(64),
      receipt: {
        command: {
          commandId: "22222222-2222-4222-8222-222222222222",
          environmentId: current.laptop.environmentId,
          targetSource: target.sourceSha,
          action: "download" as const,
        },
        requestType: "start" as const,
        planId: current.planId,
        operationId: "33333333-3333-4333-8333-333333333333",
        outcome: "reserved" as const,
      },
    };
    await f.store.transact(async (s) => ({
      ...s,
      document: { ...s.document, current, commands: [entry] },
      result: undefined,
    }));
    const restarted = createInstallPlanStore({ home: f.home, profile: undefined });
    const saved = await restarted.transact(async (s) => ({ ...s, result: s.document }));
    expect(saved.commands).toEqual([entry]);
    await expect(
      restarted.transact(async (s) => ({
        ...s,
        document: { ...s.document, commands: [entry, entry] },
        result: undefined,
      })),
    ).rejects.toThrow("bound");
    expect((await f.read()).document.commands).toEqual([entry]);
  });
  it("keeps the plan, last result and stop disposition across store recreation without touching fleet state", async () => {
    const f = await fixture();
    const current = plan();
    await f.store.transact(async (s) => ({
      document: { ...s.document, last: { ...current, dismissedAt: "2026-10-27T01:00:00Z" } },
      dispositions: {
        schema: 1,
        targets: [
          {
            targetSource: target.sourceSha,
            targetTree: target.sourceTree,
            planId: current.planId,
            createdAt: current.createdAt,
            laptopStopped: true,
          },
        ],
      },
      result: undefined,
    }));
    const restarted = createInstallPlanStore({ home: f.home, profile: undefined });
    const saved = await restarted.transact(async (s) => ({ ...s, result: s }));
    expect(saved.document.last?.planId).toBe(current.planId);
    expect(saved.dispositions.targets[0]?.laptopStopped).toBe(true);
    for (const file of ["plan.json", "dispositions.json", "lock.sqlite"])
      expect((await NodeFSP.stat(NodePath.join(f.directory, file))).mode & 0o777).toBe(0o600);
    await expect(
      NodeFSP.stat(NodePath.join(f.home, "runtime", "jones-fleet")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["newer", "invalid", "oversized", "hardlink", "symlink"])(
    "retains %s evidence and prevents mutation",
    async (kind) => {
      const f = await fixture();
      await f.read();
      const file = NodePath.join(f.directory, "plan.json");
      const bytes =
        kind === "newer"
          ? '{"schema":4,"future":"preserve"}'
          : kind === "oversized"
            ? "x".repeat(1024 * 1024 + 1)
            : "{invalid";
      const original = NodePath.join(f.home, "original.json");
      if (kind === "symlink" || kind === "hardlink") {
        await NodeFSP.writeFile(original, bytes, { mode: 0o600 });
        if (kind === "symlink") await NodeFSP.symlink(original, file);
        else await NodeFSP.link(original, file);
      } else await NodeFSP.writeFile(file, bytes, { mode: 0o600 });
      const snapshot = await f.read();
      expect(snapshot.readOnly?.code).toBe(kind === "newer" ? "newer-schema" : "invalid");
      await expect(
        f.store.transact(async (s) => ({
          ...s,
          document: { ...s.document, current: plan() },
          result: undefined,
        })),
      ).rejects.toThrow("Read-only");
      expect(await NodeFSP.readFile(file, "utf8")).toBe(bytes);
    },
  );

  it("refuses bounds without truncating an operation or overwriting retained files", async () => {
    const f = await fixture();
    const current = plan();
    await f.store.transact(async (s) => ({
      ...s,
      document: { ...s.document, current },
      result: undefined,
    }));
    const before = await NodeFSP.readFile(NodePath.join(f.directory, "plan.json"), "utf8");
    const operations = Array.from({ length: 17 }, () => ({
      operationId: current.planId,
      step: "download" as const,
      requestedAt: current.createdAt,
    }));
    await expect(
      f.store.transact(async (s) => ({
        ...s,
        document: {
          ...s.document,
          current: { ...current, laptop: { ...current.laptop, operations } },
        },
        result: undefined,
      })),
    ).rejects.toMatchObject({ code: "bounds" });
    expect(await NodeFSP.readFile(NodePath.join(f.directory, "plan.json"), "utf8")).toBe(before);
  });

  it("migrates a nearly full legacy journal without losing either original plan", async () => {
    const f = await fixture();
    const latest = { ...plan(), dismissedAt: "2026-10-27T01:00:00Z" };
    const active = { ...plan(), planId: "22222222-2222-4222-8222-222222222222" };
    const original = { schema: 1, current: active, last: latest } as const;
    const limit = 1024 * 1024;
    const padding = limit - Buffer.byteLength(JSON.stringify(original)) - 2;
    const legacy = { ...original, current: { ...active, from: { version: "a".repeat(padding) } } };
    await f.store.transact(async (s) => ({ ...s, document: legacy, result: undefined }));
    const file = NodePath.join(f.directory, "plan.json");
    const before = await NodeFSP.readFile(file, "utf8");
    expect(Buffer.byteLength(before)).toBeLessThanOrEqual(limit);
    expect(Buffer.byteLength(before)).toBeGreaterThan(limit - 32);
    expect((await f.read()).document.schema).toBe(1);
    expect(await NodeFSP.readFile(file, "utf8")).toBe(before);
    await f.store.transact(async (s) => ({
      ...s,
      document: commitRevision(
        s.document,
        archiveCurrent(s.document, {
          ...s.document.current!,
          dismissedAt: latest.dismissedAt,
          cancelled: true,
          cancelledFromRevision: active.revision,
          revision: active.revision + 1,
        }),
      ),
      result: undefined,
    }));
    const migrated = await NodeFSP.readFile(file, "utf8");
    expect(Buffer.byteLength(migrated)).toBeGreaterThan(limit);
    await expect(readPrivateJson(file, limit)).rejects.toThrow();
    expect(await NodeFSP.readFile(file, "utf8")).toBe(migrated);
    const restarted = createInstallPlanStore({ home: f.home, profile: undefined });
    const saved = await restarted.transact(async (s) => ({ ...s, result: s.document }));
    expect(saved.schema).toBe(2);
    if (saved.schema !== 2) throw new Error("Missing migrated document.");
    expect(saved.documentRevision).toBe(1);
    expect(saved.last?.planId).toBe(active.planId);
    expect(saved.last?.from.version.length).toBe(padding);
    expect(saved.older).toEqual([latest]);
  });

  it("writes V3 on the first persisted binding and keeps V3 after settling and evicting it", async () => {
    const f = await fixture();
    const current = plan();
    const save = (work: (document: PlanSnapshot["document"]) => PlanSnapshot["document"]) =>
      f.store.transact(async (snapshot) => ({
        ...snapshot,
        document: work(snapshot.document),
        result: undefined,
      }));
    await save((document) => commitRevision(document, { ...document, current }));
    const path = NodePath.join(f.directory, "plan.json");
    const legacy = await NodeFSP.readFile(path, "utf8");
    expect((await f.read()).document.schema).toBe(2);
    expect(await NodeFSP.readFile(path, "utf8")).toBe(legacy);

    const environmentId = EnvironmentId.make("host");
    const operationId = "22222222-2222-4222-8222-222222222222";
    const input = {
      operationId,
      environmentId,
      action: { kind: "download-exact", targetSource: target.sourceSha },
      expectedInstalledSource: "c".repeat(40),
      correlation: { planId: current.planId, deviceKey: environmentId },
      admission: { kind: "ordinary" },
    } as const;
    const operation = {
      operationId,
      step: "download",
      request: { kind: "operation-start", input },
      lease: { claimant: "window", reservedAt: current.createdAt, leaseUntil: current.createdAt },
    } as const;
    const device = {
      environmentId,
      label: "Host",
      membership: "selected",
      route: "operations",
      addedAt: current.createdAt,
      operations: [operation],
    } as const;
    const bound = { ...current, devices: [device] };
    await expect(save((document) => ({ ...document, current: bound }))).rejects.toMatchObject({
      code: "bounds",
    });
    expect(await NodeFSP.readFile(path, "utf8")).toBe(legacy);
    await save((document) => commitRevision(document, { ...document, current: bound }));
    const restarted = createInstallPlanStore({ home: f.home, profile: undefined });
    const saved = await restarted.transact(async (s) => ({ ...s, result: s.document }));
    expect(saved).toMatchObject({ schema: 3, documentRevision: 2, current: bound });

    const settled = {
      ...bound,
      dismissedAt: current.createdAt,
      devices: [
        {
          ...device,
          operations: [
            {
              ...operation,
              receipt: { ...input, protocol: 1, phase: "fenced", updatedAt: current.createdAt },
            },
          ],
        },
      ],
    } as const;
    await save((document) => commitRevision(document, archiveCurrent(document, settled)));
    expect((await f.read()).document.last).toEqual(settled);

    const otherPlans = Array.from({ length: JONES_INSTALL_PLAN_HISTORY_LIMIT }, (_, i) =>
      plan(`${String(i).padStart(8, "0")}-1234-4234-8234-123456789abc`),
    );
    await save((document) => {
      if (document.schema !== 3) throw new Error("Missing bound document.");
      const candidate = {
        ...document,
        current: otherPlans[0]!,
        last: otherPlans[1]!,
        older: [...otherPlans.slice(2), settled],
      };
      const admitted = admitPlanWork(candidate, true);
      if (admitted?.schema !== 3) throw new Error("Expected V3 admission after archiving.");
      expect(admitted.older.some((entry) => entry.planId === current.planId)).toBe(false);
      return commitRevision(document, admitted);
    });
    await expect(
      save((document) => ({ ...document, schema: 2 }) as PlanSnapshot["document"]),
    ).rejects.toMatchObject({ code: "bounds" });
    expect((await f.read()).document.schema).toBe(3);
  });

  it("protects the exact verified unsupported operation only until the command carries its proof", () => {
    const original = plan();
    const environmentId = EnvironmentId.make("host");
    const operationId = "22222222-2222-4222-8222-222222222222";
    const review = {
      stagedHandle: "stage",
      reviewedAt: original.createdAt,
      targetSource: target.sourceSha,
      currentVersion: "old",
      expectedInstalledSource: "c".repeat(40),
    };
    const input = {
      operationId,
      environmentId,
      action: {
        kind: "install",
        stagedHandle: review.stagedHandle,
        currentVersion: review.currentVersion,
        targetSource: target.sourceSha,
      },
      expectedInstalledSource: review.expectedInstalledSource,
      correlation: { planId: original.planId, deviceKey: environmentId },
    } as const;
    const proof = {
      ...input,
      protocol: 1,
      phase: "refused",
      code: "unsupported",
      updatedAt: original.createdAt,
    } as const;
    const closed = {
      ...original,
      dismissedAt: original.createdAt,
      devices: [
        {
          environmentId,
          label: "Host",
          membership: "selected",
          route: "operations",
          addedAt: original.createdAt,
          operations: [
            {
              operationId,
              step: "install",
              review,
              request: { kind: "operation-start", input },
              lease: {
                claimant: "window",
                reservedAt: original.createdAt,
                leaseUntil: original.createdAt,
              },
              receipt: proof,
              unsupportedReceiptVerified: true,
            },
          ],
        },
      ],
    } as const;
    const body = "e".repeat(64);
    const command = {
      commandId: "33333333-3333-4333-8333-333333333333",
      environmentId,
      targetSource: target.sourceSha,
      action: "install",
      stagedHandle: review.stagedHandle,
      planId: original.planId,
      expectedRevision: original.revision,
    } as const;
    const receipt = {
      command,
      bodyHash: body,
      requestType: "claim",
      planId: original.planId,
      operationId,
      outcome: "terminal",
      code: "unsupported",
    } as const;
    const otherPlans = Array.from({ length: JONES_INSTALL_PLAN_HISTORY_LIMIT }, (_, i) =>
      plan(`${String(i).padStart(8, "0")}-1234-4234-8234-123456789abc`),
    );
    const candidate = {
      schema: 3,
      documentRevision: 1,
      current: otherPlans[0]!,
      last: otherPlans[1]!,
      older: [...otherPlans.slice(2), closed],
    } as const;
    const keepsDetail = (entry: {
      body: string;
      receipt: JonesInstallPlanCommandReceipt;
      orphanReceipt?: typeof proof;
    }) => {
      const admitted = admitPlanWork({ ...candidate, commands: [entry] }, true);
      expect(admitted).toBeDefined();
      return retainedPlans(admitted!).some(({ planId }) => planId === original.planId);
    };
    expect(keepsDetail({ body, receipt })).toBe(true);
    expect(keepsDetail({ body, receipt, orphanReceipt: proof })).toBe(false);
    const { stagedHandle: _stage, ...download } = command;
    for (const unbound of [
      { ...receipt, command: { ...command, planId: otherPlans[0]!.planId } },
      { ...receipt, command: { ...command, environmentId: original.laptop.environmentId } },
      { ...receipt, bodyHash: "f".repeat(64) },
      { ...receipt, command: { ...command, targetSource: review.expectedInstalledSource } },
      { ...receipt, command: { ...download, action: "download-exact" as const } },
      { ...receipt, command: { ...command, stagedHandle: "wrong-stage" } },
    ]) {
      expect(keepsDetail({ body, receipt: unbound })).toBe(false);
    }
  });

  it("fails closed under a second process lock and resumes after its owner releases it", async () => {
    const f = await fixture();
    await f.read();
    const NodeSqlite = await import("node:sqlite");
    const lock = new NodeSqlite.DatabaseSync(NodePath.join(f.directory, "lock.sqlite"));
    try {
      lock.exec("BEGIN EXCLUSIVE");
      await expect(f.read()).rejects.toThrow();
    } finally {
      lock.close();
    }
    const saved: PlanSnapshot = await f.read();
    expect(saved.readOnly).toBeUndefined();
  });
});
