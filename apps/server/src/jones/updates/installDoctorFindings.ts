import { installDoctorHoldHint } from "@t3tools/shared/jones/installDoctorStages";
import * as Schema from "effect/Schema";

/**
 * Severity of each install doctor finding:
 * - `blocks-install`: a transaction the next install refuses until it is settled;
 * - `holds-cleanup-only`: retention keeps older recovery material, but installing is not blocked;
 * - `could-not-inspect`: the doctor could not read part of the install state.
 */
export type DoctorSeverity = "blocks-install" | "holds-cleanup-only" | "could-not-inspect";

export interface DoctorFinding {
  readonly severity: DoctorSeverity;
  readonly source: "doctor" | "transaction" | "retention";
  readonly store?: string;
  readonly transactionId?: string | null;
  readonly class?: string;
  readonly path?: string;
  readonly field?: string;
  readonly reason: string;
  /** `t3 jones install doctor --fix` can settle it. */
  readonly fixable: boolean;
  readonly hint: string;
}

const holdDetails = {
  path: Schema.optionalKey(Schema.String),
  field: Schema.optionalKey(Schema.String),
  heldSince: Schema.optionalKey(Schema.String),
  reclaimableBytes: Schema.optionalKey(Schema.Number),
  /** An interrupted cleanup that only needs the Retire setting to finish. */
  resumable: Schema.optionalKey(Schema.Boolean),
  issues: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: Schema.String,
        field: Schema.String,
        reason: Schema.String,
      }),
    ),
  ),
};

/** The helper's `--inspect-install-retention` output: a proposal, or a hold with its reason. */
export const InstallRetentionReport = Schema.Struct({
  ...holdDetails,
  protocol: Schema.Literal(1),
  operation: Schema.Literal("install-retention"),
  status: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(Schema.String),
  keep: Schema.optionalKey(Schema.Array(Schema.String)),
  candidates: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  databaseCandidates: Schema.optionalKey(Schema.Array(Schema.String)),
  databaseBytes: Schema.optionalKey(Schema.Number),
  setAsideCandidates: Schema.optionalKey(Schema.Array(Schema.Struct({ bytes: Schema.Number }))),
  uncovered: Schema.optionalKey(Schema.Struct({ copies: Schema.Number, bytes: Schema.Number })),
});
export type InstallRetentionReport = typeof InstallRetentionReport.Type;

interface CopyTotal {
  readonly count: number;
  readonly bytes: number;
}

export type RetentionInspection =
  | {
      readonly status: "proposed";
      readonly mode: string;
      readonly kept: number;
      readonly candidates: number;
      /** Superseded database copies on offer; absent when there are none. */
      readonly databaseCopies?: CopyTotal;
      /** Databases that rolled-back updates set aside and cleanup may remove. */
      readonly setAside?: CopyTotal;
      /** Set-aside databases this cleanup leaves alone. */
      readonly notCovered?: CopyTotal;
    }
  | ({ readonly status: "held"; readonly reason: string } & Pick<
      InstallRetentionReport,
      keyof typeof holdDetails
    >)
  | { readonly status: "could-not-inspect"; readonly reason: string };

const LOCK_BUSY =
  "Another install, recovery or desktop update holds the activation lock; run the doctor again when it finishes.";

export function retentionInspection(report: InstallRetentionReport): RetentionInspection {
  if (report.status === "held")
    return report.reason === "busy"
      ? { status: "could-not-inspect", reason: "busy" }
      : {
          status: "held",
          reason: report.reason ?? "unspecified",
          ...(report.path === undefined ? {} : { path: report.path }),
          ...(report.field === undefined ? {} : { field: report.field }),
          ...(report.heldSince === undefined ? {} : { heldSince: report.heldSince }),
          ...(report.reclaimableBytes === undefined
            ? {}
            : { reclaimableBytes: report.reclaimableBytes }),
          ...(report.resumable === undefined ? {} : { resumable: report.resumable }),
          ...(report.issues === undefined ? {} : { issues: report.issues }),
        };
  if (report.status !== undefined || report.mode === undefined)
    return {
      status: "could-not-inspect",
      reason: `unrecognized retention result${report.status === undefined ? "" : ` (${report.status})`}`,
    };
  return {
    status: "proposed",
    mode: report.mode,
    kept: report.keep?.length ?? 0,
    candidates: report.candidates?.length ?? 0,
    ...(report.databaseCandidates?.length
      ? {
          databaseCopies: {
            count: report.databaseCandidates.length,
            bytes: report.databaseBytes ?? 0,
          },
        }
      : {}),
    ...(report.setAsideCandidates?.length
      ? {
          setAside: {
            count: report.setAsideCandidates.length,
            bytes: report.setAsideCandidates.reduce((total, { bytes }) => total + bytes, 0),
          },
        }
      : {}),
    ...(report.uncovered?.copies
      ? { notCovered: { count: report.uncovered.copies, bytes: report.uncovered.bytes } }
      : {}),
  };
}

