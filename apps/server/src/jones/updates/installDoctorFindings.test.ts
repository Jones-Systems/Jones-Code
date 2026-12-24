import { INSTALL_DOCTOR_HOLD_HINTS } from "@t3tools/shared/jones/installDoctorStages";
import { describe, expect, it } from "vite-plus/test";

import {
  doctorExitCode,
  doctorFindings,
  formatDoctorFindings,
  retentionInspection,
  type RetentionInspection,
} from "./installDoctorFindings.ts";

const proposed: RetentionInspection = {
  status: "proposed",
  mode: "propose",
  kept: 2,
  candidates: 1,
};
const held: RetentionInspection = { status: "held", reason: "Unknown install retention setting." };
const notInspected: RetentionInspection = { status: "could-not-inspect", reason: "busy" };

const entry = (cls: string, reason?: string) => ({
  store: "manual",
  transactionId: "a".repeat(64),
  class: cls,
  ...(reason === undefined ? {} : { reason }),
});
const doctor = (transactions: ReadonlyArray<ReturnType<typeof entry>>, status = "clean") => ({
  status,
  transactions,
});

describe("retentionInspection", () => {
  it("separates a proposal, a cleanup hold and a busy lock", () => {
    const base = { protocol: 1, operation: "install-retention" } as const;
    expect(retentionInspection({ ...base, mode: "propose", keep: ["x"], candidates: [] })).toEqual({
      status: "proposed",
      mode: "propose",
      kept: 1,
      candidates: 0,
    });
    expect(retentionInspection({ ...base, status: "held", reason: "pair missing" })).toEqual({
      status: "held",
      reason: "pair missing",
    });
    expect(retentionInspection({ ...base, status: "held", reason: "busy" }).status).toBe(
      "could-not-inspect",
    );
    expect(retentionInspection(base).status).toBe("could-not-inspect");
  });

  it.each([
    [
      "propose",
      "Nothing is removed until Install retention is set to Retire in Settings → Maintenance.",
    ],
    ["retire", "Jones Code removes them at its next start."],
  ])("names the older database copies on offer in %s mode", (mode, next) => {
    const inspection = retentionInspection({
      protocol: 1,
      operation: "install-retention",
      mode,
      databaseCandidates: ["manual:a", "warm:b"],
      databaseBytes: 48_200_000_000,
    });
    expect(formatDoctorFindings([], inspection)).toContain(
      `Older database copies: 2 (48.2 GB) can be removed; the running version's rollback copy stays. ${next}`,
    );
  });
});

describe("set-aside databases and interrupted cleanup", () => {
  const base = { protocol: 1, operation: "install-retention" } as const;

  it("separates set-aside databases it may remove from ones it leaves alone", () => {
    const inspection = retentionInspection({
      ...base,
      mode: "propose",
      setAsideCandidates: [{ bytes: 10_000_000_000 }],
      uncovered: { copies: 2, bytes: 20_000_000_000 },
    });
    const lines = formatDoctorFindings([], inspection);
    expect(lines).toContain(
      "Databases set aside by rolled-back updates: 1 (10.0 GB) can be removed. Nothing is removed until Install retention is set to Retire in Settings → Maintenance.",
    );
    expect(lines).toContain("Not covered by this cleanup: 2 set-aside copies (20.0 GB).");
  });

  it("says how an interrupted cleanup finishes instead of asking for reconciliation", () => {
    const [finding] = doctorFindings(
      doctor([]),
      retentionInspection({
        ...base,
        status: "held",
        reason: "database-retirement-pending:abc",
        resumable: true,
      }),
    );
    expect(finding).toMatchObject({ severity: "holds-cleanup-only", fixable: false });
    expect(finding?.hint).toContain("Jones Code finishes it at its next start");
    expect(finding?.hint).not.toContain("reconcile");
  });
});

