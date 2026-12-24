// oxlint-disable effecttsgo/node-builtin-import -- Synthetic runtime files in a temporary directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  INSTALL_RETENTION_STATUS_FILE,
  recordInstallRetentionReport,
  runBoundedInstallRetention,
  type InstallRetentionHelper,
} from "./installRetentionGc.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => NodeFSP.rm(root, { recursive: true, force: true })),
  );
});

async function runtime() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-retention-gc-"));
  roots.push(root);
  return { root, manifestPath: NodePath.join(root, "jones-active-install.json") };
}

const id = (digit: string) => digit.repeat(64);

function plan(input: {
  mode?: "propose" | "retire";
  candidates?: string[];
  bundles?: string[];
  databases?: string[];
  legacy?: boolean;
}) {
  return {
    protocol: 1,
    operation: "install-retention",
    mode: input.mode ?? "retire",
    candidates: (input.candidates ?? []).map((transactionId) => ({ transactionId })),
    ...(input.legacy
      ? {}
      : {
          bundleCandidates: (input.bundles ?? []).map((transactionId) => ({ transactionId })),
          databaseCandidates: (input.databases ?? []).map(
            (transactionId) => `manual:${transactionId}`,
          ),
        }),
  };
}

/** A scripted native helper: each inspection publishes the plan file the real helper would. */
function scripted(root: string, plans: unknown[], overrides: Record<string, unknown> = {}) {
  const calls: string[][] = [];
  let index = 0;
  const helper: InstallRetentionHelper = async (args, options) => {
    calls.push([
      ...args,
      ...(options?.timeoutMs === undefined ? [] : [`timeout=${options.timeoutMs}`]),
    ]);
    const command = args[0]!;
    if (command in overrides) {
      const value = overrides[command];
      if (value instanceof Error) throw value;
      return JSON.stringify(value);
    }
    if (command === "--inspect-install-retention") {
      const current = plans[Math.min(index, plans.length - 1)];
      index += 1;
      await NodeFSP.writeFile(
        NodePath.join(root, "jones-install-retention-plan.json"),
        JSON.stringify(current, null, 2),
      );
      return JSON.stringify(current);
    }
    if (command === "--retire-install-retention") {
      const raw = await NodeFSP.readFile(args[1]!);
      expect(args[3]).toBe(NodeCrypto.createHash("sha256").update(raw).digest("hex"));
      const approved = JSON.parse(raw.toString("utf8"));
      return JSON.stringify({
        protocol: 1,
        operation: "install-retention",
        status: "removed",
        transactions: approved.candidates.map(
          (item: { transactionId: string }) => item.transactionId,
        ),
        bundles: (approved.bundleCandidates ?? []).map(
          (item: { transactionId: string }) => item.transactionId,
        ),
        reclaimedBundleBytes: 1000 * (approved.bundleCandidates ?? []).length,
      });
    }
    if (command === "--inspect-database-retirement")
      return JSON.stringify({ status: "ready", planSha256: "f".repeat(64) });
    if (command === "--retire-database-snapshots")
      return JSON.stringify({ status: "retired", logicalBytes: 4096 });
    throw new Error(`Unexpected helper call ${command}.`);
  };
  return { calls, helper };
}

