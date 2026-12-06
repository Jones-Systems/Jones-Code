// @effect-diagnostics nodeBuiltinImport:off -- Hashes a bounded helper file to bind it to its published name.
import * as NodeCrypto from "node:crypto";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { baseDirFlag } from "../../cli/config.ts";
import { resolveBaseDir } from "../../os-jank.ts";
import { installCloseoutCommand } from "./installCloseoutCli.ts";

/**
 * Headless `t3 jones install doctor`: runs the desktop's own native helper
 * against the install journals under the helper's activation lock. It needs no
 * running desktop app. The helper owns the invariant classifier; this module
 * only finds a trusted helper, runs it, and reports the result.
 */

export const SYSTEM_PYTHON = "/usr/bin/python3";
/** The parser line that only doctor-capable helper revisions contain. */
export const DOCTOR_HELPER_MARKER = "action.add_argument('--install-doctor', action='store_true')";
const HELPER_NAME = /^activate-v1-([0-9a-f]{64})\.py$/;
const MAX_HELPER_BYTES = 8 * 1024 * 1024;

export class InstallDoctorError extends Schema.TaggedError<InstallDoctorError>()(
  "InstallDoctorError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const DoctorEntry = Schema.Struct({
  store: Schema.Literals(["manual", "warm", "maintenance"]),
  transactionId: Schema.NullOr(Schema.String),
  class: Schema.Literals([
    "clean",
    "settled",
    "abort-clean",
    "roll-forward",
    "hold",
    "in-progress",
  ]),
  reason: Schema.optionalKey(Schema.String),
  phase: Schema.optionalKey(Schema.Unknown),
  stoppedAt: Schema.optionalKey(Schema.Unknown),
  diagnostic: Schema.optionalKey(Schema.String),
  proofSha256: Schema.optionalKey(Schema.String),
  fix: Schema.optionalKey(Schema.Unknown),
});

export const InstallDoctorReport = Schema.Struct({
  protocol: Schema.Literal(1),
  operation: Schema.Literal("install-doctor"),
  mode: Schema.Literals(["inspect", "fix"]),
  status: Schema.Literals(["clean", "fixable", "held", "refused"]),
  reason: Schema.optionalKey(Schema.String),
  active: Schema.optionalKey(Schema.Unknown),
  transactions: Schema.Array(DoctorEntry),
});
export type InstallDoctorReport = typeof InstallDoctorReport.Type;

const decodeReport = Schema.decodeUnknownEffect(Schema.fromJsonString(InstallDoctorReport));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export interface HelperCandidate {
  readonly path: string;
  readonly name: string;
  readonly content: string;
  readonly mode: number;
  readonly uid: number | undefined;
  readonly mtimeMs: number;
}

export interface SelectedHelper {
  readonly path: string;
  readonly sha256: string;
}

const sha256 = (content: string) => NodeCrypto.createHash("sha256").update(content).digest("hex");

/** Owner-only, unmodified, doctor-capable; the most recently written wins. */
export function selectDoctorHelper(
  candidates: ReadonlyArray<HelperCandidate>,
  userId: number | undefined,
): SelectedHelper | undefined {
  const trusted = candidates.filter((candidate) => {
    const named = HELPER_NAME.exec(candidate.name)?.[1];
    return (
      named !== undefined &&
      candidate.uid === userId &&
      (candidate.mode & 0o022) === 0 &&
      candidate.content.includes(DOCTOR_HELPER_MARKER) &&
      sha256(candidate.content) === named
    );
  });
  const newest = trusted.toSorted(
    (left, right) => right.mtimeMs - left.mtimeMs || left.path.localeCompare(right.path),
  )[0];
  return newest === undefined ? undefined : { path: newest.path, sha256: sha256(newest.content) };
}

const DOCTOR_NOT_INSPECTED = 3;

/** 0 clean, 1 proven fixes remain, 2 a true hold, 3 the doctor could not inspect. */
export function doctorExitCode(report: InstallDoctorReport): number {
  switch (report.status) {
    case "clean":
      return 0;
    case "fixable":
      return 1;
    case "held":
      return 2;
    case "refused":
      return DOCTOR_NOT_INSPECTED;
  }
}

export function formatDoctorReport(report: InstallDoctorReport, helper: SelectedHelper): string {
  const active = report.active as Record<string, unknown> | undefined;
  const lines = [
    `Install doctor (${report.mode}): ${report.status}${report.reason === undefined ? "" : ` (${report.reason})`}`,
    ...(active === undefined
      ? []
      : [`Active install: ${String(active.version)} ${String(active.sourceSha)}`]),
    `Helper: ${helper.path}`,
  ];
  for (const entry of report.transactions) {
    const id = entry.transactionId === null ? "" : ` ${entry.transactionId.slice(0, 12)}`;
    const phase = [entry.phase, entry.stoppedAt]
      .filter((value) => typeof value === "string")
      .filter((value, index, values) => values.indexOf(value) === index)
      .join("/");
    lines.push(
      `  ${entry.store}${id}: ${entry.class}${entry.reason === undefined ? "" : ` (${entry.reason})`}${phase === "" ? "" : ` phase ${phase}`}`,
    );
    if (entry.diagnostic !== undefined) lines.push(`    recorded message: ${entry.diagnostic}`);
    const fix = entry.fix as Record<string, unknown> | undefined;
    if (fix !== undefined) lines.push(`    fix: ${String(fix.status ?? "applied")}`);
  }
  if (report.status === "fixable")
    lines.push(
      "Run `t3 jones install doctor --fix` to settle proven abort-clean and roll-forward entries.",
    );
  if (report.status === "held")
    lines.push(
      "Hold entries need operator reconciliation; the doctor never changes them. Each reason names the invariant that failed.",
    );
  return lines.join("\n");
}

