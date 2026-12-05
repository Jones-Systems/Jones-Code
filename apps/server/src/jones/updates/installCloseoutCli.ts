// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Headless closeout reads native install evidence and the private plan journal.
// `t3 jones install closeout` reconciles the Laptop's plan journal against the verified running
// build without the desktop app. It shares the desktop's journal lock, schema validation and
// storage bounds, so it is safe while the desktop is closed, starting, or not answering its socket.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { FleetPlanDirectiveFenceEvidence } from "@t3tools/contracts/jones/fleet-updates";
import { JonesOperationId } from "@t3tools/contracts/jones/jonesOperations";
import {
  importDirectiveFence,
  reconcileVerifiedManualInstall,
  unresolvedRecoveryRows,
  type ManualSupersedeDecision,
  type UnresolvedRecoveryRow,
  type VerifiedManualInstall,
} from "@t3tools/shared/jones/installPlanCloseout";
import {
  commitRevision,
  createInstallPlanStore,
  type PlanDispositions,
} from "@t3tools/shared/jones/installPlanStore";
import { readPrivateJson } from "@t3tools/shared/jones/privateJournal";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { projectLocationFlags } from "../../cli/config.ts";
import { resolveBaseDir } from "../../os-jank.ts";

const SHA = /^[a-f0-9]{40}$/;
const GENERATION = /^[a-f0-9]{64}$/;
const GiB = 1024 ** 3;

export class InstallCloseoutError extends Data.TaggedError("InstallCloseoutError")<{
  readonly detail: string;
}> {
  override get message() {
    return this.detail;
  }
}

type ManifestReading =
  | { readonly kind: "verified"; readonly build: VerifiedManualInstall; readonly profile: string }
  | {
      readonly kind: "unverified";
      readonly reason: string;
      readonly build?: Partial<VerifiedManualInstall>;
      readonly profile?: string;
    };

const text = (value: unknown, pattern?: RegExp) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 4096 &&
  pattern?.test(value) !== false
    ? value
    : undefined;

/**
 * The active manifest and its matching launched manual receipt. Either both bind the same
 * generation, source, tree, version and environment, or the running build is not verified.
 */
export async function readVerifiedManualInstall(home: string): Promise<ManifestReading> {
  const runtime = NodePath.join(home, "runtime");
  let manifest: unknown;
  try {
    manifest = await readPrivateJson(NodePath.join(runtime, "jones-active-install.json"), 1 << 20);
  } catch {
    return {
      kind: "unverified",
      reason: "The active install manifest is unreadable or not private.",
    };
  }
  if (manifest === null || typeof manifest !== "object")
    return { kind: "unverified", reason: "No active install manifest is recorded on this host." };
  const m = manifest as Record<string, unknown>;
  const generation = text(m.generation, GENERATION);
  const build = {
    environmentId: text(m.environmentId),
    version: text(m.version),
    sourceSha: text(m.sourceSha, SHA),
    sourceTree: text(m.sourceTree, SHA),
    generation,
  };
  const profile = typeof m.profile === "string" ? m.profile : undefined;
  const partial = Object.fromEntries(
    Object.entries(build).filter(([, value]) => value !== undefined),
  ) as Partial<VerifiedManualInstall>;
  const unverified = (reason: string): ManifestReading => ({
    kind: "unverified",
    reason,
    build: partial,
    ...(profile === undefined ? {} : { profile }),
  });
  if (
    m.protocol !== 1 ||
    m.owner !== "desktop" ||
    generation === undefined ||
    build.environmentId === undefined ||
    build.version === undefined ||
    build.sourceSha === undefined ||
    build.sourceTree === undefined ||
    profile === undefined ||
    typeof m.home !== "string"
  )
    return unverified("The active install manifest is incomplete.");
  if (NodePath.resolve(m.home) !== NodePath.resolve(home))
    return unverified("The active install manifest belongs to another home directory.");
  if (m.transactionId !== `manual-${generation}`)
    return unverified(
      "The running build was not installed manually; finish its plan from the desktop app.",
    );
  let receipt: unknown;
  try {
    receipt = await readPrivateJson(
      NodePath.join(runtime, "jones-manual-installs", generation, "receipt.json"),
      1 << 20,
    );
  } catch {
    return unverified("The manual install receipt is unreadable or not private.");
  }
  const r = (receipt ?? {}) as Record<string, unknown>;
  const candidate = (r.candidate ?? {}) as Record<string, unknown>;
  if (
    r.protocol !== 1 ||
    r.operation !== "manual-install" ||
    r.phase !== "launched" ||
    r.transactionId !== generation ||
    r.recoveryReserveCleanup === "held" ||
    !NodeUtil.isDeepStrictEqual(r.nextActive, manifest) ||
    candidate.sourceSha !== build.sourceSha ||
    candidate.sourceTree !== build.sourceTree ||
    candidate.version !== build.version
  )
    return unverified("No launched manual install receipt matches the active manifest.");
  if (typeof m.executablePath !== "string") return unverified("The active executable is unknown.");
  try {
    if (!(await NodeFSP.stat(m.executablePath)).isFile())
      return unverified("The active executable is missing.");
  } catch {
    return unverified("The active executable is missing.");
  }
  return { kind: "verified", build: build as VerifiedManualInstall, profile };
}

