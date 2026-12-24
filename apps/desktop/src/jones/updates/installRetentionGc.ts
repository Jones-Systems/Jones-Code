// oxlint-disable effecttsgo/node-builtin-import -- Native updater retention runs beside the helper's runtime files.
import * as NodeCrypto from "node:crypto";
import { readPrivateJson } from "@t3tools/shared/jones/privateJournal";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

/**
 * The native helper owns every deletion and its floor (active install, newest rollback pair,
 * unresolved pins). This driver approves only the plan the helper just wrote, by SHA-256, and
 * only under `installRetention: "retire"`; a hold or failure is a diagnostic, never fatal.
 */

export const INSTALL_RETENTION_STATUS_FILE = "jones-install-retention-status.json";
const PLAN_FILE = "jones-install-retention-plan.json";
const MAX_PASSES = 3;
const MAX_PLAN_BYTES = 32 * 1024 * 1024;
const REASON_BYTES = 512;

export type InstallRetentionGcStatus = "clean" | "proposed" | "retired" | "held" | "unavailable";

export interface InstallRetentionGcReport {
  readonly protocol: 1;
  readonly operation: "install-retention-gc";
  readonly status: InstallRetentionGcStatus;
  readonly mode?: "propose" | "retire";
  readonly reason?: string;
  readonly passes: number;
  readonly retiredBundles: ReadonlyArray<string>;
  readonly retiredReceipts: ReadonlyArray<string>;
  readonly retiredDatabaseSnapshots: ReadonlyArray<string>;
  readonly reclaimedBundleBytes: number;
  readonly reclaimedDatabaseBytes: number;
  readonly pending: {
    readonly receipts: number;
    readonly bundles: number;
    readonly databaseSnapshots: number;
  };
}

/** Runs the materialized helper with `--manifest` already bound; resolves its stdout. */
export type InstallRetentionHelper = (
  args: ReadonlyArray<string>,
  options?: { readonly timeoutMs?: number },
) => Promise<string>;

type Plan = {
  readonly mode: "propose" | "retire";
  readonly candidates: ReadonlyArray<{ readonly transactionId: string }>;
  readonly bundleCandidates: ReadonlyArray<{ readonly transactionId: string }>;
  readonly databaseCandidates: ReadonlyArray<string>;
};

// oxlint-disable-next-line effecttsgo/extends-native-error -- Private sentinel matched with instanceof inside this module; it never enters an Effect failure channel.
class Held extends Error {}

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Held("Native retention reply is not an object.");
  return value as Record<string, unknown>;
};

const reasonOf = (value: Record<string, unknown>, fallback: string) =>
  (typeof value.reason === "string" && value.reason.trim() !== "" ? value.reason : fallback).slice(
    0,
    REASON_BYTES,
  );

const HEX = /^[a-f0-9]{64}$/;
const SNAPSHOT = /^(?:manual|warm):[a-f0-9]{64}$/;

function decodePlan(value: Record<string, unknown>): Plan {
  if (value.protocol !== 1 || value.operation !== "install-retention")
    throw new Held("Unknown native retention reply.");
  if (value.status === "held") throw new Held(reasonOf(value, "Native retention is held."));
  const ids = (key: string) => {
    const list = value[key];
    if (
      !Array.isArray(list) ||
      list.some(
        (item) => typeof record(item).transactionId !== "string" || !HEX.test(item.transactionId),
      )
    )
      throw new Held(`Native retention plan has an unknown ${key} list.`);
    return list as ReadonlyArray<{ readonly transactionId: string }>;
  };
  const snapshots = value.databaseCandidates ?? [];
  if (
    (value.mode !== "propose" && value.mode !== "retire") ||
    !Array.isArray(snapshots) ||
    snapshots.some((item) => typeof item !== "string" || !SNAPSHOT.test(item))
  )
    throw new Held("Native retention plan is not understood by this desktop.");
  return {
    mode: value.mode,
    candidates: ids("candidates"),
    // Plans from helpers without bundle retirement carry no such field.
    bundleCandidates: value.bundleCandidates === undefined ? [] : ids("bundleCandidates"),
    databaseCandidates: snapshots as ReadonlyArray<string>,
  };
}

const pendingOf = (plan: Plan) => ({
  receipts: plan.candidates.length,
  bundles: plan.bundleCandidates.length,
  databaseSnapshots: plan.databaseCandidates.length,
});

async function readPlanFile(path: string): Promise<{ raw: Buffer; value: unknown }> {
  const handle = await NodeFSP.open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.size > MAX_PLAN_BYTES)
      throw new Held("The retention plan is not a bounded owned file.");
    const raw = await handle.readFile();
    return { raw, value: JSON.parse(raw.toString("utf8")) };
  } finally {
    await handle.close();
  }
}

