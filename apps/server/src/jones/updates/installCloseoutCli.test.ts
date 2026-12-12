// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Isolated synthetic homes; no real install, DMG or desktop state is read.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { JonesInstallPlan } from "@t3tools/contracts/jones/installPlan";
import { createInstallPlanStore, type PlanDocument } from "@t3tools/shared/jones/installPlanStore";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { InstallCloseoutError, runInstallCloseout } from "./installCloseoutCli.ts";

const roots = new Set<string>();
afterEach(async () => {
  for (const root of roots) {
    await NodeFSP.rm(root, { recursive: true, force: true });
    roots.delete(root);
  }
});

const generation = "9".repeat(64);
const running = {
  environmentId: "laptop",
  version: "0.1.12-preview.20261201.7.1",
  sourceSha: "c".repeat(40),
  sourceTree: "e".repeat(40),
};
const planId = "11111111-1111-4111-8111-111111111111";
const directiveId = "22222222-2222-4222-8222-222222222222";
const enrollmentId = "33333333-3333-4333-8333-333333333333";
const at = "2026-12-01T00:00:00.000Z";
const directiveInput = {
  directiveId,
  enrollmentId,
  environmentId: "vps",
  repository: "Jones-Systems/Jones-Code",
  targetSource: "a".repeat(40),
  targetTree: "b".repeat(40),
  expectedDirectiveId: null,
} as const;

const stalePlan = (fenced: boolean): JonesInstallPlan =>
  ({
    schema: 1,
    planId,
    revision: 3,
    createdAt: at,
    origin: "update-button",
    target: {
      repository: "Jones-Systems/Jones-Code",
      sourceSha: "a".repeat(40),
      sourceTree: "b".repeat(40),
      version: "0.1.10-preview.20261120.4.1",
    },
    from: { version: "0.1.9-preview.20261101.1.1" },
    laptop: { environmentId: "laptop", operations: [] },
    devices: [
      {
        environmentId: "vps",
        label: "VPS",
        route: "follower-operations",
        enrollmentId,
        membership: "selected",
        addedAt: at,
        operations: [
          {
            operationId: directiveId,
            step: "directive",
            request: { kind: "plan-directive", input: directiveInput },
            lease: { claimant: "window-a", reservedAt: at, leaseUntil: at },
            ...(fenced
              ? { fence: { lease: { claimant: "window-a", reservedAt: at, leaseUntil: at } } }
              : {}),
          },
        ],
      },
    ],
  }) as unknown as JonesInstallPlan;

async function privateFile(file: string, value: unknown) {
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(file, JSON.stringify(value), { mode: 0o600 });
}

async function fixture(options: { readonly fenced?: boolean; readonly transaction?: string } = {}) {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-closeout-"));
  roots.add(home);
  const runtime = NodePath.join(home, "runtime");
  const executablePath = NodePath.join(home, "Jones Code.app", "Contents", "MacOS", "Jones Code");
  await NodeFSP.mkdir(NodePath.dirname(executablePath), { recursive: true });
  await NodeFSP.writeFile(executablePath, "");
  const manifest = {
    protocol: 1,
    owner: "desktop",
    generation,
    transactionId: options.transaction ?? `manual-${generation}`,
    home,
    profile: "",
    executablePath,
    ...running,
  };
  await privateFile(NodePath.join(runtime, "jones-active-install.json"), manifest);
  await privateFile(NodePath.join(runtime, "jones-manual-installs", generation, "receipt.json"), {
    protocol: 1,
    operation: "manual-install",
    phase: "launched",
    transactionId: generation,
    nextActive: manifest,
    candidate: {
      version: running.version,
      sourceSha: running.sourceSha,
      sourceTree: running.sourceTree,
    },
  });
  const store = createInstallPlanStore({ home, profile: "" });
  await store.transact(async (snapshot) => ({
    document: { schema: 1, current: stalePlan(options.fenced ?? true), last: null } as PlanDocument,
    dispositions: snapshot.dispositions,
    result: undefined,
  }));
  const journal = NodePath.join(
    runtime,
    "jones-install-plan",
    (await NodeFSP.readdir(NodePath.join(runtime, "jones-install-plan")))[0]!,
  );
  const files = async () => ({
    plan: await NodeFSP.readFile(NodePath.join(journal, "plan.json"), "utf8"),
    dispositions: await NodeFSP.readFile(NodePath.join(journal, "dispositions.json"), "utf8"),
  });
  const read = () => store.transact(async (snapshot) => ({ ...snapshot, result: snapshot }));
  let sequence = 0;
  const run = (importFence?: Parameters<typeof runInstallCloseout>[0]["importFence"]) =>
    runInstallCloseout({
      home,
      now: () => Date.parse("2026-12-05T00:00:00.000Z"),
      uuid: () => `4444444${++sequence}-4444-4444-8444-444444444444`,
      attachedImages: async () => [],
      freeBytes: async () => 100 * 1024 ** 3,
      ...(importFence === undefined ? {} : { importFence }),
    });
  return { home, runtime, files, read, run };
}