export interface AttachedImage {
  readonly path: string;
  readonly devices: ReadonlyArray<string>;
}

/** Native DMG attachments, read through `hdiutil info -plist`; undefined when unavailable. */
async function readAttachedImages(): Promise<ReadonlyArray<AttachedImage> | undefined> {
  const run = (command: string, args: readonly string[], input?: string) =>
    new Promise<string>((resolve, reject) => {
      const child = NodeChildProcess.execFile(
        command,
        [...args],
        { encoding: "utf8", timeout: 15_000, maxBuffer: 8 << 20, killSignal: "SIGKILL" },
        (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
      );
      child.stdin?.on("error", () => child.kill("SIGKILL"));
      child.stdin?.end(input);
    });
  try {
    const plist = await run("/usr/bin/hdiutil", ["info", "-plist"]);
    const parsed = JSON.parse(
      await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], plist),
    ) as { images?: unknown };
    if (!Array.isArray(parsed.images)) return undefined;
    return parsed.images.map((image: Record<string, unknown>) => ({
      path: String(image["image-path"] ?? ""),
      devices: Array.isArray(image["system-entities"])
        ? image["system-entities"].map((entity: Record<string, unknown>) =>
            String(entity["dev-entry"] ?? ""),
          )
        : [],
    }));
  } catch {
    return undefined;
  }
}

async function countEntries(directory: string): Promise<number> {
  try {
    return (await NodeFSP.readdir(directory)).filter((name) => !name.startsWith(".")).length;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw cause;
  }
}

export interface CloseoutCheck {
  readonly id:
    | "running-build"
    | "plan-reconciled"
    | "dispositions-reconciled"
    | "recovery-rows"
    | "staging-leftovers"
    | "attached-dmgs"
    | "free-disk";
  readonly status: "pass" | "fail" | "warn";
  readonly detail: string;
}

export interface CloseoutReport {
  readonly schema: 1;
  readonly ok: boolean;
  readonly home: string;
  readonly running?: Partial<VerifiedManualInstall>;
  readonly changes: ReadonlyArray<string>;
  readonly decision?: ManualSupersedeDecision;
  readonly supersededPlanId?: string;
  readonly fenceImport?: { readonly result: "imported" | "unchanged" };
  readonly recoveryRows: ReadonlyArray<UnresolvedRecoveryRow>;
  readonly checks: ReadonlyArray<CloseoutCheck>;
}

export interface CloseoutInput {
  readonly home: string;
  readonly now: () => number;
  readonly uuid: () => string;
  readonly importFence?: {
    readonly planId: string;
    readonly environmentId: string;
    readonly directiveId: string;
    readonly proof: unknown;
  };
  readonly minimumFreeBytes?: number;
  /** Native readers; tests replace them with synthetic evidence. */
  readonly attachedImages?: () => Promise<ReadonlyArray<AttachedImage> | undefined>;
  readonly freeBytes?: (path: string) => Promise<number>;
}