describe("runBoundedInstallRetention", () => {
  it("retires the superseded database copies, then the exact published plan, then reports clean work", async () => {
    const { root, manifestPath } = await runtime();
    const { calls, helper } = scripted(root, [
      plan({ bundles: [id("1"), id("2")], databases: [id("1")] }),
      plan({ bundles: [id("1"), id("2")] }),
      plan({}),
    ]);
    const report = await runBoundedInstallRetention({ manifestPath, helper });
    expect(report).toMatchObject({
      status: "retired",
      mode: "retire",
      passes: 3,
      retiredBundles: [id("1"), id("2")],
      retiredReceipts: [],
      retiredDatabaseSnapshots: [`manual:${id("1")}`],
      reclaimedBundleBytes: 2000,
      reclaimedDatabaseBytes: 4096,
      pending: { receipts: 0, bundles: 0, databaseSnapshots: 0 },
    });
    expect(calls.map((call) => call[0])).toEqual([
      "--inspect-install-retention",
      "--inspect-database-retirement",
      "--retire-database-snapshots",
      "--inspect-install-retention",
      "--retire-install-retention",
      "--inspect-install-retention",
    ]);
    expect(calls[4]).toContain("timeout=600000");
    expect(calls[1]).toContain("--automatic-install-retention");
    expect(calls[2]).toEqual([
      "--retire-database-snapshots",
      "--automatic-install-retention",
      "--snapshot",
      `manual:${id("1")}`,
      "--plan-sha256",
      "f".repeat(64),
      "timeout=600000",
    ]);
  });

  it("removes manual and automatic copies separately and keeps the count when a later one holds", async () => {
    const { root, manifestPath } = await runtime();
    const copies = [`manual:${id("1")}`, `warm:${id("2")}`, `warm:${id("3")}`];
    const { calls, helper } = scripted(root, [{ ...plan({}), databaseCandidates: copies }]);
    const report = await runBoundedInstallRetention({
      manifestPath,
      helper: async (args, options) =>
        args[0] === "--retire-database-snapshots" && args.includes(copies[2]!)
          ? JSON.stringify({ status: "refused", reason: "target-content-changed" })
          : helper(args, options),
    });
    expect(report).toMatchObject({
      status: "held",
      reason: "target-content-changed",
      retiredDatabaseSnapshots: copies.slice(0, 2),
      reclaimedDatabaseBytes: 8192,
    });
    expect(
      calls
        .filter((call) => call.includes("--snapshot"))
        .map((call) => [call[0], call.filter((item) => copies.includes(item))]),
    ).toEqual([
      ["--inspect-database-retirement", [copies[0]]],
      ["--retire-database-snapshots", [copies[0]]],
      ["--inspect-database-retirement", [copies[1]]],
      ["--retire-database-snapshots", [copies[1]]],
      ["--inspect-database-retirement", [copies[2]]],
    ]);
  });

  it("still removes old copies when removing an old app would hold", async () => {
    const { root, manifestPath } = await runtime();
    const { helper } = scripted(
      root,
      [plan({ bundles: [id("1")], databases: [id("1")] }), plan({ bundles: [id("1")] })],
      { "--retire-install-retention": { status: "held", reason: "Operation not permitted" } },
    );
    expect(await runBoundedInstallRetention({ manifestPath, helper })).toMatchObject({
      status: "held",
      reason: "Operation not permitted",
      retiredDatabaseSnapshots: [`manual:${id("1")}`],
      reclaimedDatabaseBytes: 4096,
    });
  });

  it("reports what can go, what stays and what is outside this cleanup", async () => {
    const { root, manifestPath } = await runtime();
    const { helper } = scripted(root, [
      {
        ...plan({ mode: "propose", databases: [id("1"), id("2")] }),
        databaseBytes: 5000,
        keptBytes: 2500,
        setAsideCandidates: [{ transactionId: id("3"), bytes: 700 }],
        uncovered: { copies: 3, bytes: 9000 },
      },
    ]);
    expect(await runBoundedInstallRetention({ manifestPath, helper })).toMatchObject({
      status: "proposed",
      copies: {
        offered: 3,
        offeredBytes: 5700,
        keptBytes: 2500,
        uncovered: 3,
        uncoveredBytes: 9000,
      },
    });
  });

  it("removes set-aside state through the approved plan, not as a saved copy", async () => {
    const { root, manifestPath } = await runtime();
    const { calls, helper } = scripted(
      root,
      [{ ...plan({}), setAsideCandidates: [{ transactionId: id("3"), bytes: 700 }] }, plan({})],
      {
        "--retire-install-retention": {
          status: "removed",
          transactions: [],
          bundles: [],
          reclaimedBundleBytes: 0,
          setAside: [id("3")],
          reclaimedSetAsideBytes: 700,
        },
      },
    );
    expect(await runBoundedInstallRetention({ manifestPath, helper })).toMatchObject({
      status: "retired",
      retiredDatabaseSnapshots: [`set-aside:${id("3")}`],
      reclaimedDatabaseBytes: 700,
      copies: { offered: 0, offeredBytes: 0 },
    });
    expect(calls.map((call) => call[0])).toEqual([
      "--inspect-install-retention",
      "--retire-install-retention",
      "--inspect-install-retention",
    ]);
  });

  const interrupted = (mode: "propose" | "retire") => ({
    protocol: 1,
    operation: "install-retention",
    status: "held",
    reason: "database-retirement-pending:" + id("9"),
    resumable: true,
    mode,
    reclaimableBytes: 5000,
  });

  it("finishes a stopped cleanup once under Retire, then continues", async () => {
    const { root, manifestPath } = await runtime();
    const { calls, helper } = scripted(root, [interrupted("retire"), plan({})], {
      "--resume-install-retention": {
        status: "resumed",
        effects: [`warm:${id("2")}`, `${id("1")}.previous-bundle`],
        databaseBytes: 4096,
      },
    });
    expect(await runBoundedInstallRetention({ manifestPath, helper })).toMatchObject({
      status: "retired",
      retiredDatabaseSnapshots: [`warm:${id("2")}`],
      reclaimedDatabaseBytes: 4096,
    });
    expect(calls.map((call) => call[0])).toEqual([
      "--inspect-install-retention",
      "--resume-install-retention",
      "--inspect-install-retention",
    ]);
    // It is tried once; a hold that returns stays a hold.
    const again = scripted(root, [interrupted("retire")], {
      "--resume-install-retention": { status: "resumed", effects: [], databaseBytes: 0 },
    });
    expect(await runBoundedInstallRetention({ manifestPath, helper: again.helper })).toMatchObject({
      status: "held",
      reason: "database-retirement-pending:" + id("9"),
      heldBytes: 5000,
      resumable: true,
    });
    expect(again.calls.filter((call) => call[0] === "--resume-install-retention")).toHaveLength(1);
  });

  it("only reports a stopped cleanup under Propose", async () => {
    const { root, manifestPath } = await runtime();
    const { calls, helper } = scripted(root, [interrupted("propose")]);
    expect(await runBoundedInstallRetention({ manifestPath, helper })).toMatchObject({
      status: "held",
      mode: "propose",
      resumable: true,
    });
    expect(calls).toHaveLength(1);
  });

  it("starts no further command once an install begins and reports what is left", async () => {
    const { root, manifestPath } = await runtime();
    const { calls, helper } = scripted(root, [
      { ...plan({ databases: [id("1"), id("2")] }), databaseBytes: 8192, keptBytes: 4096 },
    ]);
    const report = await runBoundedInstallRetention({
      manifestPath,
      helper,
      shouldStop: () => calls.length === 3,
    });
    expect(report).toMatchObject({
      status: "held",
      reason: "An update is being installed; cleanup continues at the next start.",
      retiredDatabaseSnapshots: [`manual:${id("1")}`],
      pending: { databaseSnapshots: 1 },
      copies: { offered: 1, offeredBytes: 4096, keptBytes: 4096 },
    });
    expect(calls).toHaveLength(3);
  });

  it("is a no-op on a clean second pass", async () => {
    const { root, manifestPath } = await runtime();
    const { calls, helper } = scripted(root, [plan({})]);
    expect(await runBoundedInstallRetention({ manifestPath, helper })).toMatchObject({
      status: "clean",
      passes: 1,
      retiredBundles: [],
    });
    expect(calls.map((call) => call[0])).toEqual(["--inspect-install-retention"]);
  });

  it("only proposes under the default propose setting", async () => {
    const { root, manifestPath } = await runtime();
    const { calls, helper } = scripted(root, [plan({ mode: "propose", bundles: [id("1")] })]);
    expect(await runBoundedInstallRetention({ manifestPath, helper })).toMatchObject({
      status: "proposed",
      mode: "propose",
      pending: { receipts: 0, bundles: 1, databaseSnapshots: 0 },
    });
    expect(calls.map((call) => call[0])).toEqual(["--inspect-install-retention"]);
  });

  it("reports a helper hold without approving anything", async () => {
    const { root, manifestPath } = await runtime();
    const { calls, helper } = scripted(root, [
      {
        protocol: 1,
        operation: "install-retention",
        status: "held",
        reason: "Completed manual receipt lacks its recovery pair; preserved.",
      },
    ]);
    expect(await runBoundedInstallRetention({ manifestPath, helper })).toMatchObject({
      status: "held",
      reason: "Completed manual receipt lacks its recovery pair; preserved.",
    });
    expect(calls).toHaveLength(1);
  });

  it("holds when the published plan differs from the reply it approves", async () => {
    const { root, manifestPath } = await runtime();
    const reply = plan({ bundles: [id("1")] });
    const helper: InstallRetentionHelper = async (args) => {
      if (args[0] !== "--inspect-install-retention") throw new Error("Approved a changed plan.");
      await NodeFSP.writeFile(
        NodePath.join(root, "jones-install-retention-plan.json"),
        JSON.stringify(plan({ bundles: [id("2")] })),
      );
      return JSON.stringify(reply);
    };
    expect(await runBoundedInstallRetention({ manifestPath, helper })).toMatchObject({
      status: "held",
      reason: "The published retention plan changed before approval.",
    });
  });

  it("reports a retirement hold and an unavailable helper without throwing", async () => {
    const { root, manifestPath } = await runtime();
    const held = scripted(root, [plan({ bundles: [id("1")] })], {
      "--retire-install-retention": {
        protocol: 1,
        operation: "install-retention",
        status: "held",
        reason: "The approved retention plan is stale.",
      },
    });
    expect(await runBoundedInstallRetention({ manifestPath, helper: held.helper })).toMatchObject({
      status: "held",
      reason: "The approved retention plan is stale.",
      retiredBundles: [],
    });
    const failing = scripted(root, [plan({})], {
      "--inspect-install-retention": new Error("python3 exited 1"),
    });
    expect(
      await runBoundedInstallRetention({ manifestPath, helper: failing.helper }),
    ).toMatchObject({
      status: "unavailable",
      reason: "python3 exited 1",
    });
  });

  it("accepts a plan from a helper without bundle retirement fields", async () => {
    const { root, manifestPath } = await runtime();
    const { helper } = scripted(root, [plan({ candidates: [id("3")], legacy: true }), plan({})]);
    expect(await runBoundedInstallRetention({ manifestPath, helper })).toMatchObject({
      status: "retired",
      retiredReceipts: [id("3")],
      retiredBundles: [],
    });
  });

  it("holds an unknown plan shape", async () => {
    const { root, manifestPath } = await runtime();
    const { helper } = scripted(root, [
      { ...plan({}), bundleCandidates: [{ transactionId: "../x" }] },
    ]);
    expect(await runBoundedInstallRetention({ manifestPath, helper })).toMatchObject({
      status: "held",
      reason: "Native retention plan has an unknown bundleCandidates list.",
    });
  });

  it("stops at its pass bound and leaves the rest to the next startup", async () => {
    const { root, manifestPath } = await runtime();
    const { calls, helper } = scripted(root, [plan({ candidates: [id("4")] })]);
    expect(await runBoundedInstallRetention({ manifestPath, helper, maxPasses: 2 })).toMatchObject({
      status: "retired",
      passes: 2,
      retiredReceipts: [id("4"), id("4")],
    });
    expect(calls.filter((call) => call[0] === "--retire-install-retention")).toHaveLength(2);
  });
});