const proof = (outcome: "fenced" | "superseded" | "applied", input: object = directiveInput) => ({
  planId,
  environmentId: "vps",
  directiveId,
  proof: { protocol: 1, outcome, input },
});

describe("headless install closeout", () => {
  it("reconciles the stale plan once and a second run changes nothing", async () => {
    const f = await fixture();
    const first = await f.run();
    expect(first.changes).toEqual(["superseded-current", "recorded-disposition"]);
    expect(first.supersededPlanId).toBe(planId);
    const after = await f.read();
    expect(after.document.current).toBeNull();
    expect(after.document.last).toMatchObject({
      planId,
      revision: 4,
      supersededAt: "2026-12-05T00:00:00.000Z",
      manualClosure: { activeGeneration: generation, laptop: { sourceSha: running.sourceSha } },
    });
    expect(after.dispositions.targets).toEqual([
      expect.objectContaining({
        targetSource: running.sourceSha,
        planId,
        verifiedManualInstall: true,
      }),
    ]);
    // The unfenced VPS directive is still an unresolved obligation of the archived plan.
    expect(first.recoveryRows).toEqual([
      expect.objectContaining({ planId, host: "vps", operationId: directiveId, step: "directive" }),
    ]);
    expect(first.ok).toBe(false);
    const written = await f.files();
    const second = await f.run();
    expect(second.changes).toEqual([]);
    expect(await f.files()).toEqual(written);
    expect(second.checks.find((check) => check.id === "plan-reconciled")?.status).toBe("pass");
    expect(second.checks.find((check) => check.id === "dispositions-reconciled")?.status).toBe(
      "pass",
    );
  });

  it("imports an exact verified host fence and then reports a clean closeout", async () => {
    const f = await fixture();
    const imported = await f.run(proof("fenced"));
    expect(imported.fenceImport).toEqual({ result: "imported" });
    expect(imported.changes).toEqual([
      "superseded-current",
      "recorded-disposition",
      "imported-fence",
    ]);
    expect(imported.recoveryRows).toEqual([]);
    expect(imported.ok).toBe(true);
    expect((await f.read()).document.last?.devices[0]?.operations[0]?.directiveFence).toEqual({
      outcome: "fenced",
      observedAt: "2026-12-05T00:00:00.000Z",
    });
    const written = await f.files();
    const repeat = await f.run(proof("fenced"));
    expect(repeat.fenceImport).toEqual({ result: "unchanged" });
    expect(repeat.changes).toEqual([]);
    expect(await f.files()).toEqual(written);
    await expect(f.run(proof("superseded"))).rejects.toThrow("different final fence outcome");
  });

  it.each([
    ["an applied outcome", proof("applied"), "not a host directive fence"],
    [
      "a different request",
      proof("fenced", { ...directiveInput, expectedDirectiveId: directiveId }),
      "exact directive request",
    ],
    [
      "an unknown plan",
      { ...proof("fenced"), planId: "55555555-5555-4555-8555-555555555555" },
      "not retained",
    ],
    ["an unknown device", { ...proof("fenced"), environmentId: "other" }, "no device"],
  ])("refuses %s without writing anything", async (_name, input, message) => {
    const f = await fixture();
    const before = await f.files();
    const failure = await f.run(input).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InstallCloseoutError);
    expect(String((failure as InstallCloseoutError).detail)).toContain(message);
    expect(await f.files()).toEqual(before);
  });

  it("refuses a fence the plan never issued", async () => {
    const f = await fixture({ fenced: false });
    await expect(f.run(proof("fenced"))).rejects.toThrow("never issued a fence");
    expect((await f.read()).document.current?.planId).toBe(planId);
  });

  it("changes nothing for a running build that was not installed manually", async () => {
    const f = await fixture({ transaction: generation });
    const before = await f.files();
    const report = await f.run();
    expect(report.ok).toBe(false);
    expect(report.changes).toEqual([]);
    expect(report.checks.find((check) => check.id === "running-build")).toMatchObject({
      status: "fail",
    });
    expect(await f.files()).toEqual(before);
  });

  it("fails on an owned attached DMG and low free disk", async () => {
    const f = await fixture();
    const report = await runInstallCloseout({
      home: f.home,
      now: () => Date.parse("2026-12-05T00:00:00.000Z"),
      uuid: () => "66666666-6666-4666-8666-666666666666",
      attachedImages: async () => [
        {
          path: NodePath.join(f.runtime, "jones-updates", "candidate.dmg"),
          devices: ["/dev/disk9"],
        },
      ],
      freeBytes: async () => 1024,
    });
    expect(report.checks.find((check) => check.id === "attached-dmgs")?.status).toBe("fail");
    expect(report.checks.find((check) => check.id === "free-disk")?.status).toBe("fail");
  });
});
