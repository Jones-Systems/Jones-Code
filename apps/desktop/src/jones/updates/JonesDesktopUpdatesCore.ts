/* oxlint-disable t3code/no-rpc-permission-bypass -- The preserved controller client is a Jones Actions catalog client, never an environment RPC client. */
// oxlint-disable effecttsgo/node-builtin-import -- Native updater uses ordinary-UID filesystem and process operations.
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { readJonesBuildStartedAt } from "@t3tools/contracts/jones/fleet-updates";
import {
  JonesMigrationSeconds,
  type JonesInstallPlanLaptopEvidence,
} from "@t3tools/contracts/jones/installPlan";
import type { JonesRecoveryPreflightInput } from "@t3tools/contracts/jones/jonesOperations";
import type {
  JonesUpdateDownloadProgress,
  JonesUpdateProvenance,
  JonesUpdateState,
} from "@t3tools/contracts/jones/jonesUpdates";
import {
  NativeRecoveryPreflights,
  RecoveryPreflightRefused,
  type RecoveryReview,
} from "./recoveryPreflight.ts";
import {
  dropScratchName,
  type JonesNativeWriterAdmission,
} from "@t3tools/shared/jones/nativeWriterFence";
import type {
  LaptopCopyRecovery,
  LaptopInstallBinding,
  LaptopNativeOutcome,
  LaptopStartupPreimage,
} from "../installPlan/coordinator.ts";
import {
  JonesStagingStopped,
  JonesStagingExitUnproved,
  stagingFailureDetails,
} from "./stagingWorkerProtocol.ts";
import type { JonesPreparationCancel } from "./stagingWorkerClient.ts";
import type { DesktopFleetStore } from "../fleetUpdates/store.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import * as NodeUtil from "node:util";
import {
  JonesActionsClient,
  findJonesCompletedStage,
  matchesJonesArtifactReceipt,
  jonesCandidateHandle,
  validateJonesStagedArtifact,
  requireJonesStageDirectory,
  type JonesActionsCandidate,
  type JonesStagedArtifact,
} from "@t3tools/shared/jones/jonesActions";
import { readPrivateJson } from "@t3tools/shared/jones/privateJournal";
import { jonesSigningSource } from "./jonesSigningSource.ts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  JonesActiveInstall,
  JonesInstallIntent,
  requireWarmJonesInstallIntent,
  JonesStagedMacApp,
  type JonesActiveInstall as ActiveInstall,
  type JonesStagedMacApp as StagedMacApp,
} from "./jonesActivation.ts";
import {
  readMacBundleIdentity,
  requireStableMacAppPath,
  JonesCandidateStartupGateUnavailableError,
  preflightJonesCandidateStartupGate,
  runNativeCommand,
  writeJonesNativeFile,
} from "./jonesMacStagingChecks.ts";
import { jonesNativeHelperSource } from "./jonesNativeHelperSource.ts";
import { recordInstallRetentionReport, runBoundedInstallRetention } from "./installRetentionGc.ts";
import { jonesPreparationText } from "./jonesNativePreparation.ts";
import type {
  JonesDesktopPreparationState,
  PreparationHold,
} from "./backgroundPreparationPolicy.ts";
import type { prepareJonesStage, JonesPreparedStage, JonesStagingRoots } from "./stagingJobs.ts";
import type {
  checkStagedMacAppReadability,
  hashMacApp,
  stageJonesMacApp,
} from "./jonesMacStaging.ts";

const SourceHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const BuildMetadata = Schema.Struct({
  version: Schema.optionalKey(Schema.Unknown),
  jonesBuildStartedAt: Schema.optionalKey(Schema.Unknown),
  t3codeCommitHash: Schema.optionalKey(SourceHash),
  jonesSource: Schema.optionalKey(
    Schema.Struct({
      repository: Schema.Literal("Jones-Systems/Jones-Code"),
      sha: SourceHash,
      tree: SourceHash,
    }),
  ),
});
const ActivationJournal = Schema.Struct({
  preEffect: Schema.optionalKey(
    Schema.Struct({
      phase: Schema.Literals(["intent", "preparing", "quiescent"]),
      step: Schema.Literals([
        "storage",
        "reserve",
        "bundle",
        "stop-processes",
        "quiescence",
        "pair",
      ]),
      reason: Schema.String,
      diagnostics: Schema.optionalKey(
        Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number])),
      ),
      relaunch: Schema.Literals(["started", "skipped"]),
    }),
  ),
  phaseBeforeBlock: Schema.optionalKey(Schema.String),
  legacySettlement: Schema.optionalKey(
    Schema.Struct({
      basis: Schema.Literals(["interrupted-preparation", "unstarted-activation"]),
      settledBy: Schema.Literal("startup"),
      evidence: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
    }),
  ),
  intent: Schema.Struct({
    ...JonesInstallIntent.fields,
    stateRecovery: Schema.optionalKey(Schema.Literal("clone-required")),
  }),
  phase: Schema.String,
  message: Schema.optionalKey(Schema.String),
  recovery: Schema.optionalKey(
    Schema.Struct({
      method: Schema.Literals(["clone", "copy", "sqlite-backup"]),
      strictClone: Schema.optionalKey(Schema.Boolean),
      copyFallback: Schema.optionalKey(Schema.Boolean),
      bytes: Schema.Number,
      startedAt: Schema.Number,
      completedAt: Schema.Number,
    }),
  ),
});
const StageSelection = Schema.Struct({
  schema: Schema.Literal(1),
  source: Schema.Literal("jones-actions"),
  home: Schema.String,
  profile: Schema.NullOr(Schema.String),
  currentVersion: Schema.String,
  installedSource: SourceHash,
  active: Schema.NullOr(JonesActiveInstall),
  artifactDirectory: Schema.String,
  app: JonesStagedMacApp,
});
const NativeStageReceipt = Schema.Struct({
  app: JonesStagedMacApp,
  artifact: Schema.Unknown,
  candidate: Schema.Unknown,
});

const decodeNativeSelectionResult = Schema.decodeUnknownSync(
  Schema.Struct({
    protocol: Schema.Literal(1),
    operation: Schema.Literals(["discard-staged", "claim-preparation", "claim-activation"]),
    handle: Schema.String,
    transactionId: Schema.optionalKey(Schema.String),
    status: Schema.Literals([
      "discarded",
      "preparation-claimed",
      "claimed",
      "refused",
      "uncertain",
    ]),
    intentPath: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
  }),
);

const decodeNativePreparationResult = Schema.decodeUnknownSync(
  Schema.Struct({
    protocol: Schema.Literal(1),
    operation: Schema.Literals(["inspect-preparation", "retire-preparation"]),
    transactionId: Schema.String,
    status: Schema.Literals(["ready", "retired", "refused", "uncertain"]),
    evidence: Schema.optionalKey(Schema.String),
    planSha256: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
  }),
);
const decodeNativeStartupInspection = Schema.decodeUnknownSync(
  Schema.Struct({
    protocol: Schema.Literal(1),
    operation: Schema.Literal("inspect-laptop-startup"),
    status: Schema.Literal("settled"),
    manifestSha256: Schema.String,
    selectionSha256: Schema.String,
  }),
);
const decodePreparationFailure = Schema.decodeUnknownSync(
  Schema.Struct({ protocol: Schema.Literal(1), reason: Schema.String }),
);
const decodeNativeWithdrawalResult = Schema.decodeUnknownSync(
  Schema.Struct({
    protocol: Schema.Literal(1),
    operation: Schema.Literal("withdraw-preparation"),
    transactionId: Schema.String,
    status: Schema.Literals(["withdrawn", "refused", "uncertain"]),
    claimSha256: Schema.optionalKey(Schema.String),
    proofPath: Schema.optionalKey(Schema.String),
    proofSha256: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
  }),
);
const decodeNativeRetirementResult = Schema.decodeUnknownSync(
  Schema.Struct({
    protocol: Schema.Literal(1),
    operation: Schema.Literals(["inspect-retirement", "retire-transaction"]),
    transactionId: Schema.String,
    status: Schema.Literals(["ready", "retired", "refused", "uncertain"]),
    planSha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
    activeBinding: Schema.optionalKey(JonesActiveInstall),
    journalSha256: Schema.optionalKey(Schema.String),
    targets: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    reconciliation: Schema.optionalKey(Schema.Boolean),
    reason: Schema.optionalKey(Schema.String),
  }),
);

const decodeBuildMetadata = Schema.decodeUnknownSync(BuildMetadata);
const decodeActiveInstall = Schema.decodeUnknownSync(JonesActiveInstall);
const decodeStagedApp = Schema.decodeUnknownSync(JonesStagedMacApp);
const isMigrationSeconds = Schema.is(JonesMigrationSeconds);
const compiledDecodeUnknownSync1 = Schema.decodeUnknownSync(ActivationJournal);

const decodeActivationJournal = (value: unknown) => {
  requireWarmJonesInstallIntent(
    typeof value === "object" && value !== null && "intent" in value ? value.intent : undefined,
  );
  return compiledDecodeUnknownSync1(value);
};
const decodeEnvironmentId = Schema.decodeUnknownSync(EnvironmentId);
const decodeStageSelection = Schema.decodeUnknownSync(StageSelection);
const decodeNativeStageReceipt = Schema.decodeUnknownSync(NativeStageReceipt);
const decodeAttemptSelection = Schema.decodeUnknownSync(
  Schema.Struct({
    protocol: Schema.Literal(1),
    transactionId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    stagedHandle: Schema.String,
    selectionPath: Schema.String,
    selectionSha256: Schema.String,
    expected: JonesActiveInstall,
  }),
);

function jonesContinuationReceiptPath(home: string, transactionId: string): string {
  if (!/^[a-f0-9]{64}$/.test(transactionId))
    throw new Error("Invalid Jones native transaction ID.");
  return NodePath.join(
    home,
    "runtime",
    "jones-updates",
    "transactions",
    transactionId,
    "continuation.json",
  );
}

async function readNativeEvidenceFile(path: string): Promise<Buffer> {
  if ((await NodeFSP.realpath(path)) !== path)
    throw new Error("Native evidence path is not exact.");
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o022) !== 0 ||
      info.size > 1024 * 1024
    )
      throw new Error("Native evidence ownership or bounds changed.");
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const current = await NodeFSP.lstat(path);
    if (
      bytesRead !== info.size ||
      current.dev !== info.dev ||
      current.ino !== info.ino ||
      current.size !== info.size ||
      current.mtimeMs !== info.mtimeMs
    )
      throw new Error("Native evidence changed during read.");
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/** A displayable native cause. System errors carry paths, so only their code is shown. */
function nativeFailureReason(cause: unknown): string {
  if (typeof cause === "object" && cause !== null && "code" in cause)
    return typeof cause.code === "string" && /^[A-Z0-9_]{1,32}$/.test(cause.code)
      ? `system error ${cause.code}`
      : "unexpected system error";
  const text = cause instanceof Error ? jonesPreparationText(cause.message) : "";
  return text.length === 0 ? "unexpected error" : text.replace(/\.$/, "");
}

function provenance(candidate: JonesActionsCandidate, buildStartedAt: string | undefined) {
  return {
    repository: candidate.repository,
    sourceSha: candidate.source,
    sourceTree: candidate.tree,
    workflow: candidate.workflow,
    runId: candidate.runId,
    runAttempt: candidate.runAttempt,
    artifactId: candidate.artifactId,
    artifactDigest: candidate.artifactDigest,
    platform: candidate.platform,
    architecture: candidate.architecture,
    version: candidate.version,
    ...(buildStartedAt === undefined ? {} : { buildStartedAt }),
  } as const;
}

export interface JonesDesktopDownloadSelection {
  readonly artifactId: number;
  readonly sourceSha: string;
}
export interface JonesDesktopDownloadResult {
  readonly accepted: boolean;
  readonly completed: boolean;
  readonly createdStagedHandle?: string;
  readonly refusal?: "selection-mismatch";
  readonly stopped?: boolean;
  readonly held?: { readonly pid: number; readonly processGroup: number };
  readonly failureMessage?: string;
  readonly heldCode?: "copy-unconfirmed" | "exit-unproved";
}

export type JonesLegacyProcessProof = { readonly pid: number; readonly identity: string };
export type JonesProcessRole = { readonly pid: number; readonly role: "main" | "backend" };
export type JonesKernelProcessProof = {
  readonly pid: number;
  readonly startSec: number;
  readonly startUsec: number;
  readonly executable: string;
};

const validProcessPid = (pid: unknown): pid is number =>
  typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 2147483647;

export function jonesNativeProcessRoles(
  main: number,
  backends: readonly number[],
): JonesProcessRole[] {
  if (!validProcessPid(main) || backends.some((pid) => !validProcessPid(pid)))
    throw new Error("Invalid native writer PID.");
  const pids = [...new Set(backends)].filter((pid) => pid !== main);
  if (pids.length >= 256) throw new Error("Too many native writers.");
  return [{ pid: main, role: "main" }, ...pids.map((pid) => ({ pid, role: "backend" as const }))];
}

export async function captureJonesNativeProcesses(
  helper: string,
  supplied: readonly JonesLegacyProcessProof[] | readonly JonesProcessRole[],
): Promise<{
  processes: readonly JonesLegacyProcessProof[] | readonly JonesProcessRole[];
  proofs: readonly JonesLegacyProcessProof[] | readonly JonesKernelProcessProof[];
}> {
  const processes = supplied.map((proof) => ({ ...proof }));
  const roles = processes.some((proof) => "role" in proof);
  if (!roles) {
    if (
      processes.length > 256 ||
      !processes.every(
        (proof) =>
          Object.keys(proof).length === 2 &&
          Number.isInteger(proof.pid) &&
          proof.pid > 0 &&
          "identity" in proof &&
          typeof proof.identity === "string" &&
          proof.identity.trim(),
      )
    )
      throw new Error("Invalid legacy native writer proofs.");
    return {
      processes: processes as JonesLegacyProcessProof[],
      proofs: processes as JonesLegacyProcessProof[],
    };
  }
  if (
    !processes.length ||
    processes.length > 256 ||
    !processes.every(
      (proof) =>
        Object.keys(proof).length === 2 &&
        validProcessPid(proof.pid) &&
        "role" in proof &&
        (proof.role === "main" || proof.role === "backend"),
    ) ||
    new Set(processes.map((proof) => proof.pid)).size !== processes.length ||
    processes.filter((proof) => "role" in proof && proof.role === "main").length !== 1
  )
    throw new Error("Invalid native writer roles.");
  const deadline = performance.now() + 30000;
  const proofs: JonesKernelProcessProof[] = [];
  for (const role of processes) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("Native writer capture deadline expired.");
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>(
      (resolve, reject) => {
        NodeChildProcess.execFile(
          "/usr/bin/python3",
          [helper, "--process-identity", String(role.pid)],
          {
            encoding: "utf8",
            maxBuffer: 4096,
            timeout: Math.max(1, Math.floor(Math.min(5000, remaining))),
          },
          (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr })),
        );
      },
    );
    if (stderr.trim() || performance.now() > deadline)
      throw new Error("Native writer inspection failed.");
    const proof: unknown = JSON.parse(stdout);
    if (proof === null || typeof proof !== "object" || Array.isArray(proof))
      throw new Error("Invalid native writer identity.");
    const value = proof as Record<string, unknown>;
    if (
      Object.keys(value).length !== 4 ||
      !validProcessPid(value.pid) ||
      value.pid !== role.pid ||
      typeof value.startSec !== "number" ||
      !Number.isSafeInteger(value.startSec) ||
      value.startSec < 0 ||
      typeof value.startUsec !== "number" ||
      !Number.isInteger(value.startUsec) ||
      value.startUsec < 0 ||
      value.startUsec >= 1000000 ||
      typeof value.executable !== "string" ||
      !value.executable.startsWith("/") ||
      value.executable.includes("\0") ||
      Buffer.byteLength(value.executable, "utf8") >= 4096
    )
      throw new Error("Invalid native writer identity.");
    proofs.push(value as JonesKernelProcessProof);
  }
  return { processes: processes as JonesProcessRole[], proofs };
}

interface LaptopReadiness {
  readonly owner: JonesNativeWriterAdmission;
  readonly backendPid: number;
  readonly run: object;
}

function sameLaptopReadiness(
  before: LaptopReadiness,
  after: LaptopReadiness | undefined,
): after is LaptopReadiness {
  return (
    after !== undefined &&
    after.owner === before.owner &&
    after.backendPid === before.backendPid &&
    after.run === before.run
  );
}

