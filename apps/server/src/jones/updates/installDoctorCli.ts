// oxlint-disable effecttsgo/node-builtin-import -- Hashes a bounded helper file; the fleet preflight reads private install evidence.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { readInstallPlanDocument } from "@t3tools/shared/jones/installPlanStore";
import { readPrivateJson } from "@t3tools/shared/jones/privateJournal";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { baseDirFlag } from "../../cli/config.ts";
import { resolveBaseDir } from "../../os-jank.ts";
import { installCloseoutCommand, readVerifiedManualInstall } from "./installCloseoutCli.ts";
import {
  buildFleetReport,
  type FleetObservations,
  FleetNativeReaders,
  followerTargets,
  formatFleetReport,
  type LocalDoctorOutcome,
  type LocalEvidence,
  planEvidence,
  probeFollower,
  readFleetCredentials,
  readLinkedEnvironments,
  readStorage,
  sanitizeFleetFixture,
} from "./installDoctorFleet.ts";
import {
  DOCTOR_NOT_INSPECTED,
  doctorExitCode,
  doctorFindings,
  type DoctorFinding,
  formatDoctorFindings,
  InstallRetentionReport,
  type RetentionInspection,
  retentionInspection,
} from "./installDoctorFindings.ts";

/**
 * Headless `t3 jones install doctor`: runs the desktop's own native helper under its activation
 * lock, with no running desktop app. The helper owns the classifier and the retention closure;
 * this module finds a trusted helper, runs both inspections and reports findings by severity.
 */

export const SYSTEM_PYTHON = "/usr/bin/python3";
/** The parser line that only doctor-capable helper revisions contain. */
export const DOCTOR_HELPER_MARKER = "action.add_argument('--install-doctor', action='store_true')";
/** The parser line of helper revisions that can inspect install retention. */
export const RETENTION_HELPER_MARKER =
  "action.add_argument('--inspect-install-retention', action='store_true')";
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
const decodeRetention = Schema.decodeUnknownEffect(Schema.fromJsonString(InstallRetentionReport));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeFixture = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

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
  readonly inspectsRetention: boolean;
}

const sha256 = (content: string) => NodeCrypto.createHash("sha256").update(content).digest("hex");

const toSelectedHelper = (candidate: HelperCandidate): SelectedHelper => ({
  path: candidate.path,
  sha256: sha256(candidate.content),
  inspectsRetention: candidate.content.includes(RETENTION_HELPER_MARKER),
});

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
  return newest === undefined ? undefined : toSelectedHelper(newest);
}

export function formatDoctorReport(
  report: InstallDoctorReport,
  helper: SelectedHelper,
  retention: RetentionInspection,
  findings: ReadonlyArray<DoctorFinding>,
): string {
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
  lines.push(...formatDoctorFindings(findings, retention));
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
    return toSelectedHelper(candidate);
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

const runHelper = Effect.fn("InstallDoctor.runHelper")(function* (
  python: string,
  helper: SelectedHelper,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .string(
      ChildProcess.make(python, ["-I", "-B", helper.path, ...args], {
        stdin: "ignore",
        stderr: "inherit",
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new InstallDoctorError({ detail: `The native helper could not run: ${String(cause)}` }),
      ),
    );
});

/**
 * Retention never blocks an install, but a hold keeps recovery material, so the doctor reports
 * it beside the transactions. The helper computes the closure under the same activation lock
 * and removes nothing; like the desktop's startup inspection, it refreshes its proposal-only
 * plan record. Any failure is reported as not inspected rather than as clean.
 */
const inspectRetention = Effect.fn("InstallDoctor.inspectRetention")(function* (
  python: string,
  helper: SelectedHelper,
  manifest: string,
) {
  if (!helper.inspectsRetention)
    return {
      status: "could-not-inspect",
      reason: "this helper cannot inspect install retention",
    } satisfies RetentionInspection;
  return yield* runHelper(python, helper, [
    "--manifest",
    manifest,
    "--inspect-install-retention",
  ]).pipe(
    Effect.flatMap((stdout) => decodeRetention(stdout.trim())),
    Effect.map(retentionInspection),
    Effect.orElseSucceed((): RetentionInspection => ({
      status: "could-not-inspect",
      reason: "the native helper returned no install retention report",
    })),
  );
});

/** Runs the helper's journal-only doctor, then its retention inspection, under its activation lock. */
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
  const python = input.python ?? SYSTEM_PYTHON;
  const stdout = yield* runHelper(python, helper, [
    "--manifest",
    manifest,
    "--install-doctor",
    ...(input.fix ? ["--fix"] : []),
  ]);
  const report = yield* decodeReport(stdout.trim()).pipe(
    Effect.mapError(
      () =>
        // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
        new InstallDoctorError({
          detail: `The native helper at ${helper.path} returned no install doctor report.`,
        }),
    ),
  );
  const retention = yield* inspectRetention(python, helper, manifest);
  const now = yield* Clock.currentTimeMillis;
  return { report, helper, retention, findings: doctorFindings(report, retention, now) };
});