const readCandidate = Effect.fn("InstallDoctor.readCandidate")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (Option.isSome(yield* fs.readLink(filePath).pipe(Effect.option))) return undefined;
  const info = yield* fs.stat(filePath);
  if (info.type !== "File" || Number(info.size) > MAX_HELPER_BYTES) return undefined;
  const content = yield* fs.readFileString(filePath);
  return {
    path: filePath,
    name: path.basename(filePath),
    content,
    mode: info.mode,
    uid: Option.getOrUndefined(info.uid),
    mtimeMs: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }),
  } satisfies HelperCandidate;
});

const resolveHelper = Effect.fn("InstallDoctor.resolveHelper")(function* (
  updatesRoot: string,
  explicit: string | undefined,
  userId: number | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (explicit !== undefined) {
    const candidate = yield* readCandidate(path.resolve(explicit)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (
      candidate === undefined ||
      candidate.uid !== userId ||
      (candidate.mode & 0o022) !== 0 ||
      !candidate.content.includes(DOCTOR_HELPER_MARKER)
    )
      return yield* new InstallDoctorError({
        detail: `${explicit} is not an owner-only native helper with install doctor support.`,
      });
    return { path: candidate.path, sha256: sha256(candidate.content) };
  }
  const names = yield* fs.readDirectory(updatesRoot).pipe(Effect.orElseSucceed(() => []));
  const candidates: HelperCandidate[] = [];
  for (const name of names.filter((entry) => HELPER_NAME.test(entry))) {
    const candidate = yield* readCandidate(path.join(updatesRoot, name)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (candidate !== undefined) candidates.push(candidate);
  }
  const selected = selectDoctorHelper(candidates, userId);
  if (selected === undefined)
    return yield* new InstallDoctorError({
      detail: `No native helper with install doctor support is in ${updatesRoot}. The desktop writes one when it next runs an update action; or pass --helper with a helper.py from a revision that has the doctor.`,
    });
  return selected;
});

export interface InstallDoctorInput {
  readonly baseDir: string;
  readonly fix: boolean;
  readonly helper: string | undefined;
  readonly userId: number | undefined;
  readonly python?: string;
}

/** Runs the helper's journal-only doctor under its activation lock. */
export const runInstallDoctor = Effect.fn("InstallDoctor.run")(function* (
  input: InstallDoctorInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtime = path.join(input.baseDir, "runtime");
  const manifest = path.join(runtime, "jones-active-install.json");
  if (!(yield* fs.exists(manifest).pipe(Effect.orElseSucceed(() => false))))
    return yield* new InstallDoctorError({
      detail: `No desktop install record is at ${manifest}; check --base-dir.`,
    });
  const helper = yield* resolveHelper(
    path.join(runtime, "jones-updates"),
    input.helper,
    input.userId,
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const stdout = yield* spawner
    .string(
      ChildProcess.make(
        input.python ?? SYSTEM_PYTHON,
        [
          "-I",
          "-B",
          helper.path,
          "--manifest",
          manifest,
          "--install-doctor",
          ...(input.fix ? ["--fix"] : []),
        ],
        { stdin: "ignore", stderr: "inherit" },
      ),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new InstallDoctorError({ detail: `The native helper could not run: ${String(cause)}` }),
      ),
    );
  const report = yield* decodeReport(stdout.trim()).pipe(
    Effect.mapError(
      () =>
        new InstallDoctorError({
          detail: `The native helper at ${helper.path} returned no install doctor report.`,
        }),
    ),
  );
  return { report, helper };
});

const doctor = Command.make("doctor", {
  baseDir: baseDirFlag,
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
  fix: Flag.Boolean("fix").pipe(
    Flag.withDescription(
      "Apply only proven abort-clean settlements and roll-forward reserve releases; never touch holds.",
    ),
    Flag.withDefault(false),
  ),
  helper: Flag.String("helper").pipe(
    Flag.withDescription(
      "Native helper to run instead of the desktop's newest doctor-capable one.",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Classify native install transactions headlessly. Exit 0 clean, 1 fixable, 2 held, 3 not inspected.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (platform !== "darwin")
        return yield* new InstallDoctorError({
          detail: "The install doctor reads the macOS desktop install; run it on that Mac.",
        });
      const configured = yield* Config.String("T3CODE_HOME").pipe(Config.option);
      const baseDir = yield* resolveBaseDir(
        Option.getOrUndefined(flags.baseDir) ?? Option.getOrUndefined(configured),
      );
      const { report, helper } = yield* runInstallDoctor({
        baseDir,
        fix: flags.fix,
        helper: Option.getOrUndefined(flags.helper),
        userId: yield* HostProcess.UserId,
      });
      yield* Console.log(
        flags.json
          ? yield* encodeJson({ ...report, helper }).pipe(Effect.orDie)
          : formatDoctorReport(report, helper),
      );
      return doctorExitCode(report);
    }).pipe(
      // A doctor that could not inspect must not exit 1, which means "fixable".
      Effect.catchTags({
        InstallDoctorError: (error) =>
          Console.error(`Install doctor: ${error.detail}`).pipe(Effect.as(DOCTOR_NOT_INSPECTED)),
      }),
      Effect.flatMap((code) =>
        // Distinct non-zero codes let scripts tell proven fixes from true holds.
        code === 0 ? Effect.void : Effect.sync(() => void (process.exitCode = code)),
      ),
    ),
  ),
);

/** `t3 jones install …`: post-install inspection and maintenance without the desktop app. */
export const installDoctorCommand = Command.make("install").pipe(
  Command.withDescription(
    "Inspect, reconcile and close out the Laptop's Jones Code install without the desktop app.",
  ),
  Command.withSubcommands([doctor, installCloseoutCommand]),
);
