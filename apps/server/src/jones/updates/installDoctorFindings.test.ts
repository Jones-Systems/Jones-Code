import { INSTALL_DOCTOR_HOLD_HINTS } from "@t3tools/shared/jones/installDoctorStages";
import { describe, expect, it } from "vite-plus/test";

import {
  doctorExitCode,
  doctorFindings,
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
});

describe("doctorFindings", () => {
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