export async function runBoundedInstallRetention(input: {
  readonly manifestPath: string;
  readonly helper: InstallRetentionHelper;
  readonly maxPasses?: number;
}): Promise<InstallRetentionGcReport> {
  const runtime = NodePath.dirname(input.manifestPath);
  const planPath = NodePath.join(runtime, PLAN_FILE);
  const retiredBundles: string[] = [];
  const retiredReceipts: string[] = [];
  const retiredDatabaseSnapshots: string[] = [];
  let reclaimedBundleBytes = 0;
  let reclaimedDatabaseBytes = 0;
  let passes = 0;
  let mode: Plan["mode"] | undefined;
  let pending = { receipts: 0, bundles: 0, databaseSnapshots: 0 };
  const report = (status: InstallRetentionGcStatus, reason?: string): InstallRetentionGcReport => ({
    protocol: 1,
    operation: "install-retention-gc",
    status,
    ...(mode === undefined ? {} : { mode }),
    ...(reason === undefined ? {} : { reason: reason.slice(0, REASON_BYTES) }),
    passes,
    retiredBundles,
    retiredReceipts,
    retiredDatabaseSnapshots,
    reclaimedBundleBytes,
    reclaimedDatabaseBytes,
    pending,
  });
  const call = async (args: ReadonlyArray<string>, timeoutMs?: number) =>
    record(
      JSON.parse(await input.helper(args, timeoutMs === undefined ? undefined : { timeoutMs })),
    );
  const effects = () =>
    retiredBundles.length + retiredReceipts.length + retiredDatabaseSnapshots.length > 0;
  try {
    for (; passes < (input.maxPasses ?? MAX_PASSES);) {
      passes += 1;
      const reply = await call(["--inspect-install-retention"]);
      const plan = decodePlan(reply);
      mode = plan.mode;
      pending = pendingOf(plan);
      if (pending.receipts + pending.bundles + pending.databaseSnapshots === 0)
        return report(effects() ? "retired" : "clean");
      if (plan.mode !== "retire") return report("proposed");
      if (pending.receipts + pending.bundles > 0) {
        // Approve exactly the plan the helper just published, never a reconstruction.
        const file = await readPlanFile(planPath);
        if (!NodeUtil.isDeepStrictEqual(file.value, reply))
          throw new Held("The published retention plan changed before approval.");
        const planSha256 = NodeCrypto.createHash("sha256").update(file.raw).digest("hex");
        const result = await call(
          ["--retire-install-retention", planPath, "--plan-sha256", planSha256],
          600_000,
        );
        if (result.status !== "removed")
          throw new Held(reasonOf(result, "Native install retention did not complete."));
        const list = (key: string) =>
          Array.isArray(result[key])
            ? (result[key] as unknown[]).filter((item): item is string => typeof item === "string")
            : [];
        retiredBundles.push(...list("bundles"));
        retiredReceipts.push(...list("transactions"));
        if (typeof result.reclaimedBundleBytes === "number")
          reclaimedBundleBytes += result.reclaimedBundleBytes;
      }
      // One copy per command: each is read in full for its digests, so a batch could outlast
      // the timeout mid-removal, and one changed copy must not decide for the others.
      for (const snapshot of plan.databaseCandidates) {
        const selection = ["--automatic-install-retention", "--snapshot", snapshot];
        const inspected = await call(["--inspect-database-retirement", ...selection], 600_000);
        if (inspected.status === "ready" && typeof inspected.planSha256 === "string") {
          const args = ["--retire-database-snapshots", ...selection];
          args.push("--plan-sha256", inspected.planSha256);
          if (typeof inspected.targetHashes === "string")
            args.push("--target-hashes", inspected.targetHashes);
          const retired = await call(args, 600_000);
          if (retired.status !== "retired")
            throw new Held(reasonOf(retired, "Database snapshot retirement did not complete."));
          retiredDatabaseSnapshots.push(snapshot);
          if (typeof retired.logicalBytes === "number")
            reclaimedDatabaseBytes += retired.logicalBytes;
        } else if (inspected.status !== "retired") {
          throw new Held(reasonOf(inspected, "Database snapshot retirement is not ready."));
        }
      }
    }
    // Bounded: later passes resume from the helper's fresh plan on the next startup.
    return report(
      effects() ? "retired" : "held",
      effects() ? undefined : "Retention pass bound reached.",
    );
  } catch (cause) {
    if (cause instanceof Held) return report("held", cause.message);
    return report(
      "unavailable",
      cause instanceof Error ? cause.message : "Native install retention is unavailable.",
    );
  }
}

async function firstHeldCheck(target: string, checkedAt: string): Promise<string> {
  try {
    const prior = record(await readPrivateJson(target, 1024 * 1024));
    const since = prior.heldSince ?? prior.checkedAt;
    if (
      prior.operation === "install-retention-gc" &&
      prior.status === "held" &&
      typeof since === "string" &&
      Date.parse(since) <= Date.parse(checkedAt)
    )
      return since;
  } catch {
    // Missing or unreadable history starts a new observation window.
  }
  return checkedAt;
}

/** Durable, private diagnostic beside the active manifest for doctor and status readers. */
export async function recordInstallRetentionReport(
  manifestPath: string,
  report: InstallRetentionGcReport,
  checkedAt: string,
): Promise<void> {
  const target = NodePath.join(NodePath.dirname(manifestPath), INSTALL_RETENTION_STATUS_FILE);
  const heldSince = report.status === "held" ? await firstHeldCheck(target, checkedAt) : undefined;
  const scratch = `${target}.${NodeCrypto.randomUUID()}`;
  const handle = await NodeFSP.open(scratch, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({ ...report, checkedAt, heldSince })}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await NodeFSP.rename(scratch, target);
  } catch (cause) {
    await NodeFSP.rm(scratch, { force: true });
    throw cause;
  }
}