describe("recordInstallRetentionReport", () => {
  it("keeps the first consecutive hold timestamp until cleanup recovers", async () => {
    const { root, manifestPath } = await runtime();
    const { helper } = scripted(root, [plan({})]);
    const clean = await runBoundedInstallRetention({ manifestPath, helper });
    const held = { ...clean, status: "held" as const };
    const target = NodePath.join(root, INSTALL_RETENTION_STATUS_FILE);
    const first = "2026-12-05T00:00:00.000Z";
    const later = "2026-12-09T00:00:00.000Z";
    await recordInstallRetentionReport(manifestPath, held, first);
    await recordInstallRetentionReport(manifestPath, held, later);
    expect(JSON.parse(await NodeFSP.readFile(target, "utf8")).heldSince).toBe(first);
    await recordInstallRetentionReport(manifestPath, clean, later);
    await recordInstallRetentionReport(manifestPath, held, later);
    expect(JSON.parse(await NodeFSP.readFile(target, "utf8")).heldSince).toBe(later);
  });

  it("replaces the private diagnostic beside the manifest", async () => {
    const { root, manifestPath } = await runtime();
    const { helper } = scripted(root, [plan({})]);
    const report = await runBoundedInstallRetention({ manifestPath, helper });
    await recordInstallRetentionReport(manifestPath, report, "2026-12-05T00:00:00.000Z");
    await recordInstallRetentionReport(manifestPath, report, "2026-12-05T00:00:01.000Z");
    const target = NodePath.join(root, INSTALL_RETENTION_STATUS_FILE);
    expect(JSON.parse(await NodeFSP.readFile(target, "utf8"))).toMatchObject({
      status: "clean",
      checkedAt: "2026-12-05T00:00:01.000Z",
    });
    expect((await NodeFSP.stat(target)).mode & 0o777).toBe(0o600);
    expect((await NodeFSP.readdir(root)).filter((name) => name.includes(".json."))).toEqual([]);
  });
});