const decodeFence = Schema.decodeUnknownOption(FleetPlanDirectiveFenceEvidence);
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

type JournalOutcome =
  | { readonly kind: "read-only"; readonly message: string }
  | { readonly kind: "fence-refused"; readonly reason: string }
  | {
      readonly kind: "reconciled";
      readonly applied: ReadonlyArray<string>;
      readonly reconciled?: ReturnType<typeof reconcileVerifiedManualInstall>;
      readonly fence?: { readonly result: "imported" | "unchanged" };
      readonly rows: ReadonlyArray<UnresolvedRecoveryRow>;
      readonly dispositions: PlanDispositions;
    };

/**
 * Reconciles the plan journal against the verified running build, optionally imports one exact
 * remote fence proof, and reports the closeout checklist. Repeating it changes nothing further.
 */
export async function runInstallCloseout(input: CloseoutInput): Promise<CloseoutReport> {
  const home = NodePath.resolve(input.home);
  const checks: CloseoutCheck[] = [];
  const reading = await readVerifiedManualInstall(home);
  checks.push(
    reading.kind === "verified"
      ? {
          id: "running-build",
          status: "pass",
          detail: `${reading.build.version} source ${reading.build.sourceSha} tree ${reading.build.sourceTree}`,
        }
      : { id: "running-build", status: "fail", detail: reading.reason },
  );
  let changes: string[] = [];
  let decision: ManualSupersedeDecision | undefined;
  let supersededPlanId: string | undefined;
  let fenceImport: CloseoutReport["fenceImport"];
  let recoveryRows: ReadonlyArray<UnresolvedRecoveryRow> = [];
  const profile = reading.profile;
  if (profile === undefined) {
    checks.push({
      id: "plan-reconciled",
      status: "fail",
      detail: "The plan journal cannot be located without a verified desktop profile.",
    });
  } else {
    const store = createInstallPlanStore({ home, profile });
    const now = new Date(input.now()).toISOString();
    const outcome = await store.transact<JournalOutcome>(async (snapshot) => {
      if (snapshot.readOnly !== undefined)
        return { ...snapshot, result: { kind: "read-only", message: snapshot.readOnly.message } };
      let document = snapshot.document;
      let dispositions = snapshot.dispositions;
      const applied: string[] = [];
      let reconciled: ReturnType<typeof reconcileVerifiedManualInstall> | undefined;
      if (reading.kind === "verified") {
        reconciled = reconcileVerifiedManualInstall({ document, dispositions }, reading.build, {
          now,
          planId: input.uuid,
        });
        document = reconciled.document;
        dispositions = reconciled.dispositions;
        applied.push(...reconciled.changes);
      }
      let fence: { readonly result: "imported" | "unchanged" } | undefined;
      if (input.importFence !== undefined) {
        const proof = decodeFence(input.importFence.proof);
        const imported = Option.isNone(proof)
          ? ({ kind: "refused", reason: "The fence proof is not a host directive fence." } as const)
          : importDirectiveFence(document, { ...input.importFence, proof: proof.value, now });
        // A refused import also leaves the reconciliation above unapplied.
        if (imported.kind === "refused")
          return { ...snapshot, result: { kind: "fence-refused", reason: imported.reason } };
        fence = { result: imported.kind };
        if (imported.kind === "imported") {
          document = imported.document;
          applied.push("imported-fence");
        }
      }
      // Unchanged inputs keep their identity, so a repeated closeout writes nothing.
      const next = commitRevision(snapshot.document, document);
      return {
        document: next,
        dispositions,
        result: {
          kind: "reconciled",
          applied,
          ...(reconciled === undefined ? {} : { reconciled }),
          ...(fence === undefined ? {} : { fence }),
          rows: unresolvedRecoveryRows(next),
          dispositions,
        },
      };
    });
    if (outcome.kind === "read-only")
      checks.push({ id: "plan-reconciled", status: "fail", detail: outcome.message });
    else if (outcome.kind === "fence-refused")
      throw new InstallCloseoutError({ detail: `Fence import refused: ${outcome.reason}` });
    else {
      changes = [...outcome.applied];
      decision = outcome.reconciled?.decision;
      supersededPlanId = outcome.reconciled?.supersededPlanId;
      fenceImport = outcome.fence;
      recoveryRows = outcome.rows;
      const keep = decision?.kind === "keep" ? decision.reason : undefined;
      checks.push(
        decision === undefined
          ? { id: "plan-reconciled", status: "fail", detail: "The running build is unverified." }
          : {
              id: "plan-reconciled",
              status: keep === "other-environment" ? "fail" : "pass",
              detail:
                decision.kind === "supersede"
                  ? `Archived plan ${supersededPlanId} as superseded by the verified manual install.`
                  : keep === "no-current-plan" || keep === "closed"
                    ? "No open plan remains."
                    : keep === "plan-target-running"
                      ? "The open plan targets the running build; finish it in the desktop app."
                      : keep === "not-newer"
                        ? "The open plan targets a newer build than the running one."
                        : keep === "plan-start-running"
                          ? "The open plan has not changed the running build yet."
                          : "The open plan belongs to another Laptop environment.",
            },
      );
      const running = reading.kind === "verified" ? reading.build.sourceSha : undefined;
      checks.push({
        id: "dispositions-reconciled",
        status:
          running !== undefined &&
          outcome.dispositions.targets.some((target) => target.targetSource === running)
            ? "pass"
            : "fail",
        detail:
          running === undefined
            ? "The running build is unverified."
            : `Running build ${running.slice(0, 7)} ${
                outcome.dispositions.targets.some((target) => target.targetSource === running)
                  ? "is recorded."
                  : "could not be recorded."
              }`,
      });
      checks.push({
        id: "recovery-rows",
        status: recoveryRows.length === 0 ? "pass" : "fail",
        detail:
          recoveryRows.length === 0
            ? "No unresolved recovery rows."
            : `${recoveryRows.length} unresolved recovery row(s) remain.`,
      });
    }
  }

  const runtime = NodePath.join(home, "runtime");
  const staging =
    (await countEntries(NodePath.join(runtime, "jones-updates", "staging"))) +
    (await countEntries(NodePath.join(runtime, "jones-updates", "attempt-selections")));
  checks.push({
    id: "staging-leftovers",
    status: staging === 0 ? "pass" : "warn",
    detail:
      staging === 0
        ? "No staging manifests remain."
        : `${staging} staging manifest(s) remain under jones-updates; the desktop retires them.`,
  });
  const images = await (input.attachedImages ?? readAttachedImages)();
  const realRuntime = await NodeFSP.realpath(runtime).catch(() => runtime);
  const owned =
    images?.filter((image) =>
      [runtime, realRuntime].some((root) => image.path.startsWith(`${root}${NodePath.sep}`)),
    ) ?? [];
  checks.push(
    images === undefined
      ? {
          id: "attached-dmgs",
          status: "fail",
          detail: "The DMG attachment inventory is unavailable.",
        }
      : {
          id: "attached-dmgs",
          status: owned.length === 0 ? "pass" : "fail",
          detail:
            owned.length === 0
              ? "No owned DMG is attached."
              : `Owned DMG attached: ${owned.map((image) => `${image.path} (${image.devices.join(", ")})`).join("; ")}. Run recover-cleanup for its held operation.`,
        },
  );
  const minimum = input.minimumFreeBytes ?? 10 * GiB;
  const free = await (
    input.freeBytes ??
    (async (path: string) => {
      const stat = await NodeFSP.statfs(path);
      return Number(stat.bavail) * Number(stat.bsize);
    })
  )(home);
  checks.push({
    id: "free-disk",
    status: free >= minimum ? "pass" : "fail",
    detail: `${(free / GiB).toFixed(1)} GiB free (minimum ${(minimum / GiB).toFixed(0)} GiB).`,
  });
  return {
    schema: 1,
    ok: checks.every((check) => check.status !== "fail"),
    home,
    ...(reading.build === undefined ? {} : { running: reading.build }),
    changes,
    ...(decision === undefined ? {} : { decision }),
    ...(supersededPlanId === undefined ? {} : { supersededPlanId }),
    ...(fenceImport === undefined ? {} : { fenceImport }),
    recoveryRows,
    checks,
  };
}