interface DoctorEntry {
  readonly store: string;
  readonly transactionId: string | null;
  readonly class: string;
  readonly reason?: string;
}

interface DoctorResult {
  readonly status: string;
  readonly reason?: string;
  readonly transactions: ReadonlyArray<DoctorEntry>;
}

const FIX_HINTS: Readonly<Record<string, string>> = {
  "abort-clean":
    "The attempt stopped before the swap and nothing changed; `t3 jones install doctor --fix` settles it.",
  "roll-forward":
    "The new build is live and verified; `t3 jones install doctor --fix` releases its recovery reserves and keeps the rollback pair.",
};

const RETENTION_RESUME_HINT =
  "An earlier cleanup was interrupted. With Install retention set to Retire, Jones Code finishes it at its next start. Installing is not blocked.";
const RETENTION_HELD_HINT =
  "Install retention is held, so older recovery material is kept rather than cleaned up. Installing is not blocked; reconcile the reason before approving retention cleanup.";

function retentionFindings(retention: RetentionInspection, now?: number): DoctorFinding[] {
  switch (retention.status) {
    case "proposed":
      return [];
    case "held": {
      const overdue =
        now !== undefined &&
        retention.heldSince !== undefined &&
        now - Date.parse(retention.heldSince) > 3 * 86400000;
      const large = (retention.reclaimableBytes ?? 0) > 20_000_000_000;
      const evidence = [
        retention.heldSince && `Held since ${retention.heldSince}.`,
        retention.reclaimableBytes !== undefined &&
          `Estimated reclaimable bytes: ${retention.reclaimableBytes}.`,
      ]
        .filter(Boolean)
        .join(" ");
      const issues = retention.issues?.length ? retention.issues : [retention];
      return issues.map(({ reason, path, field }) => ({
        severity: overdue || large ? "could-not-inspect" : "holds-cleanup-only",
        source: "retention",
        ...(reason.startsWith("stale-attempt-selection:")
          ? { class: "stale-attempt-selection" }
          : reason.startsWith("marker-identity-mismatch:")
            ? { class: "marker-identity-mismatch" }
            : {}),
        ...(path === undefined ? {} : { path }),
        ...(field === undefined ? {} : { field }),
        reason,
        fixable: false,
        hint: [
          path && `${path} (${field ?? "unknown field"}).`,
          evidence,
          retention.resumable === true ? RETENTION_RESUME_HINT : RETENTION_HELD_HINT,
        ]
          .filter(Boolean)
          .join(" "),
      }));
    }
    case "could-not-inspect":
      return [
        {
          severity: "could-not-inspect",
          source: "retention",
          reason: retention.reason,
          fixable: false,
          hint:
            retention.reason === "busy"
              ? LOCK_BUSY
              : "Install retention could not be inspected, so cleanup holds are unknown.",
        },
      ];
  }
}

/** Every doctor and retention result that needs attention, with its severity and next step. */
export function doctorFindings(
  report: DoctorResult,
  retention: RetentionInspection,
  now?: number,
): ReadonlyArray<DoctorFinding> {
  const findings: DoctorFinding[] = [];
  if (report.status === "refused")
    findings.push({
      severity: "could-not-inspect",
      source: "doctor",
      reason: report.reason ?? "refused",
      fixable: false,
      hint:
        report.reason === "busy"
          ? LOCK_BUSY
          : "The doctor could not read the active install record or a transaction store; nothing was classified.",
    });
  for (const entry of report.transactions) {
    const fixHint = FIX_HINTS[entry.class];
    if (entry.class !== "hold" && fixHint === undefined) continue;
    findings.push({
      severity: "blocks-install",
      source: "transaction",
      store: entry.store,
      transactionId: entry.transactionId,
      class: entry.class,
      reason: entry.reason ?? entry.class,
      fixable: fixHint !== undefined,
      hint: fixHint ?? installDoctorHoldHint(entry.reason),
    });
  }
  findings.push(...retentionFindings(retention, now));
  return findings;
}