export interface JonesDesktopUpdateOptions {
  readonly home: string;
  readonly appRoot: string;
  readonly appPath: string;
  readonly executablePath: string;
  readonly profile: string | undefined;
  readonly activeGeneration: string | undefined;
  readonly trialDescriptorPath?: string | undefined;
  readonly architecture: "x64" | "arm64";
  readonly platform: "darwin";
  readonly initialState: DesktopUpdateState;
  readonly disabledByEnv: boolean;
  readonly fleet?: Pick<DesktopFleetStore, "bindInstall" | "recordOutcome">;
  readonly plan?: {
    readonly takeDirectMigrationLimit?: (
      handle: string,
      generation: string,
    ) => Promise<number | undefined>;
    readonly bindLaptopInstall: (binding: LaptopInstallBinding) => Promise<void>;
    readonly recordLaptopOutcome: (outcome: LaptopNativeOutcome) => Promise<void>;
    readonly preparationHeld?: (operationId?: string) => Promise<boolean>;
    readonly recordLaptopAdmission?: (
      operationId: string,
      expected?: LaptopCopyRecovery["expected"],
    ) => Promise<void>;
    readonly recordLaptopWorker?: (input: {
      readonly operationId: string;
      readonly pid: number;
      readonly processGroup: number;
    }) => Promise<void>;
  };
  readonly cancelPreparation?: (token: string) => Promise<JonesPreparationCancel>;
  readonly preparationExited?: (token: string) => boolean;
  readonly preparationWorker?: () =>
    | { readonly pid: number; readonly processGroup: number }
    | undefined;
  readonly onState: (state: DesktopUpdateState) => Promise<void>;
  readonly onStagingFailure?: (details: ReturnType<typeof stagingFailureDetails>) => Promise<void>;
  readonly onDownloadProgressState?: (state: DesktopUpdateState) => Promise<void>;
  /** Resolves with the backend's state; its message explains a missing preparation receipt. */
  readonly prepareNative?: (
    stagedHandle: string,
    transactionId: string,
    active: ActiveInstall,
  ) => Promise<{ readonly phase?: string; readonly message?: string } | void>;
  readonly processProofs: () => Promise<
    readonly JonesLegacyProcessProof[] | readonly JonesProcessRole[]
  >;
  readonly listener: () => Promise<string>;
  readonly timestamp: () => Promise<string>;
  readonly ordinaryRecoveryReadiness?: () => Promise<LaptopReadiness | undefined>;
  readonly client?: Pick<JonesActionsClient, "check" | "stage"> &
    Partial<Pick<JonesActionsClient, "listQualifiedBuilds">>;
  /** Test adapter; production reads the installed bundle through the native plist boundary. */
  readonly readInstalledBundleIdentity?: typeof readMacBundleIdentity;
  readonly stageApp?: typeof stageJonesMacApp;
  readonly validateArtifact?: typeof validateJonesStagedArtifact;
  /**
   * Downloads and verifies the artifact and app. Production runs it in the separate preparation
   * process; the default stages in this process with `client` and `stageApp`.
   */
  readonly prepareStage?: (
    candidate: JonesActionsCandidate,
    roots: JonesStagingRoots,
    onVerifying: () => Promise<void>,
    options: {
      readonly token: string;
      readonly onDownloadProgress: (progress: JonesUpdateDownloadProgress | undefined) => void;
      readonly onStarted?: (worker: {
        readonly pid: number;
        readonly processGroup: number;
      }) => Promise<void>;
    },
  ) => Promise<JonesPreparedStage>;
}

export type JonesSupersedeResult = "replaced" | "refused" | "uncertain" | "download-failed";

type DesktopDownloadWork = {
  token: string;
  operationId?: string;
  source: string;
  stopRequested: boolean;
  admitted: boolean;
  pending: Promise<JonesDesktopDownloadResult> | undefined;
  binding: Promise<void>;
  worker?: { readonly pid: number; readonly processGroup: number };
};

type SelectedAttempt = { readonly stagedHandle: string; readonly transactionId: string };
type ExitedActivation = {
  readonly attempt: SelectedAttempt;
  readonly active: ActiveInstall;
  readonly manifestRaw: string;
  readonly intent: object;
};

/** Leaves the first minute after startup to the window and the backend. */
const INSTALL_CLEANUP_DELAY_MS = 60_000;

/** One host-owned checker. Downloads retain a fixed candidate; later checks cannot replace Install. */
const compiledDecodeUnknownSync2 = Schema.decodeUnknownSync(
  Schema.Struct({
    protocol: Schema.Literal(1),
    status: Schema.Literals(["reconciled", "refused"]),
    active: Schema.optionalKey(JonesActiveInstall),
    reason: Schema.optionalKey(Schema.String),
  }),
);

type OrdinaryRecoveryUnproved =
  | "generation-invalid"
  | "readiness-unavailable"
  | "owner-not-current"
  | "receipt-unavailable"
  | "proof-unreadable"
  | "binding-mismatch"
  | "readiness-changed"
  | "proof-changed";

const decodeIncomingRecovery4 = Schema.decodeUnknownSync(
  Schema.Struct({
    protocol: Schema.Literal(1),
    operation: Schema.Literal("manual-install"),
    phase: Schema.Literal("launched"),
    automaticContinuationRequested: Schema.Literal(false),
    transactionId: Schema.String,
    nextActive: JonesActiveInstall,
    candidate: Schema.Struct({
      appPath: Schema.String,
      executablePath: Schema.String,
      sourceSha: Schema.String,
      sourceTree: Schema.String,
      version: Schema.String,
      appDigest: Schema.String,
      bundleIdentifier: Schema.optionalKey(Schema.String),
    }),
  }),
);

export interface JonesControllerNativeStaging {
  readonly prepareJonesStage: typeof prepareJonesStage;
  readonly stageJonesMacApp: typeof stageJonesMacApp;
  readonly hashMacApp?: typeof hashMacApp;
  readonly checkStagedMacAppReadability: typeof checkStagedMacAppReadability;
}