const MARK = { pass: "PASS", fail: "FAIL", warn: "WARN" } as const;

export function formatCloseoutReport(report: CloseoutReport): string {
  const lines = [
    `Jones install closeout: ${report.ok ? "PASS" : "FAIL"}`,
    ...(report.running?.sourceSha === undefined
      ? []
      : [`Running: ${report.running.version ?? "?"} ${report.running.sourceSha}`]),
    `Changes: ${report.changes.length === 0 ? "none" : report.changes.join(", ")}`,
    ...report.checks.map((check) => `[${MARK[check.status]}] ${check.id}: ${check.detail}`),
    ...report.recoveryRows.map(
      (row) =>
        `  recovery: plan ${row.planId} ${row.host} ${row.step} ${row.operationId}${row.current ? " (current)" : ""}`,
    ),
  ];
  return lines.join("\n");
}

const optionalId = (name: string) =>
  Flag.String(name).pipe(Flag.withSchema(JonesOperationId), Flag.optional);

export const installCloseoutCommand = Command.make("closeout", {
  ...projectLocationFlags,
  json: Flag.Boolean("json"),
  importFence: Flag.String("import-fence").pipe(
    Flag.withDescription(
      "Path to a remote host's verified fenced/superseded directive proof to record on its plan.",
    ),
    Flag.optional,
  ),
  planId: optionalId("plan-id"),
  environmentId: Flag.String("environment-id").pipe(Flag.optional),
  directiveId: optionalId("directive-id"),
}).pipe(
  Command.withDescription(
    "Reconcile the Laptop plan journal with the verified running build and print the post-install checklist.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const configured = yield* Config.String("T3CODE_HOME").pipe(Config.option);
      const home = yield* resolveBaseDir(
        Option.getOrUndefined(flags.baseDir) ?? Option.getOrUndefined(configured),
      );
      const fencePath = Option.getOrUndefined(flags.importFence);
      const planId = Option.getOrUndefined(flags.planId);
      const environmentId = Option.getOrUndefined(flags.environmentId);
      const directiveId = Option.getOrUndefined(flags.directiveId);
      if (
        fencePath !== undefined &&
        (planId === undefined || environmentId === undefined || directiveId === undefined)
      )
        return yield* new InstallCloseoutError({
          detail: "--import-fence requires --plan-id, --environment-id and --directive-id.",
        });
      const report = yield* Effect.tryPromise({
        try: async () =>
          runInstallCloseout({
            home,
            now: () => Date.now(),
            uuid: () => NodeCrypto.randomUUID(),
            ...(fencePath === undefined
              ? {}
              : {
                  importFence: {
                    planId: planId!,
                    environmentId: environmentId!,
                    directiveId: directiveId!,
                    proof: parseJson(await NodeFSP.readFile(fencePath, "utf8")),
                  },
                }),
          }),
        catch: (cause) =>
          cause instanceof InstallCloseoutError
            ? cause
            : new InstallCloseoutError({
                detail: `Closeout could not complete: ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
      });
      yield* Console.log(flags.json ? yield* encodeReport(report) : formatCloseoutReport(report));
      if (!report.ok)
        return yield* new InstallCloseoutError({
          detail: "Closeout found unresolved items. Review the checklist above.",
        });
    }),
  ),
);

/** `t3 jones install …`: post-install maintenance that does not need the desktop app. */
export const jonesInstallCommand = Command.make("install").pipe(
  Command.withDescription("Post-install maintenance for the Laptop's Jones Code install."),
  Command.withSubcommands([installCloseoutCommand]),
);