describe("doctorFindings", () => {
  it("reports every stale selection with its path and field, without offering a fix", () => {
    const issues = ["one", "two"].map((id) => ({
      path: "/runtime/attempt-selections/" + id + ".json",
      field: "transactionId",
      reason: "stale-attempt-selection:" + id + "->missing:abc",
    }));
    const inspection = retentionInspection({
      protocol: 1,
      operation: "install-retention",
      status: "held",
      issues,
    });
    const findings = doctorFindings(doctor([]), inspection);
    expect(findings).toMatchObject(
      issues.map((item) => ({
        ...item,
        class: "stale-attempt-selection",
        fixable: false,
      })),
    );
    const text = formatDoctorFindings(findings, inspection).join("\n");
    for (const item of issues) expect(text).toContain(item.path + " (transactionId)");
  });

  it.each([
    [0, 20_000_000_000, 0],
    [1, 0, 3],
    [0, 20_000_000_001, 3],
  ])("escalates after three days + %i ms or %i bytes", (extra, reclaimableBytes, code) => {
    const heldSince = "2026-12-01T00:00:00Z";
    const inspection = retentionInspection({
      protocol: 1,
      operation: "install-retention",
      status: "held",
      reason: "marker-identity-mismatch:manual:abc:pairSha256",
      path: "/fixture/database-retirement.json",
      field: "pairSha256",
      heldSince,
      reclaimableBytes,
    });
    const findings = doctorFindings(
      doctor([]),
      inspection,
      Date.parse(heldSince) + 3 * 86400000 + extra,
    );
    expect(findings[0]).toMatchObject({
      class: "marker-identity-mismatch",
      severity: code === 3 ? "could-not-inspect" : "holds-cleanup-only",
    });
    expect(doctorExitCode(findings)).toBe(code);
    expect(formatDoctorFindings(findings, inspection).join("\n")).toContain(
      "/fixture/database-retirement.json (pairSha256)",
    );
  });

  it("lists only entries that need attention, with fixability and a hint", () => {
    const findings = doctorFindings(
      doctor([
        entry("clean", "launched"),
        entry("settled", "aborted-before-swap"),
        entry("in-progress", "preparation"),
        entry("abort-clean", "pre-swap-invariants-proved"),
        entry("roll-forward", "admitted-target-verified"),
        entry("hold", "mid-swap"),
        entry("hold", "rollback-pair-missing"),
      ]),
      proposed,
    );
    expect(findings.map((finding) => [finding.class, finding.severity, finding.fixable])).toEqual([
      ["abort-clean", "blocks-install", true],
      ["roll-forward", "blocks-install", true],
      ["hold", "blocks-install", false],
      ["hold", "blocks-install", false],
    ]);
    expect(findings[2]!.hint).toBe(INSTALL_DOCTOR_HOLD_HINTS["mid-swap"]);
    expect(findings[3]!.hint).toContain("A recovery invariant failed");
    for (const finding of findings) expect(finding.hint.trim()).not.toBe("");
  });

  it("reports held retention as cleanup only and an uninspected doctor first", () => {
    expect(doctorFindings(doctor([]), held)).toEqual([
      expect.objectContaining({ severity: "holds-cleanup-only", source: "retention" }),
    ]);
    expect(
      doctorFindings({ status: "refused", reason: "busy", transactions: [] }, notInspected).map(
        (finding) => [finding.source, finding.severity],
      ),
    ).toEqual([
      ["doctor", "could-not-inspect"],
      ["retention", "could-not-inspect"],
    ]);
  });
});

describe("doctorExitCode", () => {
  const exit = (
    transactions: ReadonlyArray<ReturnType<typeof entry>>,
    retention: RetentionInspection,
    status = "clean",
  ) => doctorExitCode(doctorFindings(doctor(transactions, status), retention));

  it("exits 0 when nothing blocks an install, even with a cleanup hold", () => {
    expect(exit([entry("clean", "launched")], proposed)).toBe(0);
    expect(exit([], held)).toBe(0);
  });

  it("exits 1 only while every blocker is fixable and inspection is complete", () => {
    expect(exit([entry("abort-clean")], held)).toBe(1);
    expect(exit([entry("abort-clean")], notInspected)).toBe(3);
  });

  it("exits 2 for a hold, ahead of an incomplete retention inspection", () => {
    expect(exit([entry("hold", "mid-swap"), entry("roll-forward")], notInspected)).toBe(2);
  });

  it("exits 3 when the doctor itself could not inspect", () => {
    expect(exit([], proposed, "refused")).toBe(3);
  });
});