export class JonesDesktopUpdateController {
  readonly #recoveryPreflights = new NativeRecoveryPreflights();
  #recoveryInspectorReady = false;
  #startupInspection:
    | {
        readonly active: ActiveInstall;
        readonly helper: string;
        readonly selection: {
          readonly stage: StagedMacApp;
          readonly path: string;
          readonly sha256: string;
        };
      }
    | undefined;
  #state: DesktopUpdateState;
  #source: string | undefined;
  #installedSource: JonesUpdateState["installedSource"];
  #candidate: JonesActionsCandidate | undefined;
  #candidateBuildStartedAt: string | undefined;
  #currentBuildStartedAt: string | undefined;
  #staged: StagedMacApp | undefined;
  #unavailableStage: { readonly stage: StagedMacApp; readonly message: string } | undefined;
  #stageHydrationBlocked = false;
  #provedCopyOperation: string | undefined;
  #selectedAttempt: SelectedAttempt | undefined;
  #exitedActivation: ExitedActivation | undefined;
  #busy: "check" | "download" | "install" | "discard" | "reclaim" | null = null;
  /** The newest build the last check offered, even while an older one stays staged. */
  #latest: JonesActionsCandidate | undefined;
  #latestBuildStartedAt: string | undefined;
  #bootstrap: ActiveInstall | undefined;
  #nativeActivationBlocked = false;
  #unconfirmedDiscard: { readonly selectionName: string; readonly handle: string } | undefined;
  get #activationBlocked(): boolean {
    return this.#nativeActivationBlocked || this.#unconfirmedDiscard !== undefined;
  }
  #candidateStartupGateUnavailable = false;
  #terminalPhase: "committed" | "rolled-back" | undefined;
  #activationMessage: string | undefined;
  #lastJournal: typeof ActivationJournal.Type | undefined;
  #activeCommittedTransaction: string | undefined;
  #pendingTrialGeneration: string | undefined;
  #trialRefresh: Promise<void> | undefined;
  #checkClassification: JonesUpdateState["checkClassification"];
  #download: DesktopDownloadWork | undefined;
  #heldDownload: { readonly pid: number; readonly processGroup: number } | undefined;
  #heldCopy = false;
  #helperTurn: Promise<void> = Promise.resolve();
  #cleanup: Promise<void> | undefined;
  #cleanupTimer: ReturnType<typeof NodeTimers.setTimeout> | undefined;
  readonly #options: JonesDesktopUpdateOptions;
  readonly #nativeStaging: JonesControllerNativeStaging;
  readonly #client: NonNullable<JonesDesktopUpdateOptions["client"]>;

  constructor(options: JonesDesktopUpdateOptions, nativeStaging: JonesControllerNativeStaging) {
    this.#options = options;
    this.#nativeStaging = nativeStaging;
    this.#client = options.client ?? new JonesActionsClient();
    this.#state = options.initialState;
  }

  get state() {
    return this.#state;
  }
  get busy() {
    return this.#busy;
  }
  async refreshStageAvailability(): Promise<void> {
    const stage = this.#staged;
    if (this.#busy !== null || stage === undefined || this.#unavailableStage?.stage === stage)
      return;
    let message: string;
    try {
      await this.#nativeStaging.checkStagedMacAppReadability(stage);
      return;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      message =
        code === "ENOENT" || code === "ENOTDIR"
          ? "The staged app is missing."
          : "The staged app could not be read.";
    }
    if (this.#busy !== null || this.#staged !== stage || this.#unavailableStage?.stage === stage)
      return;
    // Keep the bound selection and receipts intact for recovery.
    this.#unavailableStage = { stage, message };
    await this.#publish("blocked", "downloaded", message);
  }
  get latestAvailable() {
    return this.#latest;
  }
  get stagedBuild():
    | { readonly handle: string; readonly source: string; readonly version: string }
    | undefined {
    return this.#staged === undefined
      ? undefined
      : {
          handle: this.#staged.handle,
          source: this.#staged.sourceSha,
          version: this.#staged.version,
        };
  }
  /** Both bundles and the recovery binding an install nobody confirmed has to prove first. */
  get unattendedTarget() {
    const staged = this.#staged;
    const active = this.#bootstrap;
    return staged === undefined || active === undefined
      ? undefined
      : {
          handle: staged.handle,
          version: staged.version,
          sourceSha: staged.sourceSha,
          installedApp: active.appPath,
          stagedApp: staged.appPath,
          recovery: {
            environmentId: decodeEnvironmentId(active.environmentId),
            stagedHandle: staged.handle,
            currentVersion: this.#state.currentVersion,
            expectedInstalledSource: active.sourceSha,
          },
        };
  }
  /** Why automatic preparation must not touch the stage; a claimed install pins it. */
  get preparationHold(): PreparationHold | undefined {
    const phase = this.#state.jones?.phase;
    if (this.#busy === "install" || phase === "preparing" || phase === "installing")
      return { kind: "install" };
    if (this.#activationBlocked)
      return {
        kind: "blocked",
        ...(this.#state.message === null ? {} : { message: this.#state.message }),
      };
    if (this.#source === undefined || this.#options.disabledByEnv || this.#bootstrap === undefined)
      return {
        kind: "unavailable",
        ...(this.#state.message === null ? {} : { message: this.#state.message }),
      };
    return undefined;
  }
  isStaged(binding: {
    targetSource: string;
    targetTree: string;
    stagedHandle?: string;
    currentVersion?: string;
    expectedInstalledSource?: string;
  }): boolean {
    return (
      this.#staged !== undefined &&
      this.#staged.sourceSha === binding.targetSource &&
      this.#staged.sourceTree === binding.targetTree &&
      (binding.stagedHandle === undefined || this.#staged.handle === binding.stagedHandle) &&
      (binding.currentVersion === undefined ||
        binding.currentVersion === this.#state.currentVersion) &&
      (binding.expectedInstalledSource === undefined ||
        binding.expectedInstalledSource === this.#source) &&
      !this.#activationBlocked
    );
  }

  async laptopEvidence(preimage?: LaptopStartupPreimage): Promise<JonesInstallPlanLaptopEvidence> {
    if (
      !this.#heldCopy &&
      this.#heldDownload !== undefined &&
      this.#download !== undefined &&
      this.#options.preparationExited?.(this.#download.token) === true
    ) {
      this.#heldDownload = undefined;
      this.#download = undefined;
      if (this.#busy === "download") this.#busy = null;
    }
    if (preimage !== undefined) {
      const evidence = await this.#inspectLaptopStartup(preimage);
      if (evidence !== undefined) return evidence;
    }
    return this.#rolloutEvidence();
  }

  async #rolloutEvidence(
    readReadiness = () => this.#options.ordinaryRecoveryReadiness?.(),
  ): Promise<JonesInstallPlanLaptopEvidence> {
    const observedAt = await this.#options.timestamp();
    const bootstrap = this.#bootstrap;
    const base: JonesInstallPlanLaptopEvidence = {
      observedAt,
      activationBlocked: this.#activationBlocked || this.#heldDownload !== undefined,
      activeVersion: this.#state.currentVersion,
      ...(bootstrap === undefined
        ? {}
        : {
            environmentId: decodeEnvironmentId(bootstrap.environmentId),
            activeGeneration: bootstrap.generation,
            activeSource: bootstrap.sourceSha,
            activeTree: bootstrap.sourceTree,
          }),
    };
    if (base.activationBlocked)
      return (await this.#canReopenToCheckInstall())
        ? { ...base, reopenToCheckInstall: true }
        : base;
    if (bootstrap === undefined) return base;
    return bootstrap.transactionId === `manual-${bootstrap.generation}` && this.#busy === null
      ? this.#ordinaryRecoveryEvidence(base, bootstrap, readReadiness)
      : this.#committedLaptopEvidence(base, bootstrap);
  }

  async #committedLaptopEvidence(
    base: JonesInstallPlanLaptopEvidence,
    bootstrap: ActiveInstall,
  ): Promise<JonesInstallPlanLaptopEvidence> {
    if (this.#activeCommittedTransaction === undefined) return base;
    try {
      const active = decodeActiveInstall(
        JSON.parse(await NodeFSP.readFile(this.manifestPath, "utf8")),
      );
      const journal = decodeActivationJournal(
        JSON.parse(
          await NodeFSP.readFile(
            NodePath.join(
              this.updaterRoot,
              "transactions",
              this.#activeCommittedTransaction,
              "journal.json",
            ),
            "utf8",
          ),
        ),
      );
      if (
        JSON.stringify(active) !== JSON.stringify(bootstrap) ||
        journal.phase !== "resumed" ||
        active.generation !== journal.intent.transactionId ||
        active.transactionId !== journal.intent.transactionId ||
        journal.intent.staged.sourceSha !== active.sourceSha ||
        journal.intent.staged.sourceTree !== active.sourceTree ||
        journal.intent.staged.appDigest !== active.appDigest ||
        journal.intent.expected.home !== active.home ||
        journal.intent.expected.profile !== active.profile ||
        journal.intent.expected.environmentId !== active.environmentId
      )
        return { ...base, activationBlocked: true };
      return { ...base, committedTransactionId: journal.intent.transactionId };
    } catch {
      return { ...base, activationBlocked: true };
    }
  }

  async #inspectLaptopStartup(
    preimage: LaptopStartupPreimage,
  ): Promise<JonesInstallPlanLaptopEvidence | undefined> {
    const inspection = this.#startupInspection;
    if (inspection === undefined) return undefined;
    const { active } = inspection;
    if (
      active.environmentId !== preimage.environmentId ||
      active.generation !== preimage.fromGeneration ||
      active.sourceSha !== preimage.fromSource ||
      active.sourceTree !== preimage.fromTree
    )
      return undefined;
    const { stage, path, sha256 } = inspection.selection;
    const current = () =>
      this.#startupInspection === inspection &&
      this.#bootstrap === active &&
      this.#staged === stage &&
      this.#busy === null &&
      this.#heldDownload === undefined &&
      this.isStaged({
        stagedHandle: preimage.stagedHandle,
        targetSource: preimage.targetSource,
        targetTree: preimage.targetTree,
        currentVersion: preimage.currentVersion,
        expectedInstalledSource: preimage.fromSource,
      });
    if (!current()) return undefined;

    const hash = (raw: NodeCrypto.BinaryLike) =>
      NodeCrypto.createHash("sha256").update(raw).digest("hex");
    let before: LaptopReadiness;
    let manifestRaw: Buffer;
    try {
      const readiness = await this.#options.ordinaryRecoveryReadiness?.();
      if (
        readiness === undefined ||
        !Number.isSafeInteger(readiness.backendPid) ||
        readiness.backendPid <= 1
      )
        return undefined;
      before = readiness;
      before.owner.assertCurrent();
      manifestRaw = await readNativeEvidenceFile(this.manifestPath);
      const manifest = JSON.parse(manifestRaw.toString("utf8"));
      if (
        !NodeUtil.isDeepStrictEqual(decodeActiveInstall(manifest), active) ||
        before.owner.binding.manifestSha256 !== hash(JSON.stringify(manifest)) ||
        (await readNativeEvidenceFile(inspection.helper)).toString("utf8") !==
          jonesNativeHelperSource ||
        !current()
      )
        return undefined;
    } catch {
      return undefined;
    }

    const manifestSha256 = hash(manifestRaw);
    const settled = await this.#runHelper(
      [
        inspection.helper,
        "--manifest",
        this.manifestPath,
        "--inspect-laptop-startup",
        stage.handle,
        "--manifest-sha256",
        manifestSha256,
        "--selection",
        path,
        "--selection-sha256",
        sha256,
      ],
      5000,
    )
      .then((stdout) => {
        const result = decodeNativeStartupInspection(JSON.parse(stdout));
        return result.manifestSha256 === manifestSha256 && result.selectionSha256 === sha256;
      })
      .catch(() => false);

    const selectionUnchanged =
      settled &&
      (await readNativeEvidenceFile(path).then(
        (raw) => hash(raw) === sha256,
        () => false,
      ));
    const manifestUnchanged = await readNativeEvidenceFile(this.manifestPath).then(
      (raw) => raw.equals(manifestRaw),
      () => false,
    );
    // The rollout proof is collected after inspection. Losing the inspected run fences this observation.
    let readinessLost = false;
    const readSameRun = async () => {
      if (readinessLost) return undefined;
      try {
        const ready = await this.#options.ordinaryRecoveryReadiness?.();
        if (sameLaptopReadiness(before, ready)) {
          ready.owner.assertCurrent();
          return ready;
        }
      } catch {
        // The original owner's readiness could not be proved.
      }
      readinessLost = true;
      return undefined;
    };
    const evidence = await this.#rolloutEvidence(readSameRun);
    if (evidence.activationBlocked) return evidence;
    // Ordinary proof already rechecked the same run and files at the end of collection.
    if (
      !manifestUnchanged ||
      (evidence.ordinaryRecovery === undefined && (await readSameRun()) === undefined) ||
      this.#bootstrap !== active
    ) {
      const {
        ordinaryRecovery: _ordinary,
        committedTransactionId: _committed,
        ...unproved
      } = evidence;
      return unproved;
    }
    return selectionUnchanged && current()
      ? { ...evidence, startupInspectionComplete: true }
      : evidence;
  }

  async #canReopenToCheckInstall(): Promise<boolean> {
    const exit = this.#exitedActivation;
    if (exit === undefined) return false;
    const current = () =>
      this.#exitedActivation === exit &&
      this.#nativeActivationBlocked &&
      this.#selectedAttempt === exit.attempt &&
      this.#bootstrap === exit.active &&
      this.#staged?.handle === exit.attempt.stagedHandle &&
      this.#busy !== "install";
    if (!current()) return false;
    try {
      const tx = NodePath.join(this.updaterRoot, "transactions", exit.attempt.transactionId);
      const read = async (name: string): Promise<unknown> =>
        JSON.parse((await readNativeEvidenceFile(NodePath.join(tx, name))).toString("utf8"));
      const intent = await read("intent.json");
      const raw = await read("journal.json");
      const journal = decodeActivationJournal(raw);
      // The exit event identifies the child. Its terminal record must still bind the
      // same request and unchanged manifest before suggesting another startup check.
      return (
        journal.phase === "rolled-back" &&
        journal.preEffect?.relaunch === "skipped" &&
        journal.preEffect.reason === "preparation-failed" &&
        NodeUtil.isDeepStrictEqual(intent, exit.intent) &&
        typeof raw === "object" &&
        raw !== null &&
        "intent" in raw &&
        NodeUtil.isDeepStrictEqual(raw.intent, intent) &&
        (await readNativeEvidenceFile(this.manifestPath)).toString("utf8") === exit.manifestRaw &&
        current()
      );
    } catch {
      return false;
    }
  }

  async #ordinaryRecoveryEvidence(
    base: JonesInstallPlanLaptopEvidence,
    bootstrap: ActiveInstall,
    readReadiness: () => Promise<LaptopReadiness | undefined> | undefined,
  ): Promise<JonesInstallPlanLaptopEvidence> {
    // Each refusal names its first failed check so plan status can explain withheld publication.
    const unproved = (code: OrdinaryRecoveryUnproved): JonesInstallPlanLaptopEvidence => ({
      ...base,
      ordinaryRecoveryUnproved: code,
    });
    let step: OrdinaryRecoveryUnproved = "readiness-unavailable";
    try {
      if (!/^[a-f0-9]{64}$/.test(bootstrap.generation)) return unproved("generation-invalid");
      const before = await readReadiness();
      if (
        before === undefined ||
        !Number.isSafeInteger(before.backendPid) ||
        before.backendPid <= 1
      )
        return unproved("readiness-unavailable");
      step = "owner-not-current";
      before.owner.assertCurrent();
      step = "receipt-unavailable";
      const path = NodePath.join(
        this.#options.home,
        "runtime",
        "jones-manual-installs",
        bootstrap.generation,
        "receipt.json",
      );
      if ((await NodeFSP.realpath(path)) !== path) return unproved("receipt-unavailable");
      step = "proof-unreadable";
      const read = async (file: string) => {
        const input = await NodeFSP.open(
          file,
          NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
        );
        try {
          const stat = await input.stat();
          if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.size > 1024 * 1024 ||
            stat.uid !== process.getuid?.() ||
            (stat.mode & 0o077) !== 0
          )
            throw new Error("Ordinary recovery proof ownership or bounds changed.");
          const bytes = Buffer.alloc(1024 * 1024 + 1);
          const { bytesRead } = await input.read(bytes, 0, bytes.length, 0);
          if (bytesRead > 1024 * 1024)
            throw new Error("Ordinary recovery proof exceeds its bound.");
          return bytes.subarray(0, bytesRead);
        } finally {
          await input.close();
        }
      };
      const manifestRaw = await read(this.manifestPath);
      const manifest = JSON.parse(manifestRaw.toString("utf8"));
      const active = decodeActiveInstall(manifest);
      const receiptRaw = await read(path);
      const receipt = decodeIncomingRecovery4(JSON.parse(receiptRaw.toString("utf8")));
      const hash = (raw: NodeCrypto.BinaryLike) =>
        NodeCrypto.createHash("sha256").update(raw).digest("hex");
      const manifestSha256 = hash(JSON.stringify(manifest));
      const owner = before.owner.binding;
      const executable = NodePath.relative(
        receipt.candidate.appPath,
        receipt.candidate.executablePath,
      );
      // A launched receipt needs the present native owner and ready backend run.
      if (
        !NodeUtil.isDeepStrictEqual(active, bootstrap) ||
        !NodeUtil.isDeepStrictEqual(receipt.nextActive, active) ||
        receipt.transactionId !== active.generation ||
        active.transactionId !== `manual-${active.generation}` ||
        receipt.candidate.sourceSha !== active.sourceSha ||
        receipt.candidate.sourceTree !== active.sourceTree ||
        receipt.candidate.version !== active.version ||
        receipt.candidate.appDigest !== active.appDigest ||
        receipt.candidate.bundleIdentifier !== active.bundleIdentifier ||
        !NodePath.isAbsolute(receipt.candidate.appPath) ||
        !NodePath.isAbsolute(receipt.candidate.executablePath) ||
        !executable ||
        executable === ".." ||
        executable.startsWith(`..${NodePath.sep}`) ||
        NodePath.isAbsolute(executable) ||
        NodePath.join(active.appPath, executable) !== active.executablePath ||
        owner.manifestSha256 !== manifestSha256 ||
        owner.home !== active.home ||
        owner.databasePath !== active.databasePath ||
        owner.profile !== active.profile ||
        owner.environmentId !== active.environmentId ||
        owner.sourceSha !== active.sourceSha ||
        owner.sourceTree !== active.sourceTree ||
        owner.version !== active.version
      )
        return unproved("binding-mismatch");
      step = "readiness-changed";
      const after = await readReadiness();
      if (
        !sameLaptopReadiness(before, after) ||
        !NodeUtil.isDeepStrictEqual(after.owner.binding, owner)
      )
        return unproved("readiness-changed");
      step = "owner-not-current";
      after.owner.assertCurrent();
      step = "proof-changed";
      if (
        !(await read(this.manifestPath)).equals(manifestRaw) ||
        !(await read(path)).equals(receiptRaw) ||
        this.#bootstrap !== bootstrap ||
        this.#busy !== null ||
        this.#activationBlocked
      )
        return unproved("proof-changed");
      step = "owner-not-current";
      after.owner.assertCurrent();
      return {
        ...base,
        ordinaryRecovery: {
          transactionId: active.transactionId,
          activeGeneration: active.generation,
          manifestSha256,
          receiptSha256: hash(receiptRaw),
        },
      };
    } catch {
      return unproved(step);
    }
  }

  async retiredLaptopInstall(binding: LaptopInstallBinding): Promise<boolean> {
    if (
      this.#busy !== null ||
      this.#activationBlocked ||
      this.#bootstrap === undefined ||
      !/^[a-f0-9]{64}$/.test(binding.transactionId)
    )
      return false;
    try {
      const directory = NodePath.join(
        this.updaterRoot,
        "retired-preparations",
        binding.transactionId,
      );
      if ((await NodeFSP.realpath(directory)) !== directory) return false;
      const info = await NodeFSP.lstat(directory);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
        return false;
      const absent = async (path: string) => {
        try {
          await NodeFSP.lstat(path);
          return false;
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code === "ENOENT") return true;
          throw cause;
        }
      };
      if (!(await absent(NodePath.join(this.updaterRoot, "transactions", binding.transactionId))))
        return false;
      const read = async (path: string) => {
        const input = await NodeFSP.open(
          path,
          NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
        );
        try {
          const stat = await input.stat();
          if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.size > 1024 * 1024 ||
            stat.uid !== process.getuid?.() ||
            (stat.mode & 0o077) !== 0
          )
            throw new Error("Retirement proof ownership or bounds changed.");
          const bytes = Buffer.alloc(1024 * 1024 + 1);
          const { bytesRead } = await input.read(bytes, 0, bytes.length, 0);
          if (bytesRead > 1024 * 1024) throw new Error("Retirement proof exceeds its bound.");
          const raw = bytes.subarray(0, bytesRead);
          return { raw, value: JSON.parse(raw.toString("utf8")) as Record<string, unknown> };
        } finally {
          await input.close();
        }
      };
      const hash = (raw: NodeCrypto.BinaryLike) =>
        NodeCrypto.createHash("sha256").update(raw).digest("hex");
      const canonical = (value: unknown): unknown =>
        Array.isArray(value)
          ? value.map(canonical)
          : typeof value === "object" && value !== null
            ? Object.fromEntries(
                Object.keys(value)
                  .sort()
                  .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
              )
            : value;
      const intent = await read(NodePath.join(directory, "preparation-retirement.json"));
      const receipt = await read(NodePath.join(directory, "preparation-retirement-receipt.json"));
      const plan = intent.value.plan as Record<string, unknown>;
      const active = decodeActiveInstall(plan.activeBinding);
      // The archive proves the old attempt ended; it says nothing about the running target.
      if (
        active.generation !== binding.fromGeneration ||
        active.home !== this.#bootstrap.home ||
        active.databasePath !== this.#bootstrap.databasePath ||
        active.profile !== this.#bootstrap.profile ||
        active.environmentId !== this.#bootstrap.environmentId ||
        plan.protocol !== 1 ||
        plan.transactionId !== binding.transactionId ||
        plan.retiredPath !== directory ||
        intent.value.protocol !== 1 ||
        !["withdrawn", "backend-refused", "requester-exited", "writers-quiescent"].includes(
          String(intent.value.evidence),
        )
      )
        return false;
      // Match the native helper's sorted, ASCII-escaped retirement digest.
      const canonicalPlan = JSON.stringify(canonical(plan)).replace(
        /[^\x00-\x7f]/g,
        (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
      if (
        intent.value.planSha256 !== hash(canonicalPlan) ||
        !NodeUtil.isDeepStrictEqual(receipt.value, {
          protocol: 1,
          transactionId: binding.transactionId,
          planSha256: intent.value.planSha256,
          status: "retired",
          evidence: intent.value.evidence,
        })
      )
        return false;
      const records = plan.records as Record<string, string>;
      const allowed = new Set([
        "prepare-intent.json",
        "prepare-request.json",
        "prepare-refused.json",
        "prepare-failure.json",
        "prepare-dispatched.json",
        "continuation.json",
        "activation-request.json",
        "preparation-withdrawal.json",
      ]);
      if (
        records === null ||
        typeof records !== "object" ||
        Object.keys(records).length > allowed.size
      )
        return false;
      const expectedNames = new Set([
        ...Object.keys(records),
        "preparation-retirement.json",
        "preparation-retirement-receipt.json",
        "attempt-selection.json",
      ]);
      const names = await NodeFSP.readdir(directory);
      if (names.length !== expectedNames.size || names.some((name) => !expectedNames.has(name)))
        return false;
      for (const [name, digest] of Object.entries(records)) {
        if (!allowed.has(name) || hash((await read(NodePath.join(directory, name))).raw) !== digest)
          return false;
      }
      const claim = await read(NodePath.join(directory, "prepare-intent.json"));
      const attempt = await read(NodePath.join(directory, "attempt-selection.json"));
      const value = claim.value;
      if (
        records["prepare-intent.json"] !== hash(claim.raw) ||
        plan.attemptSha256 !== hash(attempt.raw) ||
        value.protocol !== 1 ||
        value.transactionId !== binding.transactionId ||
        value.stagedHandle !== binding.stagedHandle ||
        typeof value.selectionPath !== "string" ||
        NodePath.dirname(value.selectionPath) !== NodePath.join(this.updaterRoot, "staging") ||
        typeof value.selectionSha256 !== "string"
      )
        return false;
      if (
        ![2, 3].includes(value.preparationClaimProtocol as number) ||
        !NodeUtil.isDeepStrictEqual(value, {
          protocol: 1,
          preparationClaimProtocol: value.preparationClaimProtocol,
          stagedHandle: binding.stagedHandle,
          transactionId: binding.transactionId,
          selectionPath: value.selectionPath,
          selectionSha256: value.selectionSha256,
          home: active.home,
          databasePath: active.databasePath,
          profile: active.profile,
          environmentId: active.environmentId,
        })
      )
        return false;
      if (
        !NodeUtil.isDeepStrictEqual(attempt.value, {
          protocol: 1,
          transactionId: binding.transactionId,
          stagedHandle: binding.stagedHandle,
          selectionPath: value.selectionPath,
          selectionSha256: value.selectionSha256,
          expected: active,
        })
      )
        return false;
      const attemptPath = NodePath.join(
        this.updaterRoot,
        "attempt-selections",
        `${hash(`${value.selectionPath}\n${value.selectionSha256}`)}.json`,
      );
      if (plan.attemptSelection !== attemptPath) return false;
      if ((await NodeFSP.realpath(value.selectionPath)) !== value.selectionPath) return false;
      const selection = await read(value.selectionPath);
      const staged = decodeStageSelection(selection.value).app;
      if (
        hash(selection.raw) !== value.selectionSha256 ||
        staged.handle !== binding.stagedHandle ||
        staged.sourceSha !== binding.targetSource ||
        staged.sourceTree !== binding.targetTree
      )
        return false;
      if (intent.value.evidence === "withdrawn") {
        if (
          value.preparationClaimProtocol !== 3 ||
          !NodeUtil.isDeepStrictEqual(
            (await read(NodePath.join(directory, "preparation-withdrawal.json"))).value,
            {
              protocol: 1,
              withdrawalProtocol: 1,
              transactionId: binding.transactionId,
              claimSha256: hash(claim.raw),
              claim: value,
              expected: active,
              evidence: "withdrawal-protocol",
            },
          )
        )
          return false;
      } else if (
        ["prepare-dispatched.json", "continuation.json", "activation-request.json"].some(
          (name) => name in records,
        )
      )
        return false;
      const helper = NodePath.join(
        this.updaterRoot,
        `activate-v1-${hash(jonesNativeHelperSource)}.py`,
      );
      const helperInfo = await NodeFSP.lstat(helper);
      if (
        !helperInfo.isFile() ||
        helperInfo.isSymbolicLink() ||
        helperInfo.nlink !== 1 ||
        helperInfo.uid !== process.getuid?.() ||
        (helperInfo.mode & 0o777) !== 0o700 ||
        (await NodeFSP.readFile(helper, "utf8")) !== jonesNativeHelperSource
      )
        return false;
      const inspection = decodeNativePreparationResult(
        JSON.parse(
          await this.#runHelper([
            helper,
            "--manifest",
            this.manifestPath,
            "--inspect-preparation",
            binding.transactionId,
          ]),
        ),
      );
      return (
        inspection.operation === "inspect-preparation" &&
        inspection.status === "retired" &&
        inspection.transactionId === binding.transactionId &&
        inspection.planSha256 === intent.value.planSha256 &&
        this.#busy === null &&
        !this.#activationBlocked &&
        (await absent(NodePath.join(this.updaterRoot, "transactions", binding.transactionId))) &&
        (await absent(NodePath.join(directory, "intent.json"))) &&
        (await absent(NodePath.join(directory, "journal.json")))
      );
    } catch {
      return false;
    }
  }

  async stopDownload(input: {
    readonly operationId?: string;
    readonly sourceSha: string;
  }): Promise<JonesPreparationCancel> {
    const work = this.#download;
    if (
      work === undefined ||
      work.source !== input.sourceSha ||
      (input.operationId !== undefined && work.operationId !== input.operationId)
    )
      return this.#staged?.sourceSha === input.sourceSha ? "completed" : "not-running";
    if (work.admitted) return "not-stoppable-phase";
    work.stopRequested = true;
    // A stop before prepareStage is called prevents spawn; the download checks this flag.
    if (this.#busy !== "download") return "not-running";
    const result = await this.#options.cancelPreparation?.(work.token);
    if (result === "not-running") {
      const finished = await work.pending;
      return finished?.stopped
        ? "stopped"
        : finished?.completed
          ? "completed"
          : finished?.held
            ? "exit-unproved"
            : "not-running";
    }
    if (result === "exit-unproved") this.#heldDownload = this.#options.preparationWorker?.();
    return result ?? "not-stoppable-phase";
  }

  get manifestPath() {
    return NodePath.join(this.#options.home, "runtime", "jones-active-install.json");
  }
  get updaterRoot() {
    return NodePath.join(this.#options.home, "runtime", "jones-updates");
  }

  async #selectionBinding() {
    return {
      schema: 1 as const,
      source: "jones-actions" as const,
      home: await NodeFSP.realpath(this.#options.home),
      profile:
        this.#options.profile === undefined ? null : await NodeFSP.realpath(this.#options.profile),
      currentVersion: this.#state.currentVersion,
      installedSource: this.#source ?? "",
      active: this.#bootstrap ?? null,
    };
  }

  async #selectionFile(): Promise<string> {
    const binding = await this.#selectionBinding();
    const digest = NodeCrypto.createHash("sha256")
      .update(
        JSON.stringify({
          ...binding,
          terminalTransaction: this.#lastJournal?.intent.transactionId,
        }),
      )
      .digest("hex");
    return NodePath.join(this.updaterRoot, "staging", `${binding.installedSource}-${digest}.json`);
  }

  async #selectAttempt(
    stagedHandle: string,
    selectionPath: string,
    selectionSha256: string,
    expected: ActiveInstall,
  ): Promise<string> {
    const binding = {
      protocol: 1 as const,
      stagedHandle,
      selectionPath,
      selectionSha256,
      expected,
    };
    const directory = NodePath.join(this.updaterRoot, "attempt-selections");
    const key = NodeCrypto.createHash("sha256")
      .update(`${selectionPath}\n${selectionSha256}`)
      .digest("hex");
    const path = NodePath.join(directory, `${key}.json`);
    const read = async () => {
      const info = await NodeFSP.lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 131072)
        throw new Error("Native attempt selection is not a bounded regular file.");
      const attempt = decodeAttemptSelection(JSON.parse(await NodeFSP.readFile(path, "utf8")));
      for (const key of [
        "protocol",
        "stagedHandle",
        "selectionPath",
        "selectionSha256",
        "expected",
      ] as const)
        if (JSON.stringify(attempt[key]) !== JSON.stringify(binding[key]))
          throw new Error("The persisted native attempt binding changed.");
      for (const parentPath of [directory, this.updaterRoot]) {
        const parent = await NodeFSP.open(parentPath, "r");
        try {
          await parent.sync();
        } finally {
          await parent.close();
        }
      }
      return attempt.transactionId;
    };
    try {
      return await read();
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    const scratch = NodePath.join(
      directory,
      `${key}.${NodeCrypto.randomBytes(16).toString("hex")}.pending`,
    );
    try {
      await writeJonesNativeFile(
        scratch,
        JSON.stringify({ ...binding, transactionId: NodeCrypto.randomBytes(32).toString("hex") }) +
          "\n",
        0o600,
      );
      try {
        await NodeFSP.link(scratch, path);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      }
      const parent = await NodeFSP.open(directory, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    } finally {
      await NodeFSP.unlink(scratch).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause;
      });
    }
    // Read the winning immutable record before dispatch; a lost reply must retain this attempt ID.
    return read();
  }

  async #hydrateStage() {
    const selectionFile = await this.#selectionFile();
    dropScratchName(selectionFile);
    let raw: string;
    try {
      const info = await NodeFSP.lstat(selectionFile);
      if (!info.isFile() || info.size > 131072)
        throw new Error("Unknown occupied native staging selection.");
      raw = await NodeFSP.readFile(selectionFile, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
      throw cause;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch (cause) {
      throw new Error(
        `The selected-update record is unreadable. Quit Jones Code and inspect it with rescue-laptop-update.py --move-aside-selection ${NodePath.basename(selectionFile)}.`,
        { cause },
      );
    }
    const selection = decodeStageSelection(decoded);
    const binding = await this.#selectionBinding();
    for (const key of [
      "schema",
      "source",
      "home",
      "profile",
      "currentVersion",
      "installedSource",
      "active",
    ] as const) {
      if (JSON.stringify(selection[key]) !== JSON.stringify(binding[key]))
        throw new Error("Staged native runtime binding changed.");
    }
    if (!/^[a-f0-9]{64}$/.test(selection.app.handle))
      throw new Error("Unknown native staged handle.");
    const appsRoot = await NodeFSP.realpath(NodePath.join(this.updaterRoot, "apps"));
    const expectedDirectory = await requireJonesStageDirectory(
      NodePath.join(this.updaterRoot, "artifacts"),
      selection.app.handle,
      selection.artifactDirectory,
    );
    const appDirectory = await requireJonesStageDirectory(
      appsRoot,
      selection.app.handle,
      NodePath.dirname(selection.app.appPath),
    );
    const artifact = await (this.#options.validateArtifact ?? validateJonesStagedArtifact)(
      expectedDirectory,
    );
    if (
      artifact.stagedHandle !== selection.app.handle ||
      artifact.candidate.installedSource !== this.#source ||
      artifact.candidate.platform !== "darwin" ||
      artifact.candidate.architecture !== this.#options.architecture ||
      selection.app.sourceSha !== artifact.candidate.source ||
      selection.app.sourceTree !== artifact.candidate.tree ||
      selection.app.version !== artifact.candidate.version ||
      selection.app.receiptPath !== NodePath.join(appDirectory, "mac-app-receipt.json") ||
      (selection.app.bundleIdentifier !== undefined &&
        (await readMacBundleIdentity(selection.app.appPath)).bundleIdentifier !==
          selection.app.bundleIdentifier)
    )
      throw new Error("Staged native app or artifact integrity changed.");
    const info = await NodeFSP.lstat(selection.app.receiptPath);
    if (!info.isFile() || info.size > 131072) throw new Error("Unknown native app receipt.");
    const receipt = decodeNativeStageReceipt(
      JSON.parse(await NodeFSP.readFile(selection.app.receiptPath, "utf8")),
    );
    if (
      JSON.stringify(receipt.app) !== JSON.stringify(selection.app) ||
      !(await matchesJonesArtifactReceipt(
        receipt.artifact,
        artifact,
        NodePath.join(this.updaterRoot, "artifacts"),
      )) ||
      JSON.stringify(receipt.candidate) !== JSON.stringify(artifact.candidate)
    )
      throw new Error("Native app receipt bindings changed.");
    this.#candidate = artifact.candidate;
    this.#candidateBuildStartedAt = undefined;
    this.#staged = selection.app;
    return {
      stage: selection.app,
      path: selectionFile,
      sha256: NodeCrypto.createHash("sha256").update(raw).digest("hex"),
    };
  }

  async #publish(
    phase: JonesUpdateState["phase"],
    status: DesktopUpdateState["status"],
    message?: string,
    errorContext: DesktopUpdateState["errorContext"] = null,
  ): Promise<void> {
    const unavailable = this.#unavailableStage;
    const stageUnavailable = unavailable !== undefined && unavailable.stage === this.#staged;
    if (
      stageUnavailable &&
      status === "downloaded" &&
      (phase === "staged" || phase === "blocked")
    ) {
      phase = "blocked";
      message = unavailable.message;
    }
    const candidateGateUnavailable =
      this.#candidateStartupGateUnavailable ||
      (this.#staged !== undefined && this.#staged.startupGateProtocol !== 1);
    if (candidateGateUnavailable && message === undefined) {
      message =
        "The staged candidate lacks qualified startupGateProtocol:1; its fixed selection was retained.";
    }
    const checkedAt =
      this.#busy === "check" ? await this.#options.timestamp() : this.#state.checkedAt;
    const reason =
      this.#source === undefined
        ? "source-unqualified"
        : this.#activationBlocked || stageUnavailable
          ? "blocked"
          : this.#options.disabledByEnv || this.#bootstrap === undefined
            ? "bootstrap-required"
            : candidateGateUnavailable
              ? "source-unqualified"
              : undefined;
    const currentAttempt =
      this.#selectedAttempt?.stagedHandle === this.#staged?.handle
        ? this.#selectedAttempt?.transactionId
        : undefined;
    const journal =
      currentAttempt === undefined || this.#lastJournal?.intent.transactionId === currentAttempt
        ? this.#lastJournal
        : undefined;
    const measuredRecovery = journal?.recovery;
    // Older cp -c journals and new opportunistic copies cannot prove shared blocks.
    const recovery =
      measuredRecovery !== undefined &&
      ((measuredRecovery.method === "clone" && measuredRecovery.strictClone === true) ||
        measuredRecovery.method === "sqlite-backup" ||
        (measuredRecovery.method === "copy" && measuredRecovery.copyFallback !== false))
        ? measuredRecovery
        : undefined;
    const journalDescribesPhase =
      phase === "committed" ||
      phase === "rolled-back" ||
      (phase === "blocked" && journal?.phase !== "resumed" && journal?.phase !== "rolled-back");
    const updateId =
      currentAttempt ?? (journalDescribesPhase ? journal?.intent.transactionId : undefined);
    const outcomeStatus =
      journal?.phase === "resumed"
        ? "committed"
        : journal?.phase === "rolled-back"
          ? "rolled-back"
          : journal === undefined
            ? undefined
            : "blocked";
    const jones: JonesUpdateState = {
      source: "jones-actions",
      channel: "jones-main",
      ...(this.#checkClassification === undefined
        ? {}
        : { checkClassification: this.#checkClassification }),
      phase,
      ...(this.#installedSource === undefined ? {} : { installedSource: this.#installedSource }),
      ...(updateId === undefined ? {} : { updateId }),
      ...(journal === undefined || outcomeStatus === undefined
        ? {}
        : {
            outcome: {
              status: outcomeStatus,
              fromVersion: journal.intent.expected.version,
              targetVersion: journal.intent.staged.version,
              ...(journal.message === undefined ? {} : { reason: journal.message }),
            },
          }),
      ...(recovery === undefined
        ? {}
        : {
            recovery: {
              method:
                recovery.strictClone === true && recovery.method === "clone" ? "clone" : "copy",
              requested:
                journal?.intent.stateRecovery === "clone-required"
                  ? "clone-required"
                  : "clone-or-copy",
              bytes: recovery.bytes,
              completedAt: DateTime.formatIso(DateTime.fromEpochSeconds(recovery.completedAt)),
              durationMs: Math.round((recovery.completedAt - recovery.startedAt) * 1000),
            },
          }),
      capability: {
        ...(this.#bootstrap === undefined ||
        !this.#recoveryInspectorReady ||
        this.#options.disabledByEnv
          ? {}
          : { recoveryPolicy: 1 as const }),
        check: this.#source !== undefined && !this.#options.disabledByEnv,
        download: this.#source !== undefined && !this.#options.disabledByEnv,
        install: reason === undefined && phase !== "installing",
        downloadProgress: 1,
        ...(reason === undefined ? {} : { reason }),
      },
      ...(this.#candidate === undefined
        ? {}
        : { provenance: provenance(this.#candidate, this.#candidateBuildStartedAt) }),
      ...(this.#staged === undefined ? {} : { stagedHandle: this.#staged.handle }),
      ...(this.#bootstrap === undefined
        ? {}
        : {
            environmentId: decodeEnvironmentId(this.#bootstrap.environmentId),
            currentVersion: this.#state.currentVersion,
            ...(this.#currentBuildStartedAt === undefined
              ? {}
              : { currentBuildStartedAt: this.#currentBuildStartedAt }),
          }),
      statusRevision: (this.#state.jones?.statusRevision ?? 0) + 1,
      ...(message === undefined ? {} : { message }),
      ...(checkedAt === null ? {} : { checkedAt }),
    };
    this.#state = {
      ...this.#state,
      jones,
      status,
      checkedAt,
      enabled: jones.capability.check,
      availableVersion: this.#staged?.version ?? this.#candidate?.version ?? null,
      downloadedVersion: this.#staged?.version ?? null,
      downloadPercent: this.#staged === undefined ? null : 100,
      message: message ?? null,
      errorContext,
      canRetry: phase === "error" || phase === "blocked" || phase === "staged",
    };
    await this.#options.onState(this.#state);
  }

  async #adopt(
    metadata: typeof BuildMetadata.Type,
    previous?: ActiveInstall,
  ): Promise<ActiveInstall> {
    if (
      metadata.jonesSource === undefined ||
      this.#options.profile === undefined ||
      this.#options.disabledByEnv
    )
      throw new Error("Source-qualified app and native profile are required for setup.");
    const transactions = await NodeFSP.readdir(
      NodePath.join(this.updaterRoot, "transactions"),
    ).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return [];
      throw cause;
    });
    if (transactions.length > 0 && previous === undefined)
      throw new Error("Retained native transactions require reconciliation before app setup.");
    const appPath = await requireStableMacAppPath(this.#options.appPath);
    const bundle = await readMacBundleIdentity(appPath);
    const executablePath = await NodeFSP.realpath(this.#options.executablePath);
    if (bundle.version !== this.#state.currentVersion || executablePath !== bundle.executablePath)
      throw new Error("The running executable does not match its app bundle.");
    const home = await NodeFSP.realpath(this.#options.home);
    const databasePath = await NodeFSP.realpath(NodePath.join(home, "userdata", "statev2.sqlite"));
    const environmentId = decodeEnvironmentId(
      (await NodeFSP.readFile(NodePath.join(home, "userdata", "environment-id"), "utf8")).trim(),
    );
    const generation = NodeCrypto.randomBytes(32).toString("hex");
    const active: ActiveInstall = {
      protocol: 1,
      owner: "desktop",
      generation,
      transactionId: "bootstrap",
      home,
      databasePath,
      profile: await NodeFSP.realpath(this.#options.profile),
      environmentId,
      appPath,
      executablePath,
      version: bundle.version,
      sourceSha: metadata.jonesSource.sha,
      sourceTree: metadata.jonesSource.tree,
      bundleIdentifier: bundle.bundleIdentifier,
    };
    await NodeFSP.mkdir(NodePath.dirname(this.manifestPath), { recursive: true, mode: 0o700 });
    if (previous !== undefined) return this.#reconcileRunning(active, previous);
    try {
      await writeJonesNativeFile(this.manifestPath, JSON.stringify(active) + "\n", 0o600);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
    }
    return decodeActiveInstall(JSON.parse(await NodeFSP.readFile(this.manifestPath, "utf8")));
  }

  async #reconcileRunning(observed: ActiveInstall, expected = observed): Promise<ActiveInstall> {
    const raw = await NodeFSP.readFile(this.manifestPath, "utf8");
    if (JSON.stringify(decodeActiveInstall(JSON.parse(raw))) !== JSON.stringify(expected))
      throw new Error("The app binding changed during recovery. Restart Jones Code to retry.");
    const request =
      JSON.stringify({
        manifestSha256: NodeCrypto.createHash("sha256").update(raw).digest("hex"),
        observed,
      }) + "\n";
    const digest = NodeCrypto.createHash("sha256").update(request).digest("hex");
    await NodeFSP.mkdir(this.updaterRoot, { recursive: true, mode: 0o700 });
    const requestPath = NodePath.join(this.updaterRoot, `running-${digest}.json`);
    try {
      await writeJonesNativeFile(requestPath, request, 0o600);
    } catch (cause) {
      if (
        (cause as NodeJS.ErrnoException).code !== "EEXIST" ||
        (await NodeFSP.readFile(requestPath, "utf8")) !== request
      )
        throw cause;
    }
    const result = compiledDecodeUnknownSync2(
      JSON.parse(
        await this.#runHelper([
          await this.#helperPath(),
          "--manifest",
          this.manifestPath,
          "--reconcile-running",
          requestPath,
          "--plan-sha256",
          digest,
        ]),
      ),
    );
    if (result.status !== "reconciled" || result.active === undefined) {
      const message =
        result.reason === "busy"
          ? "An update helper is still running. Let it finish, then restart Jones Code to retry."
          : result.reason === "restore-incomplete"
            ? "A state restore is incomplete. Finish the retained update recovery before retrying Install."
            : result.reason === "preparation-incomplete"
              ? "Update preparation is incomplete. Restart Jones Code to finish preparation before retrying Install."
              : result.reason === "activation-incomplete"
                ? "The interrupted update did not finish committing. Complete its retained recovery before retrying Install."
                : "The running app could not resolve the retained update. Reinstall the current Jones Code app, then restart to retry.";
      throw new Error(message);
    }
    const active = decodeActiveInstall(
      JSON.parse(await NodeFSP.readFile(this.manifestPath, "utf8")),
    );
    if (JSON.stringify(active) !== JSON.stringify(result.active))
      throw new Error("The app binding changed during recovery. Restart Jones Code to retry.");
    return active;
  }

  async configure(): Promise<void> {
    const { activeGeneration, trialDescriptorPath } = this.#options;
    if (trialDescriptorPath !== undefined) {
      this.#nativeActivationBlocked = true;
      if (
        activeGeneration !== undefined &&
        /^[a-f0-9]{64}$/.test(activeGeneration) &&
        trialDescriptorPath ===
          NodePath.join(this.updaterRoot, "transactions", activeGeneration, "trial-descriptor.json")
      ) {
        this.#pendingTrialGeneration = activeGeneration;
        await this.refreshTrialActivation();
        if (this.#pendingTrialGeneration === undefined) return;
      }
      await this.#publish(
        "blocked",
        "error",
        "Waiting for the native installer to confirm the running Jones Code build.",
      );
      return;
    }
    await this.#configureActiveInstall();
  }

  refreshTrialActivation(): Promise<void> {
    if (this.#trialRefresh !== undefined) return this.#trialRefresh;
    const generation = this.#pendingTrialGeneration;
    if (generation === undefined) return Promise.resolve();
    this.#trialRefresh = this.#finishTrialActivation(generation).finally(() => {
      this.#trialRefresh = undefined;
    });
    return this.#trialRefresh;
  }

  async #finishTrialActivation(generation: string): Promise<void> {
    try {
      const journal = decodeActivationJournal(
        JSON.parse(
          await NodeFSP.readFile(
            NodePath.join(this.updaterRoot, "transactions", generation, "journal.json"),
            "utf8",
          ),
        ),
      );
      if (journal.phase !== "resumed" || journal.intent.transactionId !== generation) return;
      const active = decodeActiveInstall(
        JSON.parse(await NodeFSP.readFile(this.manifestPath, "utf8")),
      );
      if (active.generation !== generation || active.transactionId !== generation) return;
    } catch {
      return;
    }
    // The trial starts before its backend can receive the commit grant. Only the
    // resumed journal and matching active manifest allow normal startup checks.
    this.#pendingTrialGeneration = undefined;
    await this.#configureActiveInstall();
  }

  async #configureActiveInstall(): Promise<void> {
    this.#recoveryInspectorReady = false;
    this.#startupInspection = undefined;
    this.#selectedAttempt = undefined;
    this.#exitedActivation = undefined;
    const metadata = decodeBuildMetadata(
      JSON.parse(
        await NodeFSP.readFile(NodePath.join(this.#options.appRoot, "package.json"), "utf8"),
      ),
    );
    this.#source = metadata.jonesSource?.sha;
    this.#currentBuildStartedAt =
      metadata.version === this.#state.currentVersion
        ? readJonesBuildStartedAt(metadata)
        : undefined;
    this.#installedSource = undefined;
    this.#terminalPhase = undefined;
    this.#activationMessage = undefined;
    this.#lastJournal = undefined;
    this.#activeCommittedTransaction = undefined;
    let boundManifest = false;
    let helper: string | undefined;
    try {
      dropScratchName(this.manifestPath);
      let active: ActiveInstall;
      try {
        active = decodeActiveInstall(JSON.parse(await NodeFSP.readFile(this.manifestPath, "utf8")));
      } catch (cause) {
        if (
          (cause as NodeJS.ErrnoException).code !== "ENOENT" ||
          this.#options.trialDescriptorPath !== undefined
        ) {
          this.#nativeActivationBlocked = true;
          throw cause;
        }
        active = await this.#adopt(metadata);
      }
      boundManifest = true;
      const appPath = await requireStableMacAppPath(this.#options.appPath);
      let matches = true;
      if (active.bundleIdentifier !== undefined) {
        const bundle = await readMacBundleIdentity(appPath);
        if (
          bundle.bundleIdentifier !== active.bundleIdentifier ||
          bundle.version !== active.version ||
          bundle.executablePath !== active.executablePath
        )
          matches = false;
      }
      if (
        active.home !== (await NodeFSP.realpath(this.#options.home)) ||
        active.appPath !== (await NodeFSP.realpath(this.#options.appPath)) ||
        active.executablePath !== (await NodeFSP.realpath(this.#options.executablePath)) ||
        this.#options.profile === undefined ||
        active.profile !== (await NodeFSP.realpath(this.#options.profile)) ||
        (this.#options.activeGeneration !== undefined &&
          this.#options.activeGeneration !== active.generation) ||
        active.version !== this.#state.currentVersion ||
        (metadata.jonesSource?.sha ?? metadata.t3codeCommitHash) !== active.sourceSha ||
        (metadata.jonesSource !== undefined && metadata.jonesSource.tree !== active.sourceTree)
      )
        matches = false;
      if (!matches) {
        if (this.#options.trialDescriptorPath !== undefined)
          throw new Error("The running trial app does not match its committed native manifest.");
        active = await this.#adopt(metadata, active);
      }
      this.#bootstrap = active;
      this.#source = active.sourceSha;
      await NodeFSP.mkdir(this.updaterRoot, { recursive: true, mode: 0o700 });
      helper = await this.#helperPath();
      this.#recoveryInspectorReady = true;
      if (
        metadata.jonesSource !== undefined &&
        /^[a-f0-9]{40}$/.test(active.sourceSha) &&
        /^[a-f0-9]{40}$/.test(active.sourceTree)
      )
        this.#installedSource = {
          repository: "Jones-Systems/Jones-Code",
          sha: active.sourceSha,
          tree: active.sourceTree,
        };
      this.#nativeActivationBlocked = false;
      const transactions = NodePath.join(this.updaterRoot, "transactions");
      const entries = await NodeFSP.readdir(transactions).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return [];
        throw cause;
      });
      // Withdraw protocol-3 preparations under the activation lock before retirement.
      // Older claims still require the helper's original no-dispatch proof.
      const preparationHolds = new Map<string, string>();
      const released = new Set<string>();
      for (const entry of entries) {
        if (!/^[a-f0-9]{64}$/.test(entry)) continue;
        const names = await NodeFSP.readdir(NodePath.join(transactions, entry)).catch(
          (): string[] => [],
        );
        if (
          !names.includes("prepare-intent.json") ||
          names.includes("intent.json") ||
          names.includes("journal.json")
        )
          continue;
        const recovery = await this.#retirePreparation(entry);
        if (recovery.retired) released.add(entry);
        else preparationHolds.set(entry, recovery.reason);
      }
      const retained = entries.filter((entry) => !released.has(entry));
      for (const entry of retained) {
        const directory = NodePath.join(transactions, entry);
        let phase: unknown;
        try {
          const journal = decodeActivationJournal(
            JSON.parse(await NodeFSP.readFile(NodePath.join(directory, "journal.json"), "utf8")),
          );
          phase = journal.phase;
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
          try {
            requireWarmJonesInstallIntent(
              JSON.parse(await NodeFSP.readFile(NodePath.join(directory, "intent.json"), "utf8")),
            );
          } catch (intentError) {
            if ((intentError as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw intentError;
          }
        }
        if (phase !== "resumed" && phase !== "rolled-back") {
          active = await this.#reconcileRunning(active);
          this.#bootstrap = active;
          break;
        }
      }
      let latestOutcomeTime = -Infinity;
      for (const entry of retained) {
        if (!/^[a-f0-9]{64}$/.test(entry))
          throw new Error("Unknown native transaction requires reconciliation.");
        const directory = NodePath.join(transactions, entry);
        let journal: typeof ActivationJournal.Type;
        try {
          journal = decodeActivationJournal(
            JSON.parse(await NodeFSP.readFile(NodePath.join(directory, "journal.json"), "utf8")),
          );
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
            try {
              await NodeFSP.lstat(NodePath.join(directory, "intent.json"));
              this.#nativeActivationBlocked = true;
              throw new Error("Native activation has unknown effects.", { cause });
            } catch (intentError) {
              if ((intentError as NodeJS.ErrnoException).code !== "ENOENT") throw intentError;
            }
            try {
              await NodeFSP.lstat(NodePath.join(directory, "prepare-intent.json"));
              this.#nativeActivationBlocked = true;
              const failure = await this.#preparationFailure(directory);
              throw new Error(
                `Update preparation ${entry} was not activated${failure === undefined ? "" : ` (${failure})`} and could not be proved safe to retry (${preparationHolds.get(entry) ?? "unknown-state"}). Quit Jones Code, then run the native helper's --retire-preparation recovery.`,
                { cause },
              );
            } catch (preparationError) {
              if ((preparationError as NodeJS.ErrnoException).code !== "ENOENT")
                throw preparationError;
            }
            continue;
          }
          throw cause;
        }
        if (
          journal.intent.transactionId !== entry ||
          (journal.phase !== "resumed" && journal.phase !== "rolled-back")
        ) {
          this.#nativeActivationBlocked = true;
          this.#lastJournal = journal;
          throw new Error(journal.message ?? "Native activation requires reconciliation.");
        }
        const committed =
          journal.phase === "resumed" &&
          journal.intent.transactionId === active.transactionId &&
          journal.intent.staged.sourceSha === active.sourceSha &&
          journal.intent.staged.appDigest === active.appDigest &&
          journal.intent.staged.sourceTree === active.sourceTree &&
          active.generation === journal.intent.transactionId;
        const rolledBack =
          journal.phase === "rolled-back" &&
          JSON.stringify(journal.intent.expected) === JSON.stringify(active);
        if (committed) this.#activeCommittedTransaction = journal.intent.transactionId;
        if (committed || rolledBack) {
          await this.#options.plan?.recordLaptopOutcome({
            transactionId: journal.intent.transactionId,
            status: committed ? "committed" : "rolled-back",
            activeGeneration: active.generation,
            activeSource: active.sourceSha,
            activeTree: active.sourceTree,
          });
          const outcomeTime = (await NodeFSP.stat(NodePath.join(directory, "journal.json")))
            .mtimeMs;
          if (outcomeTime >= latestOutcomeTime) {
            latestOutcomeTime = outcomeTime;
            this.#lastJournal = journal;
            this.#terminalPhase = committed ? "committed" : "rolled-back";
            this.#activationMessage =
              (rolledBack && journal.preEffect !== undefined
                ? `Update did not start; nothing changed. Transaction ${entry}.`
                : journal.message) ??
              (committed
                ? `Update ${entry} committed; Jones Code ${active.version} is active.`
                : `Update ${entry} rolled back; Jones Code ${active.version} remains active.`);
          }
        }
      }
      if (this.#lastJournal !== undefined && this.#terminalPhase !== undefined) {
        await this.#options.fleet?.recordOutcome({
          transactionId: this.#lastJournal.intent.transactionId,
          status: this.#terminalPhase,
          activeGeneration: active.generation,
          activeSource: active.sourceSha,
        });
      }
      if (!(await this.#retireSuccessfulTransactions(active, retained))) {
        this.#activationMessage = [
          this.#activationMessage,
          "Older recovery data remains retained; cleanup is waiting for a safe recovery boundary.",
        ]
          .filter(Boolean)
          .join(" ");
      }
      this.#scheduleInstallCleanup();
    } catch (cause) {
      this.#activeCommittedTransaction = undefined;
      if (boundManifest) this.#nativeActivationBlocked = true;
      this.#activationMessage =
        cause instanceof Error ? cause.message : "Native app setup could not be proved.";
      this.#bootstrap = undefined;
      this.#terminalPhase = undefined;
      if (this.#lastJournal?.phase === "resumed" || this.#lastJournal?.phase === "rolled-back")
        this.#lastJournal = undefined;
    }
    try {
      const selection = await this.#hydrateStage();
      this.#stageHydrationBlocked = false;
      await this.refreshStageAvailability();
      if (
        selection !== undefined &&
        this.#unavailableStage?.stage !== selection.stage &&
        helper !== undefined &&
        this.#bootstrap !== undefined &&
        this.#installedSource !== undefined &&
        !this.#activationBlocked &&
        !this.#options.disabledByEnv
      )
        this.#startupInspection = { active: this.#bootstrap, helper, selection };
    } catch (cause) {
      this.#stageHydrationBlocked = true;
      this.#nativeActivationBlocked = true;
      await this.#publish(
        "blocked",
        "error",
        cause instanceof Error &&
          cause.cause instanceof SyntaxError &&
          cause.message.startsWith("The selected-update record is unreadable.")
          ? cause.message
          : "The retained native stage could not be qualified; its files were preserved.",
      );
      return;
    }
    await this.#publish(
      this.#source === undefined || this.#options.disabledByEnv || this.#activationBlocked
        ? "blocked"
        : (this.#terminalPhase ?? (this.#staged === undefined ? "no-new" : "staged")),
      this.#source === undefined || this.#options.disabledByEnv
        ? "disabled"
        : this.#activationBlocked
          ? "error"
          : this.#terminalPhase === undefined
            ? this.#staged === undefined
              ? "idle"
              : "downloaded"
            : "up-to-date",
      this.#source === undefined
        ? "This preview requires a source-qualified Jones launcher bootstrap."
        : this.#options.disabledByEnv
          ? "The native launcher disables updates; Jones bootstrap must enable them."
          : this.#activationBlocked
            ? (this.#activationMessage ??
              "Retained native activation or preparation requires reconciliation.")
            : this.#bootstrap === undefined
              ? (this.#activationMessage ??
                "Move Jones Code to a stable writable Applications folder to enable Restart.")
              : this.#activationMessage,
    );
  }

  async #discoveryInput(installedSource: string) {
    const installedBundle = await (
      this.#options.readInstalledBundleIdentity ?? readMacBundleIdentity
    )(this.#options.appPath);
    if (
      !installedBundle.bundleIdentifier?.trim() ||
      (this.#bootstrap?.bundleIdentifier !== undefined &&
        this.#bootstrap.bundleIdentifier !== installedBundle.bundleIdentifier) ||
      (installedBundle.bundleIdentifier === "com.jonessystems.jonescode" &&
        this.#bootstrap?.bundleIdentifier !== installedBundle.bundleIdentifier)
    ) {
      throw new Error("Installed desktop identity is not admitted; update discovery held.");
    }
    return {
      desktopBundleIdentifier: installedBundle.bundleIdentifier,
      installedSource,
      platform: "darwin" as const,
      architecture: this.#options.architecture,
    };
  }

  async listBuilds(): Promise<{
    readonly builds: readonly JonesUpdateProvenance[];
    readonly unavailable: boolean;
  }> {
    if (
      this.#source === undefined ||
      this.#options.disabledByEnv ||
      this.#client.listQualifiedBuilds === undefined
    )
      return { builds: [], unavailable: true };
    try {
      const result = await this.#client.listQualifiedBuilds(
        await this.#discoveryInput(this.#source),
      );
      return {
        unavailable: result.unavailable,
        builds: result.builds.map(({ candidate, buildStartedAt }) =>
          provenance(candidate, buildStartedAt),
        ),
      };
    } catch {
      return { builds: [], unavailable: true };
    }
  }

  async selectBuild(reviewed: JonesUpdateProvenance): Promise<boolean> {
    if (
      this.#busy !== null ||
      this.#source === undefined ||
      this.#staged !== undefined ||
      this.#heldDownload !== undefined ||
      this.#activationBlocked ||
      this.#options.disabledByEnv
    )
      return false;
    this.#busy = "check";
    try {
      const input = await this.#discoveryInput(this.#source);
      const result = await this.#client.check({ ...input, targetSource: reviewed.sourceSha });
      if (result.state !== "available") return false;
      const qualified = provenance(result.candidate, result.buildStartedAt);
      if (
        qualified.artifactId !== reviewed.artifactId ||
        qualified.artifactDigest !== reviewed.artifactDigest ||
        qualified.sourceSha !== reviewed.sourceSha ||
        qualified.sourceTree !== reviewed.sourceTree ||
        qualified.version !== reviewed.version ||
        qualified.runId !== reviewed.runId ||
        qualified.runAttempt !== reviewed.runAttempt ||
        qualified.workflow !== reviewed.workflow ||
        qualified.platform !== reviewed.platform ||
        qualified.architecture !== reviewed.architecture
      )
        return false;
      this.#candidate = result.candidate;
      this.#candidateBuildStartedAt = result.buildStartedAt;
      await this.#publish("available", "available");
      return true;
    } catch {
      return false;
    } finally {
      this.#busy = null;
    }
  }

  async check(): Promise<boolean> {
    if (this.#busy !== null || this.#source === undefined || this.#options.disabledByEnv)
      return false;
    // Reload a missing stable-path binding after an independently completed native transaction.
    // The production startup owner holds readiness until its exact commit grant.
    if (this.#bootstrap === undefined) await this.configure();
    await this.refreshStageAvailability();
    if (this.#busy !== null || this.#stageHydrationBlocked) return false;
    this.#busy = "check";
    try {
      await this.#publish(
        this.#staged === undefined ? "checking" : "staged",
        this.#staged === undefined ? "checking" : "downloaded",
      );
      const result = await this.#client.check(await this.#discoveryInput(this.#source));
      this.#checkClassification = result.classification;
      if (result.state === "available") {
        this.#latest = result.candidate;
        this.#latestBuildStartedAt = result.buildStartedAt;
        if (this.#staged === undefined) {
          this.#candidate = result.candidate;
          this.#candidateBuildStartedAt = result.buildStartedAt;
        }
        await this.#publish(
          this.#staged === undefined ? "available" : "staged",
          this.#staged === undefined ? "available" : "downloaded",
        );
      } else if (result.state === "blocked")
        await this.#publish(
          this.#staged === undefined ? "blocked" : "staged",
          this.#staged === undefined ? "error" : "downloaded",
          `Jones main check blocked: ${result.reason}.`,
        );
      else {
        if (result.state === "no-new") {
          this.#latest = undefined;
          this.#latestBuildStartedAt = undefined;
        }
        await this.#publish(
          this.#staged === undefined
            ? result.state === "no-new"
              ? (this.#terminalPhase ?? "no-new")
              : result.state
            : "staged",
          this.#staged === undefined
            ? result.state === "no-new"
              ? "up-to-date"
              : "idle"
            : "downloaded",
          result.state === "building"
            ? "The latest main build is still being qualified."
            : undefined,
        );
      }
      return true;
    } catch {
      await this.#publish(
        this.#staged === undefined ? "error" : "staged",
        this.#staged === undefined ? "error" : "downloaded",
        "Jones main check could not complete.",
      );
      return true;
    } finally {
      this.#busy = null;
    }
  }

  #serializeDownloadBinding(work: DesktopDownloadWork, change: () => Promise<void>): Promise<void> {
    const pending = work.binding.then(change);
    work.binding = pending;
    // A failed binding fences later admission too; retain the rejection without an unhandled promise.
    void pending.catch(() => undefined);
    return pending;
  }

  async download(
    selection?: JonesDesktopDownloadSelection,
    operation?: { readonly operationId: string },
  ): Promise<JonesDesktopDownloadResult> {
    const active = this.#download;
    if (
      active !== undefined &&
      selection?.sourceSha === active.source &&
      this.#candidate?.artifactId === selection.artifactId
    ) {
      if (operation !== undefined && active.operationId === undefined) {
        try {
          await this.#serializeDownloadBinding(active, async () => {
            if (active.operationId !== undefined) return;
            // Persist admission first: a crash between these writes must never leave an admitted
            // copy represented by a transfer-only worker, even when admission preceded this plan.
            if (active.admitted) {
              if (this.#options.plan?.recordLaptopAdmission === undefined)
                throw new Error("Copy admission cannot be bound to the plan.");
              await this.#options.plan.recordLaptopAdmission(
                operation.operationId,
                this.#expectedCopy(this.#candidate),
              );
            }
            if (active.worker !== undefined) {
              if (this.#options.plan?.recordLaptopWorker === undefined)
                throw new Error("The preparation worker cannot be bound to the plan.");
              await this.#options.plan.recordLaptopWorker({
                operationId: operation.operationId,
                ...active.worker,
              });
            }
            active.operationId = operation.operationId;
          });
        } catch (cause) {
          if (active.worker === undefined) throw cause;
          this.#heldDownload = active.worker;
          this.#heldCopy = active.admitted;
          return {
            accepted: true,
            completed: false,
            held: active.worker,
            heldCode: active.admitted ? "copy-unconfirmed" : "exit-unproved",
          };
        }
      }
      if (operation === undefined || active.operationId === operation.operationId)
        return active.pending ?? { accepted: false, completed: false };
    }
    if (this.#busy !== null || this.#heldDownload !== undefined)
      return { accepted: false, completed: false };
    const work: DesktopDownloadWork = {
      token: operation?.operationId ?? NodeCrypto.randomUUID(),
      source: selection?.sourceSha ?? this.#candidate?.source ?? "",
      ...(operation === undefined ? {} : { operationId: operation.operationId }),
      stopRequested: false,
      admitted: false,
      pending: undefined,
      binding: Promise.resolve(),
    };
    this.#download = work;
    work.pending = this.#performDownload(selection);
    try {
      return await work.pending;
    } finally {
      if (this.#download === work && this.#heldDownload === undefined) this.#download = undefined;
    }
  }

  #expectedCopy(
    candidate: JonesActionsCandidate | undefined,
  ): LaptopCopyRecovery["expected"] | undefined {
    return candidate === undefined || this.#bootstrap === undefined
      ? undefined
      : {
          handle: jonesCandidateHandle(candidate),
          artifactSha256: candidate.artifactDigest,
          installedGeneration: this.#bootstrap.generation,
        };
  }

  verifiedAdmittedCopy(operationId: string): boolean {
    return this.#provedCopyOperation === operationId;
  }

  /** A detached worker can publish the finished copy after the desktop loses its IPC reply. */
  async recoverAdmittedCopy(copy: LaptopCopyRecovery): Promise<boolean> {
    const active = this.#bootstrap;
    const hashApp = this.#nativeStaging.hashMacApp;
    if (
      active === undefined ||
      hashApp === undefined ||
      this.#activationBlocked ||
      this.#heldDownload !== undefined ||
      this.#options.disabledByEnv ||
      this.#busy !== null ||
      active.environmentId !== copy.environmentId ||
      active.generation !== copy.expected.installedGeneration ||
      (this.#staged !== undefined && this.#staged.handle !== copy.expected.handle)
    )
      return false;
    this.#busy = "download";
    try {
      const { handle, artifactSha256 } = copy.expected;
      const apps = NodePath.join(this.updaterRoot, "apps");
      const directory = await findJonesCompletedStage(apps, handle, "mac-app-receipt.json");
      if (
        directory === undefined ||
        !NodePath.relative(apps, directory).startsWith("attempts" + NodePath.sep)
      )
        return false;
      const completion = NodePath.join(NodePath.dirname(directory), "completion.json");
      const index = NodePath.join(apps, "completed", handle + ".json");
      const [completed, published] = await Promise.all([
        NodeFSP.lstat(completion),
        NodeFSP.lstat(index),
      ]);
      if (
        !completed.isFile() ||
        !published.isFile() ||
        completed.ino !== published.ino ||
        completed.dev !== published.dev ||
        completed.uid !== process.getuid?.() ||
        (completed.mode & 0o077) !== 0 ||
        completed.size > 4096 ||
        !NodeUtil.isDeepStrictEqual(JSON.parse(await NodeFSP.readFile(completion, "utf8")), {
          schema: 1,
          handle,
          directory,
        })
      )
        return false;
      const receiptPath = NodePath.join(directory, "mac-app-receipt.json");
      const receipt = decodeNativeStageReceipt(await readPrivateJson(receiptPath, 131072));
      const app = receipt.app;
      if (
        app.handle !== handle ||
        app.receiptPath !== receiptPath ||
        NodePath.dirname(app.appPath) !== directory ||
        app.sourceSha !== copy.target.sourceSha ||
        app.sourceTree !== copy.target.sourceTree ||
        app.version !== copy.target.version ||
        (this.#staged !== undefined && !NodeUtil.isDeepStrictEqual(this.#staged, app))
      )
        return false;
      const artifactDirectory = await findJonesCompletedStage(
        NodePath.join(this.updaterRoot, "artifacts"),
        handle,
        "jones-actions-stage.json",
      );
      if (artifactDirectory === undefined) return false;
      const artifact = await (this.#options.validateArtifact ?? validateJonesStagedArtifact)(
        artifactDirectory,
      );
      const candidate = artifact.candidate;
      if (
        artifact.stagedHandle !== handle ||
        candidate.artifactDigest !== artifactSha256 ||
        candidate.source !== copy.target.sourceSha ||
        candidate.tree !== copy.target.sourceTree ||
        candidate.version !== copy.target.version ||
        candidate.installedSource !== active.sourceSha ||
        candidate.platform !== "darwin" ||
        candidate.architecture !== this.#options.architecture ||
        (copy.target.laptopArtifactId !== undefined &&
          candidate.artifactId !== copy.target.laptopArtifactId)
      )
        return false;
      await this.#bindPreparedStage(candidate, { artifact, app });
      await preflightJonesCandidateStartupGate(app);
      if ((await hashApp(app.appPath)) !== app.appDigest) return false;
      await runNativeCommand(
        "/usr/bin/python3",
        [
          "-I",
          "-c",
          "import pathlib, plistlib, subprocess, sys\n" +
            jonesSigningSource +
            "\nverify_production_signature(pathlib.Path(sys.argv[1]))",
          app.appPath,
        ],
        370_000,
      );
      if (
        this.#bootstrap !== active ||
        this.#activationBlocked ||
        !NodeUtil.isDeepStrictEqual(
          decodeActiveInstall(await readPrivateJson(this.manifestPath, 131072)),
          active,
        )
      )
        return false;
      await this.#writeStageSelection(app, artifact);
      this.#candidate = candidate;
      this.#staged = app;
      this.#provedCopyOperation = copy.operationId;
      await this.#publish("staged", "downloaded");
      return true;
    } catch {
      return false;
    } finally {
      this.#busy = null;
    }
  }

  async #performDownload(
    selection?: JonesDesktopDownloadSelection,
  ): Promise<JonesDesktopDownloadResult> {
    if (
      selection !== undefined &&
      (this.#candidate === undefined ||
        this.#candidate.artifactId !== selection.artifactId ||
        this.#candidate.source !== selection.sourceSha)
    ) {
      return { accepted: false, completed: false, refusal: "selection-mismatch" };
    }
    if (this.#busy === null && this.#staged !== undefined && !this.#options.disabledByEnv) {
      return { accepted: true, completed: true };
    }
    const candidate = this.#candidate;
    if (
      this.#busy !== null ||
      candidate === undefined ||
      this.#options.disabledByEnv ||
      this.#staged !== undefined
    )
      return { accepted: false, completed: false };
    this.#busy = "download";
    let artifactReady = false;
    this.#selectedAttempt = undefined;
    try {
      if (await this.#options.plan?.preparationHeld?.(this.#download?.operationId))
        return { accepted: false, completed: false };
      await NodeFSP.mkdir(NodePath.join(this.updaterRoot, "apps"), {
        recursive: true,
        mode: 0o700,
      });
      await this.#publish("downloading", "downloading");
      const roots = {
        artifacts: NodePath.join(this.updaterRoot, "artifacts"),
        apps: NodePath.join(this.updaterRoot, "apps"),
      };
      const work = this.#download!;
      if (work.stopRequested) throw new JonesStagingStopped();
      const onDownloadProgress = (progress: JonesUpdateDownloadProgress | undefined) => {
        if (
          this.#download !== work ||
          work.stopRequested ||
          this.#state.jones?.phase !== "downloading"
        )
          return;
        const { downloadProgress: previous, ...jones } = this.#state.jones;
        if (progress === undefined && previous === undefined) return;
        this.#state = {
          ...this.#state,
          jones: { ...jones, ...(progress === undefined ? {} : { downloadProgress: progress }) },
          downloadPercent:
            progress?.totalBytes === undefined
              ? null
              : Math.min(100, (progress.receivedBytes / progress.totalBytes) * 100),
        };
        const publish = this.#options.onDownloadProgressState ?? this.#options.onState;
        void publish(this.#state).catch(() => undefined);
      };
      const onVerifying = async () => {
        work.admitted = true;
        await this.#serializeDownloadBinding(work, async () => {
          if (work.operationId !== undefined)
            await this.#options.plan?.recordLaptopAdmission?.(
              work.operationId,
              this.#expectedCopy(candidate),
            );
        });
        await this.#publish("verifying", "downloading");
      };
      const prepared = await (this.#options.prepareStage === undefined
        ? this.#nativeStaging.prepareJonesStage(candidate, roots, this.#options.platform, {
            actions: this.#client,
            onArtifactReady: () => {
              artifactReady = true;
            },
            stageApp: this.#options.stageApp ?? this.#nativeStaging.stageJonesMacApp,
            admit: async () => {
              if (work.stopRequested) throw new JonesStagingStopped();
              work.admitted = true;
            },
            onVerifying,
            onDownloadProgress,
          })
        : this.#options.prepareStage(candidate, roots, onVerifying, {
            token: work.token,
            onDownloadProgress,
            onStarted: async (worker) => {
              work.worker = worker;
              await this.#serializeDownloadBinding(work, async () => {
                if (work.operationId !== undefined)
                  await this.#options.plan?.recordLaptopWorker?.({
                    operationId: work.operationId,
                    ...worker,
                  });
              });
            },
          }));
      artifactReady = true;
      this.#staged = await this.#bindPreparedStage(candidate, prepared);
      const created = await this.#writeStageSelection(this.#staged, prepared.artifact);
      const createdStagedHandle =
        created && work.operationId !== undefined ? this.#staged.handle : undefined;
      await this.#publish("staged", "downloaded");
      return {
        accepted: true,
        completed: true,
        ...(createdStagedHandle === undefined ? {} : { createdStagedHandle }),
      };
    } catch (cause) {
      this.#staged = undefined;
      if (cause instanceof JonesStagingStopped) {
        await this.#publish("available", "available", "Download stopped. Nothing was installed.");
        return { accepted: true, completed: false, stopped: true };
      }
      const details = stagingFailureDetails(
        cause,
        artifactReady ||
          this.#download?.admitted === true ||
          (cause instanceof JonesStagingExitUnproved && cause.copyAdmitted),
      );
      await this.#options.onStagingFailure?.(details).catch(() => undefined);
      const message = details.artifactReady
        ? `Download finished. App preparation failed (${details.category}).`
        : `Download failed (${details.category}). Try downloading the update again.`;
      if (cause instanceof JonesStagingExitUnproved) {
        this.#heldDownload = cause.worker;
        this.#heldCopy = cause.copyAdmitted;
        const failureMessage = cause.copyAdmitted
          ? (cause.cause === undefined
              ? "Download finished. App preparation could not be confirmed."
              : message) + " Its files and any mount are held for native recovery proof."
          : "Stop not confirmed: the download process did not exit. Nothing new starts until its exit is proved.";
        await this.#publish("blocked", "available", failureMessage);
        return {
          accepted: true,
          completed: false,
          held: cause.worker,
          failureMessage,
          heldCode: cause.copyAdmitted ? "copy-unconfirmed" : "exit-unproved",
        };
      }
      await this.#publish("error", "available", message, "download");
      return { accepted: true, completed: false, failureMessage: message };
    } finally {
      if (this.#heldDownload === undefined) this.#busy = null;
    }
  }

  /** Native helper commands share one lock file, so this process runs them one at a time. */
  #runHelper(args: readonly string[], timeoutMs?: number): Promise<string> {
    const run = this.#helperTurn.then(() => runNativeCommand("/usr/bin/python3", args, timeoutMs));
    this.#helperTurn = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Startup awaits this configuration before the first window, and approving a cleanup reads every
   * old copy in full, which takes minutes. It therefore runs once the app is up.
   */
  #scheduleInstallCleanup(): void {
    NodeTimers.clearTimeout(this.#cleanupTimer);
    // oxlint-disable-next-line effecttsgo/global-timers -- A one-shot, unreferenced start delay in the native owner, which has no Effect runtime.
    this.#cleanupTimer = NodeTimers.setTimeout(
      () => void this.cleanUpInstalls(),
      INSTALL_CLEANUP_DELAY_MS,
    );
    this.#cleanupTimer.unref();
  }

  /**
   * Bounded retention retires only under the owner's Retire setting. A hold or failure is recorded
   * and never affects the app; an install waits for at most the one command already running.
   */
  cleanUpInstalls(): Promise<void> {
    this.#cleanup ??= this.#cleanUpInstalls().finally(() => {
      this.#cleanup = undefined;
    });
    return this.#cleanup;
  }

  async #cleanUpInstalls(): Promise<void> {
    try {
      // Automatic updates and manual installs each save a recovery copy; either store is enough.
      await Promise.any(
        [
          NodePath.join(NodePath.dirname(this.manifestPath), "jones-manual-installs"),
          NodePath.join(this.updaterRoot, "transactions"),
        ].map((store) => NodeFSP.lstat(store)),
      );
      const helper = await this.#helperPath();
      const report = await runBoundedInstallRetention({
        manifestPath: this.manifestPath,
        helper: (args, options) =>
          this.#runHelper([helper, "--manifest", this.manifestPath, ...args], options?.timeoutMs),
        shouldStop: () => this.#busy === "install",
      });
      await recordInstallRetentionReport(
        this.manifestPath,
        report,
        await this.#options.timestamp(),
      );
    } catch {
      // Missing or unknown recovery material grants no cleanup effect.
    }
  }

  async #helperPath(): Promise<string> {
    const helperHash = NodeCrypto.createHash("sha256")
      .update(jonesNativeHelperSource)
      .digest("hex");
    const helper = NodePath.join(this.updaterRoot, `activate-v1-${helperHash}.py`);
    try {
      await writeJonesNativeFile(helper, jonesNativeHelperSource, 0o700);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      const found = await NodeFSP.readFile(helper, "utf8");
      if (found === jonesNativeHelperSource) return helper;
      // Only an interrupted write of this exact source can have left just its beginning.
      if (!jonesNativeHelperSource.startsWith(found)) throw cause;
      await NodeFSP.unlink(helper);
      await writeJonesNativeFile(helper, jonesNativeHelperSource, 0o700);
    }
    return helper;
  }

  /** Keep current, recovery-parent and failure journals; native ownership guards decide every deletion. */
  async #retireSuccessfulTransactions(
    active: ActiveInstall,
    entries: ReadonlyArray<string>,
  ): Promise<boolean> {
    let complete = true;
    const journalPath = (transactionId: string) =>
      NodePath.join(this.updaterRoot, "transactions", transactionId, "journal.json");
    // The first window waits here, and only before the backend starts can the helper retire. It
    // always protects the updates this install came from, so do not start Python for each of them.
    const lineage = new Set([active.transactionId, active.generation]);
    for (const transactionId of lineage) {
      const journal = await NodeFSP.readFile(journalPath(transactionId), "utf8")
        .then((raw) => decodeActivationJournal(JSON.parse(raw)))
        .catch(() => undefined);
      if (journal === undefined) continue;
      lineage.add(journal.intent.expected.transactionId).add(journal.intent.expected.generation);
    }
    for (const transactionId of entries) {
      if (lineage.has(transactionId)) continue;
      const path = journalPath(transactionId);
      try {
        const info = await NodeFSP.lstat(path);
        if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) continue;
        const raw = await NodeFSP.readFile(path, "utf8");
        const journal = decodeActivationJournal(JSON.parse(raw));
        if (journal.phase !== "resumed" || journal.intent.transactionId !== transactionId) continue;
        const helper = await this.#helperPath();
        const run = async (
          operation: "inspect-retirement" | "retire-transaction",
          plan?: string,
        ) => {
          const result = decodeNativeRetirementResult(
            JSON.parse(
              await this.#runHelper([
                helper,
                "--manifest",
                this.manifestPath,
                `--${operation}`,
                transactionId,
                ...(plan === undefined ? [] : ["--plan-sha256", plan]),
              ]),
            ),
          );
          if (result.operation !== operation || result.transactionId !== transactionId)
            throw new Error("Native retirement identity changed.");
          return result;
        };
        const inspection = await run("inspect-retirement");
        if (
          inspection.status === "retired" ||
          (inspection.status === "refused" && inspection.reason === "protected-recovery-parent")
        )
          continue;
        if (
          inspection.status !== "ready" ||
          inspection.planSha256 === undefined ||
          !NodeUtil.isDeepStrictEqual(inspection.activeBinding, active) ||
          inspection.journalSha256 !== NodeCrypto.createHash("sha256").update(raw).digest("hex") ||
          inspection.targets === undefined
        ) {
          complete = false;
          continue;
        }
        if (inspection.targets.length === 0 && inspection.reconciliation !== true) continue;
        const result = await run("retire-transaction", inspection.planSha256);
        if (result.status !== "retired" || result.planSha256 !== inspection.planSha256)
          complete = false;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") complete = false;
      }
    }
    return complete;
  }

  /** Retires only a proven withdrawal or a legacy claim with no possible dispatch. */
  async #retirePreparation(transactionId: string): Promise<{ retired: boolean; reason: string }> {
    try {
      const helper = await this.#helperPath();
      const withdrawal = await this.#withdrawPreparation(transactionId, helper);
      if (withdrawal !== undefined && !withdrawal.withdrawn)
        return { retired: false, reason: withdrawal.reason };
      const run = async (
        operation: "inspect-preparation" | "retire-preparation",
        plan?: string,
      ) => {
        const result = decodeNativePreparationResult(
          JSON.parse(
            await this.#runHelper([
              helper,
              "--manifest",
              this.manifestPath,
              `--${operation}`,
              transactionId,
              ...(plan === undefined ? [] : ["--plan-sha256", plan]),
            ]),
          ),
        );
        if (result.operation !== operation || result.transactionId !== transactionId)
          throw new Error("Native preparation recovery identity changed.");
        return result;
      };
      const inspected = await run("inspect-preparation");
      if (inspected.status === "retired") return { retired: true, reason: "retired" };
      if (inspected.status !== "ready" || inspected.planSha256 === undefined)
        return { retired: false, reason: inspected.reason ?? inspected.status };
      const retired = await run("retire-preparation", inspected.planSha256);
      return { retired: retired.status === "retired", reason: retired.reason ?? retired.status };
    } catch {
      return { retired: false, reason: "helper-unavailable" };
    }
  }

  async #withdrawPreparation(
    transactionId: string,
    helper: string,
  ): Promise<{ withdrawn: boolean; reason: string } | undefined> {
    const directory = NodePath.join(this.updaterRoot, "transactions", transactionId);
    const read = async (path: string) => {
      const info = await NodeFSP.lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024)
        throw new Error("Native preparation proof is not a bounded regular file.");
      const raw = await NodeFSP.readFile(path, "utf8");
      return { raw, value: JSON.parse(raw) as Record<string, unknown> };
    };
    const claim = await read(NodePath.join(directory, "prepare-intent.json")).catch(
      () => undefined,
    );
    // A legacy or unreadable claim still goes through the native retirement guard.
    if (claim?.value?.preparationClaimProtocol !== 3) return undefined;
    const value = claim.value;
    if (
      value.transactionId !== transactionId ||
      typeof value.stagedHandle !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.stagedHandle) ||
      typeof value.selectionPath !== "string" ||
      NodePath.dirname(value.selectionPath) !== NodePath.join(this.updaterRoot, "staging") ||
      typeof value.selectionSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.selectionSha256)
    )
      return { withdrawn: false, reason: "withdrawal-binding-invalid" };
    const claimSha256 = NodeCrypto.createHash("sha256").update(claim.raw).digest("hex");
    const result = decodeNativeWithdrawalResult(
      JSON.parse(
        await this.#runHelper([
          helper,
          "--manifest",
          this.manifestPath,
          "--withdraw-preparation",
          transactionId,
          "--staged-handle",
          value.stagedHandle,
          "--selection",
          value.selectionPath,
          "--selection-sha256",
          value.selectionSha256,
          "--claim-sha256",
          claimSha256,
        ]),
      ),
    );
    if (result.transactionId !== transactionId)
      return { withdrawn: false, reason: "withdrawal-binding-invalid" };
    if (result.status !== "withdrawn")
      return { withdrawn: false, reason: result.reason ?? result.status };
    const proofPath = NodePath.join(directory, "preparation-withdrawal.json");
    if (result.claimSha256 !== claimSha256 || result.proofPath !== proofPath)
      return { withdrawn: false, reason: "withdrawal-binding-invalid" };
    const proof = await read(proofPath);
    if (
      NodeCrypto.createHash("sha256").update(proof.raw).digest("hex") !== result.proofSha256 ||
      !NodeUtil.isDeepStrictEqual(proof.value, {
        protocol: 1,
        withdrawalProtocol: 1,
        transactionId,
        claimSha256,
        claim: value,
        expected: this.#bootstrap,
        evidence: "withdrawal-protocol",
      })
    )
      return { withdrawn: false, reason: "withdrawal-proof-invalid" };
    return { withdrawn: true, reason: "withdrawn" };
  }

  async #preparationFailure(directory: string): Promise<string | undefined> {
    try {
      const raw = await NodeFSP.readFile(NodePath.join(directory, "prepare-failure.json"), "utf8");
      if (raw.length > 4096) return undefined;
      return jonesPreparationText(decodePreparationFailure(JSON.parse(raw)).reason);
    } catch {
      return undefined;
    }
  }

  async laptopStageSelectionName(handle: string): Promise<string | undefined> {
    if (
      this.#staged?.handle !== handle ||
      this.#nativeActivationBlocked ||
      this.#bootstrap === undefined ||
      this.#heldDownload !== undefined
    )
      return undefined;
    const selection = await this.#selectionFile();
    const name = NodePath.basename(selection);
    if (
      this.#unconfirmedDiscard !== undefined &&
      (this.#unconfirmedDiscard.selectionName !== name ||
        this.#unconfirmedDiscard.handle !== handle)
    )
      return undefined;
    const raw = await NodeFSP.readFile(selection, "utf8");
    return decodeStageSelection(JSON.parse(raw)).app.handle === handle ? name : undefined;
  }

  async isLaptopStageAbsent(selectionName: string, handle: string): Promise<boolean> {
    const unconfirmed = this.#unconfirmedDiscard;
    if (
      this.#busy !== null ||
      this.#nativeActivationBlocked ||
      this.#bootstrap === undefined ||
      this.#heldDownload !== undefined ||
      !/^[a-f0-9]{40}-[a-f0-9]{64}\.json$/.test(selectionName) ||
      (unconfirmed !== undefined &&
        (unconfirmed.selectionName !== selectionName || unconfirmed.handle !== handle))
    )
      return false;
    this.#busy = "discard";
    try {
      const currentName = NodePath.basename(await this.#selectionFile());
      if (
        currentName === selectionName &&
        this.#staged?.handle !== undefined &&
        this.#staged.handle !== handle
      )
        return false;
      // A restart can bind a new generation. Check the exact original pointer in the owned root.
      const root = NodePath.join(this.#bootstrap.home, "runtime", "jones-updates", "staging");
      if ((await NodeFSP.realpath(root)) !== root) return false;
      const directory = await NodeFSP.open(
        root,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
      );
      try {
        if (!(await directory.stat()).isDirectory()) return false;
        try {
          await NodeFSP.lstat(NodePath.join(root, selectionName));
          return false;
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== "ENOENT") return false;
        }
        // A preference can be unlinked even when the native helper loses its final sync reply.
        await directory.sync();
      } finally {
        await directory.close();
      }
      this.#unconfirmedDiscard = undefined;
      if (currentName === selectionName && this.#staged?.handle === handle)
        await this.#publishDiscardedStage();
      return true;
    } finally {
      this.#busy = null;
    }
  }

  async #publishDiscardedStage(): Promise<void> {
    this.#staged = undefined;
    this.#candidate = undefined;
    this.#candidateBuildStartedAt = undefined;
    this.#selectedAttempt = undefined;
    this.#candidateStartupGateUnavailable = false;
    await this.#publish(
      "no-new",
      "idle",
      "Downloaded selection discarded. Check for builds to select another update.",
    );
  }

  async discard(handle: string): Promise<{ accepted: boolean; completed: boolean }> {
    if (
      this.#busy !== null ||
      this.#staged?.handle !== handle ||
      this.#nativeActivationBlocked ||
      (this.#unconfirmedDiscard !== undefined && this.#unconfirmedDiscard.handle !== handle) ||
      this.#options.disabledByEnv ||
      this.#bootstrap === undefined
    ) {
      return { accepted: false, completed: false };
    }
    this.#busy = "discard";
    const dispatch: { dispatched: boolean; selectionName?: string } = { dispatched: false };
    try {
      if ((await this.#runNativeDiscard(handle, dispatch)) === "refused") {
        await this.#publish(
          "blocked",
          "downloaded",
          "The retained stage cannot be discarded while native work needs reconciliation.",
        );
        return { accepted: false, completed: false };
      }
      this.#unconfirmedDiscard = undefined;
      await this.#publishDiscardedStage();
      return { accepted: true, completed: true };
    } catch {
      if (dispatch.dispatched && dispatch.selectionName !== undefined)
        this.#unconfirmedDiscard = { selectionName: dispatch.selectionName, handle };
      await this.#publish(
        "blocked",
        "downloaded",
        dispatch.dispatched
          ? "The discard outcome needs reconciliation; the retained stage remains held."
          : "The downloaded selection could not be verified; its files were preserved.",
      );
      return { accepted: false, completed: false };
    } finally {
      this.#busy = null;
    }
  }

  /** The helper's validated discard. The caller owns the busy latch and what it publishes. */
  async #runNativeDiscard(
    handle: string,
    dispatch: { dispatched: boolean; selectionName?: string },
  ): Promise<"discarded" | "refused"> {
    const selection = await this.#selectionFile();
    const selectionName = NodePath.basename(selection);
    if (
      this.#unconfirmedDiscard !== undefined &&
      this.#unconfirmedDiscard.selectionName !== selectionName
    )
      return "refused";
    const raw = await NodeFSP.readFile(selection, "utf8");
    if (decodeStageSelection(JSON.parse(raw)).app.handle !== handle)
      throw new Error("Selection changed.");
    const helper = await this.#helperPath();
    dispatch.selectionName = selectionName;
    dispatch.dispatched = true;
    const result = decodeNativeSelectionResult(
      JSON.parse(
        await this.#runHelper([
          helper,
          "--manifest",
          this.manifestPath,
          "--discard-staged",
          handle,
          "--selection",
          selection,
          "--selection-sha256",
          NodeCrypto.createHash("sha256").update(raw).digest("hex"),
        ]),
      ),
    );
    if (
      result.operation !== "discard-staged" ||
      result.handle !== handle ||
      result.status === "uncertain"
    )
      throw new Error("Native discard outcome is uncertain.");
    if (result.status === "discarded") return "discarded";
    if (result.status !== "refused") throw new Error("Unexpected native discard outcome.");
    return "refused";
  }

  /**
   * Replaces an unaccepted stage with the newest checked build under one latch hold: native
   * discard, removal of the replaced payload, then download. A refused discard keeps the stage;
   * an uncertain one blocks activation exactly like a manual discard.
   */
  async supersede(
    handle: string,
    next: JonesActionsCandidate,
    reclaim?: (handle: string) => Promise<void>,
  ): Promise<JonesSupersedeResult> {
    const staged = this.#staged;
    if (
      this.#busy !== null ||
      staged?.handle !== handle ||
      next !== this.#latest ||
      next.source === staged.sourceSha ||
      this.#activationBlocked ||
      this.#options.disabledByEnv ||
      this.#bootstrap === undefined
    )
      return "refused";
    const nextBuildStartedAt = this.#latestBuildStartedAt;
    this.#busy = "discard";
    const dispatch = { dispatched: false };
    let discarded: "discarded" | "refused" | "failed";
    try {
      discarded = await this.#runNativeDiscard(handle, dispatch);
    } catch {
      discarded = "failed";
    }
    if (discarded !== "discarded") {
      const uncertain = discarded === "failed" && dispatch.dispatched;
      if (uncertain) this.#nativeActivationBlocked = true;
      this.#busy = null;
      await this.#publish(
        "blocked",
        "downloaded",
        uncertain
          ? "The discard outcome needs reconciliation; the retained stage remains held."
          : discarded === "refused"
            ? "The retained stage cannot be discarded while native work needs reconciliation."
            : "The downloaded selection could not be verified; its files were preserved.",
      );
      return uncertain ? "uncertain" : "refused";
    }
    this.#staged = undefined;
    this.#candidate = next;
    this.#candidateBuildStartedAt = nextBuildStartedAt;
    this.#selectedAttempt = undefined;
    this.#candidateStartupGateUnavailable = false;
    if (reclaim !== undefined) {
      this.#busy = "reclaim";
      await this.#publish(
        "available",
        "available",
        `Replacing ${staged.version} with ${next.version}.`,
      );
      try {
        await reclaim(handle);
      } catch {
        /* The caller keeps the replaced handle and retries its removal later. */
      }
    }
    this.#busy = null;
    return (await this.download()).completed ? "replaced" : "download-failed";
  }

  /** Runs payload removal under the busy latch, so no download can select the same handle. */
  async reclaimExclusive(reclaim: () => Promise<void>): Promise<boolean> {
    if (this.#busy !== null) return false;
    this.#busy = "reclaim";
    try {
      await reclaim();
      return true;
    } finally {
      this.#busy = null;
    }
  }

  /** Background preparation status rides along with every later publication. */
  async setPreparationStatus(status: JonesDesktopPreparationState | undefined): Promise<void> {
    if (JSON.stringify(this.#state.jonesPreparation) === JSON.stringify(status)) return;
    const { jonesPreparation: _previous, ...rest } = this.#state;
    this.#state = status === undefined ? rest : { ...rest, jonesPreparation: status };
    await this.#options.onState(this.#state);
  }

  async #writeStageSelection(app: StagedMacApp, artifact: JonesStagedArtifact): Promise<boolean> {
    const selectionFile = await this.#selectionFile();
    await NodeFSP.mkdir(NodePath.dirname(selectionFile), { recursive: true, mode: 0o700 });
    const selection = {
      ...(await this.#selectionBinding()),
      artifactDirectory: NodePath.dirname(artifact.payloadPath),
      app,
    };
    try {
      await writeJonesNativeFile(selectionFile, JSON.stringify(selection) + "\n", 0o600);
      return true;
    } catch (cause) {
      if (
        (cause as NodeJS.ErrnoException).code !== "EEXIST" ||
        JSON.stringify(
          decodeStageSelection(JSON.parse(await NodeFSP.readFile(selectionFile, "utf8"))),
        ) !== JSON.stringify(selection)
      )
        throw cause;
      return false;
    }
  }

  /**
   * Binds a prepared stage to its immutable on-disk receipts before selection, so a reply from
   * the preparation process is never trusted beyond what those receipts already prove.
   */
  async #bindPreparedStage(
    candidate: JonesActionsCandidate,
    prepared: JonesPreparedStage,
  ): Promise<StagedMacApp> {
    const app = decodeStagedApp(prepared.app);
    const { artifact } = prepared;
    if (
      JSON.stringify(artifact.candidate) !== JSON.stringify(candidate) ||
      artifact.stagedHandle !== app.handle ||
      app.sourceSha !== candidate.source ||
      app.sourceTree !== candidate.tree ||
      app.version !== candidate.version
    )
      throw new Error("The prepared stage does not bind the selected candidate.");
    await requireJonesStageDirectory(
      NodePath.join(this.updaterRoot, "artifacts"),
      app.handle,
      NodePath.dirname(artifact.payloadPath),
    );
    const appDirectory = await requireJonesStageDirectory(
      await NodeFSP.realpath(NodePath.join(this.updaterRoot, "apps")),
      app.handle,
      NodePath.dirname(app.appPath),
    );
    if (app.receiptPath !== NodePath.join(appDirectory, "mac-app-receipt.json"))
      throw new Error("The prepared app receipt is outside its stage.");
    const info = await NodeFSP.lstat(app.receiptPath);
    if (!info.isFile() || info.size > 131072) throw new Error("Unknown native app receipt.");
    const receipt = decodeNativeStageReceipt(
      JSON.parse(await NodeFSP.readFile(app.receiptPath, "utf8")),
    );
    if (
      JSON.stringify(receipt.app) !== JSON.stringify(app) ||
      !(await matchesJonesArtifactReceipt(
        receipt.artifact,
        artifact,
        NodePath.join(this.updaterRoot, "artifacts"),
      )) ||
      JSON.stringify(receipt.candidate) !== JSON.stringify(candidate)
    )
      throw new Error("The prepared app receipt does not bind this stage.");
    return app;
  }

  async #recoveryBinding(input: JonesRecoveryPreflightInput, allowClaimed = false) {
    const staged = this.#staged,
      expected = this.#bootstrap;
    if (
      staged === undefined ||
      expected === undefined ||
      this.#options.disabledByEnv ||
      (this.#activationBlocked && !(allowClaimed && this.#busy === "install")) ||
      input.environmentId !== expected.environmentId ||
      input.stagedHandle !== staged.handle ||
      input.currentVersion !== this.#state.currentVersion ||
      input.currentVersion !== expected.version ||
      input.expectedInstalledSource !== this.#source ||
      input.expectedInstalledSource !== expected.sourceSha
    )
      throw new RecoveryPreflightRefused(
        "recovery-preflight-stale",
        "The staged Laptop environment, version or installed source changed. Review again.",
      );
    const manifestRaw = await NodeFSP.readFile(this.manifestPath, "utf8");
    if (JSON.stringify(decodeActiveInstall(JSON.parse(manifestRaw))) !== JSON.stringify(expected))
      throw new RecoveryPreflightRefused(
        "recovery-preflight-stale",
        "The native generation changed. Review again.",
      );
    const selectionPath = await this.#selectionFile();
    const selectionRaw = await NodeFSP.readFile(selectionPath, "utf8");
    const selection = decodeStageSelection(JSON.parse(selectionRaw));
    if (
      JSON.stringify(selection.app) !== JSON.stringify(staged) ||
      JSON.stringify(selection.active) !== JSON.stringify(expected)
    )
      throw new RecoveryPreflightRefused(
        "recovery-preflight-stale",
        "The native stage selection changed. Review again.",
      );
    const selectionSha256 = NodeCrypto.createHash("sha256").update(selectionRaw).digest("hex");
    return {
      input,
      nativeIdentity: NodeCrypto.createHash("sha256")
        .update(JSON.stringify([manifestRaw, selectionPath, selectionRaw]))
        .digest("hex"),
      selectionPath,
      selectionSha256,
    };
  }

  async recoveryPreflight(input: JonesRecoveryPreflightInput) {
    if (this.#busy !== null || !this.#recoveryInspectorReady)
      throw new RecoveryPreflightRefused(
        "recovery-unsupported",
        "Native update work is busy. Stop; wait for it to settle before reviewing.",
      );
    const binding = await this.#recoveryBinding(input);
    // Read the already materialized immutable helper; inspection never installs helper files.
    const helperHash = NodeCrypto.createHash("sha256")
      .update(jonesNativeHelperSource)
      .digest("hex");
    const helper = NodePath.join(this.updaterRoot, `activate-v1-${helperHash}.py`);
    if ((await NodeFSP.readFile(helper, "utf8")) !== jonesNativeHelperSource)
      throw new RecoveryPreflightRefused(
        "recovery-unsupported",
        "Native recovery inspection helper is unavailable. Stop; restart after the current update work settles.",
      );
    const raw: unknown = JSON.parse(
      // This inspection takes no lock, so it never waits behind a running cleanup.
      await runNativeCommand("/usr/bin/python3", [
        helper,
        "--manifest",
        this.manifestPath,
        "--inspect-recovery",
        input.stagedHandle,
        "--selection",
        binding.selectionPath,
        "--selection-sha256",
        binding.selectionSha256,
      ]),
    );
    const fresh = await this.#recoveryBinding(input);
    if (fresh.nativeIdentity !== binding.nativeIdentity || this.#busy !== null)
      throw new RecoveryPreflightRefused(
        "recovery-preflight-stale",
        "Native update selection changed during inspection. Review again.",
      );
    return this.#recoveryPreflights.record(
      binding,
      raw,
      Date.parse(await this.#options.timestamp()),
      NodeCrypto.randomUUID(),
    );
  }

  async validateRecoveryReview(
    input: JonesRecoveryPreflightInput,
    review: RecoveryReview,
  ): Promise<void> {
    this.#recoveryPreflights.require(
      review,
      await this.#recoveryBinding(input),
      Date.parse(await this.#options.timestamp()),
    );
  }

  async install(
    handle?: string,
    campaignId?: string,
    plan?: {
      readonly operationId: string;
      readonly recovery?: RecoveryReview;
      readonly extendedMigration?: boolean;
      readonly migrationSeconds?: number;
    },
    /** A direct install with no plan that still has to prove its recovery copy. */
    unattended?: { readonly recovery: RecoveryReview },
  ): Promise<{
    accepted: boolean;
    completed: boolean;
    failed: boolean;
    refusal?:
      | "startup-gate-unavailable"
      | "recovery-preflight-stale"
      | "recovery-unsupported"
      | "recovery-capacity";
  }> {
    const staged = this.#staged;
    const recovery = plan?.recovery ?? unattended?.recovery;
    const expected = this.#bootstrap;
    if (
      this.#busy !== null ||
      staged === undefined ||
      handle !== staged.handle ||
      expected === undefined ||
      (plan?.migrationSeconds !== undefined &&
        (!isMigrationSeconds(plan.migrationSeconds) || plan.extendedMigration !== undefined)) ||
      this.#options.disabledByEnv ||
      this.#activationBlocked
    ) {
      return { accepted: false, completed: false, failed: false };
    }
    await this.refreshStageAvailability();
    // Refuse an inadmissible review before claims, preparation, or any activation effect.
    if (recovery !== undefined) {
      try {
        await this.validateRecoveryReview(
          {
            environmentId: decodeEnvironmentId(expected.environmentId),
            stagedHandle: handle,
            currentVersion: this.#state.currentVersion,
            expectedInstalledSource: expected.sourceSha,
          },
          recovery,
        );
      } catch (cause) {
        if (cause instanceof RecoveryPreflightRefused)
          return { accepted: false, completed: false, failed: false, refusal: cause.code };
        throw cause;
      }
    }
    // Review awaited filesystem I/O; another native action may have won admission.
    if (
      this.#busy !== null ||
      this.#staged !== staged ||
      this.#bootstrap !== expected ||
      this.#unavailableStage?.stage === staged ||
      this.#activationBlocked
    )
      return { accepted: false, completed: false, failed: false };
    this.#busy = "install";
    this.#selectedAttempt = undefined;
    this.#exitedActivation = undefined;
    try {
      if (await this.#options.plan?.preparationHeld?.(plan?.operationId))
        throw new Error("A retained plan preparation still requires native recovery proof.");
      // The helper checks the fixed candidate digest before stopping writers; preparation binds this active manifest.
      const manifestRaw = await NodeFSP.readFile(this.manifestPath, "utf8");
      const current = decodeActiveInstall(JSON.parse(manifestRaw));
      if (JSON.stringify(current) !== JSON.stringify(expected))
        throw new Error("Active install changed.");
      decodeStagedApp(staged);
      await preflightJonesCandidateStartupGate(staged);
      const helper = await this.#helperPath();
      const selectionPath = await this.#selectionFile();
      const selectionRaw = await NodeFSP.readFile(selectionPath, "utf8");
      if (decodeStageSelection(JSON.parse(selectionRaw)).app.handle !== handle)
        throw new Error("The selected native stage changed.");
      await runNativeCommand("/usr/bin/python3", ["--version"]);
      const selectionSha256 = NodeCrypto.createHash("sha256").update(selectionRaw).digest("hex");
      const transactionId = await this.#selectAttempt(
        handle,
        selectionPath,
        selectionSha256,
        expected,
      );
      const attempt = { stagedHandle: handle, transactionId };
      this.#selectedAttempt = attempt;
      const tx = NodePath.dirname(jonesContinuationReceiptPath(this.#options.home, transactionId));
      await NodeFSP.mkdir(tx, { recursive: true, mode: 0o700 });
      const intentPath = NodePath.join(tx, "intent.json");
      try {
        await NodeFSP.lstat(intentPath);
        throw new Error("An occupied activation intent requires reconciliation.");
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      }
      const migrationSeconds =
        plan === undefined
          ? await this.#options.plan?.takeDirectMigrationLimit?.(handle, expected.generation)
          : plan.migrationSeconds;
      if (plan !== undefined) {
        if (this.#options.plan === undefined)
          throw new Error("Native plan persistence is unavailable.");
        await this.#options.plan.bindLaptopInstall({
          operationId: plan.operationId,
          stagedHandle: handle,
          targetSource: staged.sourceSha,
          targetTree: staged.sourceTree,
          transactionId,
          fromGeneration: expected.generation,
        });
      }
      // Every process that can carry this claim's one backend request, captured before the claim.
      const captured = await captureJonesNativeProcesses(
        helper,
        await this.#options.processProofs(),
      );
      const requesters = captured.proofs;
      await this.#publish("preparing", "downloaded");
      // Claim preparation under the same native lock as discard before the backend can create effects.
      this.#nativeActivationBlocked = true;
      const preparation = decodeNativeSelectionResult(
        JSON.parse(
          await this.#runHelper([
            helper,
            "--manifest",
            this.manifestPath,
            "--claim-preparation",
            handle,
            "--transaction",
            transactionId,
            "--selection",
            selectionPath,
            "--selection-sha256",
            NodeCrypto.createHash("sha256").update(selectionRaw).digest("hex"),
            "--withdrawable",
          ]),
        ),
      );
      if (
        preparation.operation !== "claim-preparation" ||
        preparation.handle !== handle ||
        preparation.transactionId !== transactionId
      )
        throw new Error("Native preparation claim identity changed.");
      if (preparation.status === "refused" && preparation.reason === "selection-mismatch") {
        this.#nativeActivationBlocked = false;
        this.#selectedAttempt = undefined;
      }
      if (preparation.status !== "preparation-claimed")
        throw new Error("Native preparation claim was not confirmed.");
      // A missing preparation receipt is a real capability blocker; never manufacture it.
      const continuationReceipt = jonesContinuationReceiptPath(this.#options.home, transactionId);
      let continuation: Record<string, unknown>;
      try {
        const claimRaw = await NodeFSP.readFile(NodePath.join(tx, "prepare-intent.json"));
        await writeJonesNativeFile(
          NodePath.join(tx, "prepare-request.json"),
          JSON.stringify({
            protocol: 1,
            transactionId,
            stagedHandle: handle,
            claimSha256: NodeCrypto.createHash("sha256").update(claimRaw).digest("hex"),
            processes: requesters,
          }) + "\n",
          0o600,
        );
        const response = await this.#options.prepareNative?.(handle, transactionId, expected);
        try {
          continuation = JSON.parse(await NodeFSP.readFile(continuationReceipt, "utf8")) as Record<
            string,
            unknown
          >;
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
          throw new Error(
            response?.phase === "blocked" && response.message !== undefined
              ? response.message
              : "The backend did not record native preparation",
            { cause },
          );
        }
      } catch (cause) {
        return await this.#preparationFailed(transactionId, tx, cause);
      }
      if (
        continuation.prepared !== true ||
        continuation.preparationClaimProtocol !== 3 ||
        continuation.transactionId !== transactionId ||
        continuation.stagedHandle !== handle
      )
        return await this.#preparationFailed(
          transactionId,
          tx,
          new Error("Native continuation preparation is required."),
        );
      if (recovery !== undefined) {
        try {
          this.#recoveryPreflights.require(
            recovery,
            await this.#recoveryBinding(
              {
                environmentId: decodeEnvironmentId(expected.environmentId),
                stagedHandle: handle,
                currentVersion: this.#state.currentVersion,
                expectedInstalledSource: expected.sourceSha,
              },
              true,
            ),
            Date.parse(await this.#options.timestamp()),
          );
        } catch (cause) {
          return await this.#preparationFailed(transactionId, tx, cause);
        }
      }
      const intent = {
        protocol: 1,
        transactionId,
        staged,
        expected,
        continuationReceipt,
        ...(recovery?.policy === "clone-required"
          ? { stateRecovery: "clone-required" as const }
          : {}),
        processes: captured.processes,
        listener: await this.#options.listener(),
      };
      const requestPath = NodePath.join(tx, "activation-request.json");
      const requestBytes = JSON.stringify(intent) + "\n";
      try {
        await writeJonesNativeFile(requestPath, requestBytes, 0o600);
      } catch (cause) {
        if (
          (cause as NodeJS.ErrnoException).code !== "EEXIST" ||
          (await NodeFSP.readFile(requestPath, "utf8")) !== requestBytes
        )
          throw cause;
      }
      if (campaignId !== undefined) {
        if (this.#options.fleet === undefined) throw new Error("Fleet persistence is unavailable.");
        await this.#options.fleet.bindInstall({
          campaignId,
          stagedHandle: handle,
          targetSource: staged.sourceSha,
          transactionId,
          fromGeneration: expected.generation,
        });
      }
      this.#nativeActivationBlocked = true;
      const claim = decodeNativeSelectionResult(
        JSON.parse(
          await this.#runHelper([
            helper,
            "--manifest",
            this.manifestPath,
            "--claim-activation",
            requestPath,
            "--staged-handle",
            handle,
            "--selection",
            selectionPath,
            "--selection-sha256",
            NodeCrypto.createHash("sha256").update(selectionRaw).digest("hex"),
          ]),
        ),
      );
      if (
        claim.operation !== "claim-activation" ||
        claim.handle !== handle ||
        claim.transactionId !== transactionId ||
        claim.status !== "claimed" ||
        claim.intentPath !== intentPath
      )
        throw new Error("Native activation claim was not confirmed.");
      // This child is detached and owns its lock/journal; it outlives this Electron process.
      await new Promise<void>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          "/usr/bin/python3",
          [
            helper,
            "--manifest",
            this.manifestPath,
            "--activate",
            intentPath,
            ...(migrationSeconds !== undefined
              ? ["--migration-seconds", String(migrationSeconds)]
              : plan?.extendedMigration === true
                ? ["--extended-migration"]
                : []),
          ],
          { detached: true, stdio: "ignore" },
        );
        child.once("error", () => reject(new Error("Native activation helper could not start.")));
        child.once("exit", (code, signal) => {
          if (this.#busy !== "install" || this.#selectedAttempt !== attempt) return;
          this.#busy = null;
          this.#nativeActivationBlocked = true;
          if (code === 0 && signal === null)
            this.#exitedActivation = { attempt, active: expected, manifestRaw, intent };
          void this.#publish(
            "blocked",
            "downloaded",
            "The native helper exited; retained transaction state requires reconciliation.",
          );
        });
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
      if (this.#busy === "install" && this.#selectedAttempt === attempt)
        await this.#publish(
          "installing",
          "downloaded",
          `Installing update ${transactionId}; Jones Code is restarting. The outcome appears after restart.`,
        );
      return { accepted: true, completed: false, failed: false };
    } catch (cause) {
      this.#busy = null;
      if (cause instanceof JonesCandidateStartupGateUnavailableError) {
        this.#candidateStartupGateUnavailable = true;
        await this.#publish(
          "blocked",
          "downloaded",
          "The staged candidate lacks qualified startupGateProtocol:1; its fixed selection was retained.",
        );
        return {
          accepted: false,
          completed: false,
          failed: false,
          refusal: "startup-gate-unavailable",
        };
      }
      await this.#publish(
        "blocked",
        "downloaded",
        this.#activationBlocked
          ? `Native installation needs reconciliation (${nativeFailureReason(cause)}); the retained transaction will not be retried automatically.`
          : `Native install could not prove its preparation and launcher binding (${nativeFailureReason(cause)}); the current app remains active.`,
      );
      return { accepted: false, completed: false, failed: true };
    }
  }

  /** Keeps the original cause visible and releases only a proven, inactive claim. */
  async #preparationFailed(
    transactionId: string,
    tx: string,
    cause: unknown,
  ): Promise<{ accepted: boolean; completed: boolean; failed: boolean }> {
    const reason = nativeFailureReason(cause);
    try {
      await writeJonesNativeFile(
        NodePath.join(tx, "prepare-failure.json"),
        JSON.stringify({ protocol: 1, reason }) + "\n",
        0o600,
      );
    } catch {
      /* The response below still reports the cause; an occupied record is preserved. */
    }
    const recovery = await this.#retirePreparation(transactionId);
    this.#busy = null;
    if (recovery.retired) {
      this.#nativeActivationBlocked = false;
      this.#selectedAttempt = undefined;
      await this.#publish(
        "staged",
        "downloaded",
        `Update preparation stopped safely: ${reason}. Install can be retried.`,
      );
    } else {
      await this.#publish(
        "blocked",
        "downloaded",
        `Update preparation stopped: ${reason}. Its retained attempt still requires native recovery proof (${recovery.reason}). Quit Jones Code, then run the native helper's --retire-preparation recovery before another install.`,
      );
    }
    return { accepted: false, completed: false, failed: true };
  }
}