export interface FleetDoctorInput {
  readonly baseDir: string;
  readonly helper: string | undefined;
  readonly userId: number | undefined;
  readonly python?: string;
  /** Read-scope bearer tokens by environment ID; never printed or exported. */
  readonly credentials: ReadonlyMap<string, string>;
}

const LAPTOP_LABEL = "Laptop";

/**
 * The read-only fleet preflight: the Laptop's own doctor (inspect mode only), its plan journal,
 * attached DMGs and recovery storage, then every plan device and linked environment through
 * GET-only probes. A host that cannot be read is reported, never assumed healthy.
 */
export const runFleetDoctor = Effect.fn("InstallDoctor.runFleet")(function* (
  input: FleetDoctorInput,
) {
  const path = yield* Path.Path;
  const readers = yield* FleetNativeReaders;
  const home = path.resolve(input.baseDir);
  const runtime = path.join(home, "runtime");
  const doctor: LocalDoctorOutcome = yield* runInstallDoctor({ ...input, fix: false }).pipe(
    Effect.map((result): LocalDoctorOutcome => ({
      kind: "inspected",
      findings: result.findings,
      retention: result.retention,
      transactions: result.report.transactions as ReadonlyArray<Record<string, unknown>>,
    })),
    Effect.catchTags({
      InstallDoctorError: (error) =>
        Effect.succeed<LocalDoctorOutcome>({ kind: "failed", reason: error.detail }),
    }),
  );
  const local = yield* Effect.tryPromise({
    try: async (): Promise<LocalEvidence> => {
      const reading = await readVerifiedManualInstall(home);
      const manifest = (await readPrivateJson(
        path.join(runtime, "jones-active-install.json"),
        1 << 20,
      ).catch(() => null)) as Record<string, unknown> | null;
      const databasePath =
        typeof manifest?.databasePath === "string"
          ? manifest.databasePath
          : path.join(home, "userdata", "statev2.sqlite");
      return {
        label: LAPTOP_LABEL,
        ...(reading.build?.environmentId === undefined
          ? {}
          : { environmentId: reading.build.environmentId }),
        ...(reading.build === undefined
          ? {}
          : {
              build: {
                ...(reading.build.version === undefined ? {} : { version: reading.build.version }),
                ...(reading.build.sourceSha === undefined
                  ? {}
                  : { sourceSha: reading.build.sourceSha }),
                ...(reading.build.sourceTree === undefined
                  ? {}
                  : { sourceTree: reading.build.sourceTree }),
              },
            }),
        doctor,
        plan:
          reading.profile === undefined
            ? {
                kind: "unlocated",
                message:
                  "The plan journal cannot be located without the desktop profile in the active install manifest.",
              }
            : await readInstallPlanDocument({ home, profile: reading.profile }),
        images: await readers.attachedImages(),
        runtimeRoots: [runtime, await NodeFSP.realpath(runtime).catch(() => runtime)],
        storage: await readStorage(databasePath, readers.availableBytes),
      };
    },
    catch: (cause) =>
      new InstallDoctorError({
        detail: `The Laptop's install evidence could not be read: ${String(cause)}`,
      }),
  });
  const links = readLinkedEnvironments(path.join(home, "userdata", "statev2.sqlite"));
  const targets = followerTargets(
    local.plan.kind === "document" ? planEvidence(local.plan.document).devices : [],
    links.kind === "links" ? links.links : [],
    local.environmentId,
  );
  const probes = yield* Effect.forEach(
    targets,
    (target) =>
      probeFollower(target, input.credentials.get(target.environmentId)).pipe(
        Effect.map((probe) => ({ target, probe })),
      ),
    { concurrency: 4 },
  ).pipe(
    Effect.provide(FetchHttpClient.layer),
    // A redirect could carry the read credential to another origin.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );
  const report = buildFleetReport(
    local,
    probes,
    links.kind === "unreadable" ? links.reason : undefined,
  );
  const observations: FleetObservations = {
    ...(doctor.kind === "inspected"
      ? { local: { transactions: doctor.transactions, retention: doctor.retention } }
      : {}),
    followers: new Map(
      probes.flatMap(({ target, probe }) =>
        probe.kind === "failed"
          ? []
          : [
              [
                target.environmentId,
                probe.kind === "status"
                  ? { descriptor: probe.descriptor, status: probe.status }
                  : { descriptor: probe.descriptor },
              ] as const,
            ],
      ),
    ),
  };
  return { report, observations, home };
});

const fleetOnly = (flag: string) =>
  new InstallDoctorError({ detail: `${flag} applies only to --fleet or --export-fixture.` });

const doctor = Command.make("doctor", {
  baseDir: baseDirFlag,
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
  fix: Flag.Boolean("fix").pipe(
    Flag.withDescription(
      "Apply only proven abort-clean settlements and roll-forward reserve releases; never touch holds or retention.",
    ),
    Flag.withDefault(false),
  ),
  helper: Flag.String("helper").pipe(
    Flag.withDescription(
      "Native helper to run instead of the desktop's newest doctor-capable one.",
    ),
    Flag.optional,
  ),
  fleet: Flag.Boolean("fleet").pipe(
    Flag.withDescription(
      "Read-only preflight of the Laptop and every plan device and linked follower: build, capability, holds, plan, fences, DMGs and storage. Never changes a follower.",
    ),
    Flag.withDefault(false),
  ),
  fleetCredentials: Flag.String("fleet-credentials").pipe(
    Flag.withDescription(
      'Owner-only JSON file {"<environment-id>": "<token>"} of read-scope tokens issued on each follower (`t3 auth session issue --scopes orchestration:read`). Without one, follower state is reported as could-not-inspect.',
    ),
    Flag.optional,
  ),
  exportFixture: Flag.String("export-fixture").pipe(
    Flag.withDescription(
      "Run the fleet preflight and write a sanitized, secret-free JSON snapshot of the observed host shapes to this path for fleet rehearsal tests.",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Classify native install transactions and install retention headlessly. Only --fix settles proven entries; holds and retention are never changed. --fleet adds a read-only GO/HOLD/CLEANUP-ONLY/DEGRADED preflight of every follower. Exit 0 nothing blocks an install (cleanup holds and degraded legacy hosts are still listed), 1 only fixable local blockers, 2 held, 3 not inspected.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (platform !== "darwin")
        return yield* new InstallDoctorError({
          detail: "The install doctor reads the macOS desktop install; run it on that Mac.",
        });
      const exportPath = Option.getOrUndefined(flags.exportFixture);
      const credentialsPath = Option.getOrUndefined(flags.fleetCredentials);
      const fleet = flags.fleet || exportPath !== undefined;
      if (fleet && flags.fix)
        return yield* new InstallDoctorError({
          detail:
            "--fleet is read-only and never changes a follower, so it cannot be combined with --fix. Run `t3 jones install doctor --fix` without --fleet to settle proven Laptop entries, then rerun --fleet.",
        });
      if (!fleet && credentialsPath !== undefined) return yield* fleetOnly("--fleet-credentials");
      const configured = yield* Config.String("T3CODE_HOME").pipe(Config.option);
      const baseDir = yield* resolveBaseDir(
        Option.getOrUndefined(flags.baseDir) ?? Option.getOrUndefined(configured),
      );
      if (fleet) {
        const credentials =
          credentialsPath === undefined
            ? new Map<string, string>()
            : yield* Effect.tryPromise({
                try: () => readFleetCredentials(credentialsPath),
                catch: (cause) =>
                  new InstallDoctorError({
                    detail: cause instanceof Error ? cause.message : String(cause),
                  }),
              });
        const { report, observations, home } = yield* runFleetDoctor({
          baseDir,
          helper: Option.getOrUndefined(flags.helper),
          userId: yield* HostProcess.UserId,
          credentials,
        });
        if (exportPath !== undefined) {
          const fs = yield* FileSystem.FileSystem;
          const fixture = yield* Effect.try({
            try: () =>
              sanitizeFleetFixture(report, observations, {
                secrets: [...credentials.values()],
                homes: [home, NodeOS.homedir()],
                usernames: [NodeOS.userInfo().username],
              }),
            catch: (cause) =>
              new InstallDoctorError({
                detail: cause instanceof Error ? cause.message : String(cause),
              }),
          });
          const text = yield* encodeFixture(fixture).pipe(Effect.orDie);
          yield* fs.writeFileString(exportPath, `${text}\n`, { mode: 0o600 }).pipe(
            Effect.mapError(
              // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
              () => new InstallDoctorError({ detail: `Could not write ${exportPath}.` }),
            ),
          );
          yield* Console.error(`Install doctor: sanitized fleet fixture written to ${exportPath}.`);
        }
        yield* Console.log(
          flags.json ? yield* encodeJson(report).pipe(Effect.orDie) : formatFleetReport(report),
        );
        return report.exitCode;
      }
      const { report, helper, retention, findings } = yield* runInstallDoctor({
        baseDir,
        fix: flags.fix,
        helper: Option.getOrUndefined(flags.helper),
        userId: yield* HostProcess.UserId,
      });
      const exitCode = doctorExitCode(findings);
      yield* Console.log(
        flags.json
          ? yield* encodeJson({ ...report, helper, retention, findings, exitCode }).pipe(
              Effect.orDie,
            )
          : formatDoctorReport(report, helper, retention, findings),
      );
      return exitCode;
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