export const DOCTOR_NOT_INSPECTED = 3;

/**
 * 0 nothing blocks an install (cleanup may still be held), 1 only fixable
 * blockers remain, 2 a hold blocks the install, 3 the doctor could not inspect.
 */
export function doctorExitCode(findings: ReadonlyArray<DoctorFinding>): number {
  if (findings.some((finding) => finding.source === "doctor")) return DOCTOR_NOT_INSPECTED;
  const blocking = findings.filter((finding) => finding.severity === "blocks-install");
  if (blocking.some((finding) => !finding.fixable)) return 2;
  if (findings.some((finding) => finding.severity === "could-not-inspect"))
    return DOCTOR_NOT_INSPECTED;
  return blocking.length > 0 ? 1 : 0;
}

const SECTIONS: ReadonlyArray<readonly [DoctorSeverity, string]> = [
  ["blocks-install", "Blocks install"],
  ["holds-cleanup-only", "Holds cleanup only"],
  ["could-not-inspect", "Could not inspect"],
];

const RESULTS: Readonly<Record<number, string>> = {
  1: "an install is blocked until `t3 jones install doctor --fix` settles the fixable entries.",
  2: "an install is blocked. Hold entries need operator reconciliation; the doctor never changes them. Each reason names the invariant that failed.",
  3: "the doctor could not inspect everything; do not treat this as clean.",
};

function findingSubject(finding: DoctorFinding): string {
  if (finding.source === "retention") return "install retention";
  if (finding.source === "doctor") return "install doctor";
  const id = finding.transactionId ? ` ${finding.transactionId.slice(0, 12)}` : "";
  return `${finding.store}${id}`;
}

const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

/** Findings grouped by severity, the retention summary and a one-line result. */
export function formatDoctorFindings(
  findings: ReadonlyArray<DoctorFinding>,
  retention: RetentionInspection,
): ReadonlyArray<string> {
  const lines: string[] = [];
  for (const [severity, title] of SECTIONS) {
    const group = findings.filter((finding) => finding.severity === severity);
    if (group.length === 0) continue;
    lines.push(`${title} (${severity}):`);
    for (const finding of group) {
      const label = finding.class === undefined ? "" : `${finding.class} `;
      lines.push(
        `  ${findingSubject(finding)}: ${label}(${finding.reason})${finding.fixable ? ", fixable" : ""}`,
        `    next: ${finding.hint}`,
      );
    }
  }
  if (retention.status === "proposed") {
    lines.push(
      `Install retention: ${retention.mode} mode; ${retention.kept} kept, ${retention.candidates} cleanup candidate${retention.candidates === 1 ? "" : "s"}.`,
    );
    const next =
      retention.mode === "retire"
        ? "Jones Code removes them at its next start."
        : "Nothing is removed until Install retention is set to Retire in Settings → Maintenance.";
    const { databaseCopies, setAside, notCovered } = retention;
    if (databaseCopies !== undefined)
      lines.push(
        `Older database copies: ${databaseCopies.count} (${gigabytes(databaseCopies.bytes)}) can be removed; the running version's rollback copy stays. ${next}`,
      );
    if (setAside !== undefined)
      lines.push(
        `Databases set aside by rolled-back updates: ${setAside.count} (${gigabytes(setAside.bytes)}) can be removed. ${next}`,
      );
    if (notCovered !== undefined)
      lines.push(
        `Not covered by this cleanup: ${notCovered.count} set-aside ${notCovered.count === 1 ? "copy" : "copies"} (${gigabytes(notCovered.bytes)}).`,
      );
  }
  const code = doctorExitCode(findings);
  const cleanupHeld = findings.some((finding) => finding.severity === "holds-cleanup-only");
  lines.push(
    `Result: ${RESULTS[code] ?? (cleanupHeld ? "nothing blocks an install; cleanup is held." : "nothing blocks an install.")}`,
  );
  return lines;
}
