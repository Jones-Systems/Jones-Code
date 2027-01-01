// oxlint-disable effecttsgo/node-builtin-import -- Read-only target observations; all effects flow through the common executor.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as EffectPath from "effect/Path";
import * as ProcessRunner from "../../processRunner.ts";
import * as Provenance from "../workspaceLifecycle/Provenance.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as DateTime from "effect/DateTime";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WorkspaceRetirementOutcome } from "@t3tools/contracts/jones/workspaceRetirement";
import { ProjectTrackedFolders } from "@t3tools/contracts/project";
import type { WorktreeCleanupRules } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Config from "../../config.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as Registry from "../workspaceLifecycle/RegistryCli.ts";
import { Configuration } from "../workspaceLifecycle/Configuration.ts";
import * as Schema from "effect/Schema";
import { canonical, exists, git, inside, readBounded } from "./Filesystem.ts";
import { binding } from "./OutputAttestation.ts";
import { outputObligations, resolveProductions } from "./ProducerFinalizer.ts";
import {
  checkExactDuties,
  Receipts,
  layer,
  RetirementError,
  type RetirementReceipt,
} from "./Receipts.ts";
import { coveredClasses } from "./IgnoredClassifier.ts";
import { qualify, type QualificationInput } from "./Qualification.ts";
import type { Probe } from "./ConsumerProbe.ts";
import { NativeObservations } from "./NativeObservations.ts";
import * as GitDriver from "../../vcs/GitVcsDriver.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  finalCheckpointSettled,
  legacySettlementAdmission,
  settlementAdmission,
} from "./SettlementAdmission.ts";
import { nativeWorktreeRemoval, retire } from "./RetirementExecutor.ts";
import { interruptedRetirement } from "./InterruptedRetirement.ts";
import { forgetWorktreeOutputs } from "./OutputFinalization.ts";
import { preserveRemote } from "./PreserveBranch.ts";
import { confirmedPaths, preserveOutcome, recoverabilityOutcome } from "./PreserveOutcome.ts";

const decodeTrackedFolders = Schema.decodeEffect(Schema.fromJsonString(ProjectTrackedFolders));

const unavailable = (limit: string): Probe => ({
  observedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
  status: "unavailable",
  paths: [],
  limits: [limit],
});
const observed = (paths: readonly string[]): Probe => ({
  observedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
  status: "complete",
  paths,
  limits: [],
});
const io = <A>(target: string, action: () => Promise<A>) =>
  Effect.tryPromise({
    try: action,
    catch: (cause) => new RetirementError({ target, reason: "observation_failed", cause }),
  });
export interface RuntimeRequest {
  /** A live thread may resume on a different branch or a detached commit. */
  resumeBranch?: string | null;
  worktree: string;
  projectRoot: string;
  threadId: string | null;
  rules: WorktreeCleanupRules;
  cause: RetirementReceipt["cause"];
  execute: boolean;
  ownerCoverage?: { fingerprint: string; paths: readonly string[] };
  exact?: {
    readonly receiptId: string;
    readonly branch: string;
    readonly approvalCurrent: Effect.Effect<boolean>;
  };
  admit: Effect.Effect<void, RetirementError>;
  revalidate: Effect.Effect<void, RetirementError>;
}
const compiledMain3acaCodec16 = Schema.is(RetirementError);

const compiledMain3acaCodec15 = Schema.decodeEffect(Configuration);

export const evaluate = Effect.fn("WorkspaceRetirement.evaluate")(function* (
  request: RuntimeRequest,
) {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* Receipts.pipe(Effect.provide(layer));
  const projections = yield* Projections.ProjectionStoreV2;
  const config = yield* Config.ServerConfig;
  const nativeObservations = yield* NativeObservations;
  const gitDriver = yield* Effect.serviceOption(GitDriver.GitVcsDriver);
  const selected =
    config.workspaceLifecycle === undefined
      ? null
      : yield* compiledMain3acaCodec15(config.workspaceLifecycle).pipe(
          Effect.mapError(
            (cause) =>
              new RetirementError({
                target: request.worktree,
                reason: "configuration_unavailable",
                cause,
              }),
          ),
        );
  const runner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const effectPath = yield* Effect.serviceOption(EffectPath.Path);
  const suppliedRegistry = yield* Effect.serviceOption(Registry.LifecycleRegistry);
  const registry = Option.isSome(suppliedRegistry)
    ? suppliedRegistry.value
    : selected === null || Option.isNone(runner) || Option.isNone(effectPath)
      ? null
      : yield* Registry.LifecycleRegistry.pipe(
          Effect.provide(Registry.layer(selected.registry, selected.outputs)),
          Effect.provideService(ProcessRunner.ProcessRunner, runner.value),
          Effect.provideService(EffectPath.Path, effectPath.value),
        );
  // A checkout removed before a restart cannot be bound; only its own interrupted receipt is settled.
  if (request.exact) {
    if (Option.isNone(gitDriver))
      return yield* new RetirementError({
        target: request.worktree,
        reason: "native_removal_unavailable",
      });
    yield* store.writable(request.worktree);
    yield* request.revalidate;
  } else {
    const interrupted = yield* interruptedRetirement(request, store, registry, projections);
    if (interrupted) return interrupted;
  }
  const bound = yield* io(request.worktree, () => binding(request.worktree));
  const projectCommon = yield* io(request.worktree, async () =>
    NodeFSP.realpath(
      (await git(request.projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
        .toString()
        .trim(),
    ),
  );
  if (projectCommon !== bound.git_common_dir)
    return yield* new RetirementError({
      target: request.worktree,
      reason: "repository_identity_changed",
    });
  let firstGeneration: string | null | undefined;
  let outputs: readonly Registry.OutputRecord[] = [];
  const nativeOutputs = yield* Effect.tryPromise({
    try: async () => {
      if (!request.exact) await resolveProductions(request.worktree);
      const records = await outputObligations(request.worktree);
      if (records.some((record) => canonical(record.binding) !== canonical(bound)))
        throw new Error("identity_mismatch");
      return records;
    },
    catch: (cause) =>
      new RetirementError({
        target: request.worktree,
        reason: "native_output_observation_unavailable",
        cause,
      }),
  }).pipe(Effect.result);
  const mapError = Effect.mapError((cause: unknown) =>
    compiledMain3acaCodec16(cause)
      ? cause
      : new RetirementError({ target: request.worktree, reason: "observation_failed", cause }),
  );
  // The checkout lookups parse every thread, so they stay off the writer until `begin`. The recheck
  // after it runs on the writer, which cannot answer from a snapshot older than the reservation.
  let began = false;
  const lookup = <A, E, R>(read: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => (began ? read : NodeSqliteClient.readOnly(read)));
  const scriptGate = Effect.gen(function* () {
    const pending = yield* sql<{
      script_state: string;
      script_started_at: string | null;
      settled_at: string;
    }>`
      SELECT script_state,script_started_at,settled_at FROM jones_workspace_retirement_intents
      WHERE rowid IN (
        SELECT MAX(rowid) FROM jones_workspace_retirement_intents
        WHERE worktree IN (${request.worktree},${bound.path}) GROUP BY thread_id
      ) AND script_state!='completed'`;
    if (pending.length) {
      const timedOut = pending.some(
        (i) =>
          settlementAdmission({
            script: i.script_state as "pending" | "running" | "failed" | "cancelled",
            startedAt: Date.parse(i.script_started_at ?? i.settled_at),
            now: DateTime.toEpochMillis(DateTime.nowUnsafe()),
            checkpoint: "pending",
            enabled: true,
          }).reason === "settle_script_unfinished",
      );
      return yield* new RetirementError({
        target: request.worktree,
        reason: timedOut ? "settle_script_unfinished" : "settle_script_pending",
      });
    }
    const threads = yield* sql<{
      thread_id: string;
      worktree_path: string;
    }>`
      SELECT thread_id,json_extract(payload_json,'$.worktreePath') AS worktree_path
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json,'$.worktreePath') IN (${request.worktree},${bound.path})
      LIMIT 201`.pipe(lookup);
    if (threads.length > 200)
      return yield* new RetirementError({
        target: request.worktree,
        reason: "consumer_bound_exceeded",
      });
    for (const row of threads) {
      const thread = yield* projections.getThread(ThreadId.make(row.thread_id));
      if (thread.worktreePath !== row.worktree_path)
        return yield* new RetirementError({ target: request.worktree, reason: "binding_changed" });
      const checkpoints = yield* projections.getCheckpointContext(thread.id);
      const runs = [...checkpoints.runs].sort((a, b) => b.ordinal - a.ordinal);
      // A queued run cancelled before its turn began changed no files and never gets a checkpoint,
      // so the run before it decides.
      const neverStarted =
        runs[0]?.status === "cancelled"
          ? yield* sql<{
              run_id: string;
            }>`SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id=${thread.id} AND status='cancelled' AND json_extract(payload_json,'$.startedAt') IS NULL`
          : [];
      const last = runs.find((run) => !neverStarted.some(({ run_id }) => run_id === run.id));
      // Only unsettled rows can hold, so one is enough; a pruned or terminal row cannot.
      const captureEffects = yield* sql<{
        status: string;
      }>`SELECT status FROM orchestration_v2_effect_outbox WHERE thread_id=${thread.id} AND effect_type='checkpoint.capture' AND status NOT IN ('succeeded','failed','cancelled') LIMIT 1`;
      if (!finalCheckpointSettled(last, checkpoints.checkpoints, captureEffects))
        return yield* new RetirementError({
          target: request.worktree,
          reason: "final_checkpoint_unfinished",
        });
      if (thread.settledAt === null) continue;
      const intent = yield* store.settlement(
        row.thread_id,
        request.worktree,
        DateTime.formatIso(thread.settledAt),
        bound.path,
      );
      if (intent === null) {
        const legacy = legacySettlementAdmission({
          settledAt: DateTime.toEpochMillis(thread.settledAt),
          now: DateTime.toEpochMillis(DateTime.nowUnsafe()),
          execute: request.execute,
          ownerConfirmed: request.cause === "owner_action" && request.ownerCoverage !== undefined,
        });
        if (legacy !== null)
          return yield* new RetirementError({ target: request.worktree, reason: legacy });
        continue;
      }
      const admission = settlementAdmission({
        script: intent.script_state,
        startedAt: Date.parse(intent.script_started_at ?? intent.settled_at),
        now: DateTime.toEpochMillis(DateTime.nowUnsafe()),
        checkpoint: "ready",
        enabled: request.rules.worktreeSettledAfterDays !== null,
      });
      if (admission.decision === "hold")
        return yield* new RetirementError({ target: request.worktree, reason: admission.reason });
    }
  }).pipe(mapError);
  let ownerPaths: readonly string[] = [];
  // Duties, threads and registry outputs may record either the requested spelling or the
  // canonical binding path; both name this checkout.
  const spellings = [...new Set([request.worktree, bound.path])];
  const within = (path: string) => spellings.some((spelling) => inside(path, spelling));
  const observe = Effect.gen(function* () {
    if (request.exact) yield* checkExactDuties(sql, bound);
    const claims = [
      ...new Map(
        (yield* Effect.forEach(spellings, (spelling) => store.claims(spelling)))
          .flat()
          .map((claim) => [claim.claim_id, claim]),
      ).values(),
    ];
    const dutyDetails = claims.map((claim) => {
      let missingFact: string | null = null;
      try {
        const physical = claim.identity_json === null ? null : JSON.parse(claim.identity_json);
        const owner = claim.native_owner_json === null ? null : JSON.parse(claim.native_owner_json);
        missingFact =
          physical?.status !== "bound"
            ? (physical?.reason ?? "native_worktree_identity_unavailable")
            : owner?.type === "unresolved"
              ? owner.reason
              : owner?.type === "in-process"
                ? "native_child_or_scope_drain_not_recorded"
                : owner?.type === "native-session"
                  ? "native_session_drain_not_recorded"
                  : "native_owner_observation_unavailable";
      } catch {
        missingFact = "durable_duty_identity_unverifiable";
      }
      return {
        reason: "active_consumer",
        target: request.worktree,
        root: request.worktree,
        category: "active_use" as const,
        fact: `${claim.kind} duty ${claim.claim_id} remains owned by ${claim.owner}${missingFact ? `; ${missingFact}` : ""}.`,
        missingFact,
        lineage: [
          {
            ...(request.threadId ? { threadId: request.threadId } : {}),
            producer: claim.kind,
            claimId: claim.claim_id,
            owner: claim.owner,
            incarnation: claim.incarnation_id ?? "unbound_native_identity",
            ...(claim.kind === "turn"
              ? { runId: claim.owner }
              : claim.kind === "queued-turn"
                ? { runId: claim.claim_id.slice("queued-turn:".length) }
                : {}),
          },
        ],
        nextAction: `Observe only ${claim.owner}'s actual ${claim.kind} holder and target incarnation, or use its existing completion/drain acknowledgement; then reevaluate this checkout.`,
      };
    });
    const projects = yield* sql<{
      workspace_root: string;
      tracked_folders_json: string;
    }>`SELECT workspace_root,tracked_folders_json FROM projection_projects WHERE deleted_at IS NULL`;
    const projectRoots: string[] = [];
    for (const project of projects) {
      const tracked = yield* decodeTrackedFolders(project.tracked_folders_json);
      projectRoots.push(project.workspace_root, ...tracked.map((folder) => folder.path));
    }
    const native = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE json_extract(payload_json,'$.worktreePath') IN (${request.worktree},${bound.path}) AND deleted_at IS NULL`.pipe(
      lookup,
    );
    const active = native.some((r) => {
      const t = JSON.parse(r.payload_json);
      return (
        t.status === "running" ||
        t.status === "waiting" ||
        (t.latestRunId !== null && t.latestRunCompletedAt === null)
      );
    });
    const services = yield* io(request.worktree, () =>
      request.exact
        ? (nativeObservations.freshServices?.(request.worktree, bound.git_dir) ??
          Promise.resolve(unavailable("fresh service dependencies unavailable")))
        : nativeObservations.services(request.worktree),
    );
    const admin = request.exact ? bound.git_dir : undefined;
    const workloads = yield* nativeObservations.workloads(sql, bound.path, admin);
    const notApplicable = (limit: string): Probe => ({ ...observed([]), limits: [limit] });
    let registryProbe =
        selected === null && registry === null
          ? notApplicable("not-applicable: build-output registry is not configured")
          : unavailable("build-output registry observation is unavailable"),
      obligations =
        selected === null && registry === null
          ? notApplicable("not-applicable: lifecycle registry is not configured")
          : unavailable("lifecycle registry observation is unavailable");
    if (registry) {
      const current = yield* registry.show(request.worktree);
      if (firstGeneration === undefined) firstGeneration = current.generation;
      else if (firstGeneration !== current.generation)
        return yield* new RetirementError({
          target: request.worktree,
          reason: "lifecycle_generation_changed",
        });
      const assessment = current.assessment?.assessment;
      obligations = observed(
        assessment &&
          (assessment.remaining_work.length ||
            assessment.unresolved_obligations.length ||
            ["active", "preserve", "needs_handoff"].includes(assessment.disposition))
          ? [request.worktree]
          : [],
      );
      if (!registry.outputs && selected?.outputs === undefined)
        registryProbe = notApplicable("not-applicable: build-output registry is not configured");
      if (registry.outputs) {
        outputs = yield* registry.outputs(request.worktree);
        const own = outputs.filter(
          (r) =>
            r.worktree?.dev === bound.dev &&
            r.worktree?.ino === bound.ino &&
            r.worktree?.git_dir === bound.git_dir,
        );
        if (own.length !== outputs.length)
          return yield* new RetirementError({
            target: request.worktree,
            reason: "output_incarnation_mismatch",
          });
        registryProbe = observed(
          own
            .filter((r) => within(r.path) && (r.state !== "active" || r.class === "evidence"))
            .map((r) => r.path),
        );
      }
    }
    const untracked = (yield* io(request.worktree, () =>
      git(request.worktree, ["ls-files", "--others", "--exclude-standard", "-z"]),
    ))
      .toString()
      .split("\0")
      .filter(Boolean);
    const ignored = (yield* io(request.worktree, () =>
      git(request.worktree, [
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
      ]),
    ))
      .toString()
      .split("\0")
      .filter(Boolean);
    const exactRoots = [
      ...new Set([
        ...ownerPaths,
        ...(!request.exact &&
        request.rules.worktreeKeepWhen === "tracked-changes" &&
        untracked.length <= 10000
          ? [...untracked, ...ignored].map((p) =>
              NodePath.resolve(request.worktree, p.replace(/\/$/, "")),
            )
          : []),
      ]),
    ];
    const attestations: Record<string, string> = {};
    yield* io(request.worktree, async () => {
      const directory = NodePath.join(bound.git_dir, "workspace-outputs");
      if (!(await exists(directory))) return;
      const names = await NodeFSP.readdir(directory);
      if (names.length > 10000) throw new Error("bound_exceeded");
      for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
        const path = NodePath.join(directory, name),
          sidecar = JSON.parse((await readBounded(path, 65536)).toString());
        if (sidecar.schema === "output-attestation/v1")
          for (const root of sidecar.roots ?? [])
            if (typeof root.path === "string") attestations[root.path] ??= path;
      }
    });
    const nativeGuard = yield* sql<{
      worktree_path: string;
    }>`
      SELECT worktree_path FROM native_creation_intents
      WHERE worktree_path IN (${request.worktree},${bound.path})
      UNION SELECT worktree_path FROM jones_native_workspace_admissions
      WHERE worktree_path IN (${request.worktree},${bound.path})`;
    return {
      worktree: request.worktree,
      ...(request.exact ? { exactBranch: request.exact.branch } : {}),
      expected: bound,
      projectRoots,
      durableRepositories: [projectCommon],
      temporaryRoots: nativeObservations.temporaryRoots,
      nativeRecreation: nativeGuard.length ? "unsupported" : "supported",
      coverage: {
        keepMode: request.rules.worktreeKeepWhen,
        classes: coveredClasses(request.rules),
        exactRoots,
        sensitivePaths: ownerPaths,
      },
      attestations,
      lineage: request.threadId ? { threadId: request.threadId } : {},
      dutyDetails,
      consumers: {
        native: observed(claims.length || active ? [request.worktree] : []),
        services,
        workloads,
        registry: registryProbe,
        obligations,
        process: yield* io(request.worktree, () =>
          nativeObservations.processes(request.worktree, admin),
        ),
      },
    } satisfies QualificationInput;
  }).pipe(mapError);
  // Automatic assessment may only replace an obligation-free current-incarnation record, and always precedes acquisition.
  const assess = Effect.gen(function* () {
    if (!registry?.assess) return;
    const current = yield* registry.show(request.worktree);
    const a = current.assessment?.assessment;
    if (
      !current.binding ||
      current.binding.git_dir !== bound.git_dir ||
      current.binding.git_common_dir !== bound.git_common_dir ||
      (a &&
        (a.remaining_work.length ||
          a.unresolved_obligations.length ||
          ["preserve", "needs_handoff"].includes(a.disposition)))
    )
      return;
    const claims = yield* store.claims(request.worktree);
    if (claims.length) return;
    firstGeneration = yield* registry.assess(
      {
        schema: "workspace-assessment/v1",
        binding: current.binding,
        role: "authoring",
        disposition: "cleanup_candidate",
        remaining_work: [],
        preservation_refs: a?.preservation_refs ?? [],
        handoff_refs: a?.handoff_refs ?? [],
        artifact_destinations: a?.artifact_destinations ?? [],
        unresolved_obligations: [],
      },
      current.generation,
    );
  }).pipe(mapError);
  const result = yield* Effect.gen(function* () {
    if (Result.isFailure(nativeOutputs)) return yield* nativeOutputs.failure;
    if (!request.execute) {
      yield* scriptGate;
      const input = yield* observe;
      const qualification = yield* io(request.worktree, () => qualify(input));
      if (
        request.exact &&
        qualification.level === "branch-retained" &&
        request.rules.worktreeSettledScope === "contained"
      )
        return yield* new RetirementError({ target: request.worktree, reason: "retention_scope" });
      return {
        state: qualification.outcome === "retirable" ? ("proposed" as const) : ("held" as const),
        qualification,
        reasons: qualification.reasons,
        outputs,
      };
    }
    if (request.exact && (!request.ownerCoverage || request.ownerCoverage.paths.length))
      return yield* new RetirementError({
        target: request.worktree,
        reason: "exact_proposal_required",
      });
    if (request.ownerCoverage) {
      const baseInput = yield* observe;
      const base = yield* io(request.worktree, () => qualify(baseInput));
      if (
        base.fingerprint !== request.ownerCoverage.fingerprint ||
        (request.exact && base.outcome !== "retirable")
      )
        return yield* new RetirementError({ target: request.worktree, reason: "proposal_changed" });
      const allowed = new Set([
        ...(base.ignored ?? []).flatMap((r) => [r.path, ...(r.paths ?? [])]),
        ...(base.untrackedPaths ?? []).map((p) => NodePath.resolve(request.worktree, p)),
      ]);
      if (
        request.ownerCoverage.paths.length > 10000 ||
        request.ownerCoverage.paths.some((p) => !allowed.has(p))
      )
        return yield* new RetirementError({
          target: request.worktree,
          reason: "coverage_path_changed",
        });
      ownerPaths = request.ownerCoverage.paths;
    }
    yield* scriptGate;
    const provenance = yield* Effect.serviceOption(Provenance.Provenance);
    if (
      !request.exact &&
      Option.isSome(provenance) &&
      provenance.value.production &&
      request.threadId
    ) {
      // This explicit lifecycle boundary can link existing production facts. Ordinary work
      // keeps J1's unbounded-sink skip; this is never called while holding our reservation.
      const references = yield* io(request.worktree, async () => {
        const directory = NodePath.join(bound.git_dir, "workspace-completions");
        if (!(await exists(directory))) return [];
        const names = await NodeFSP.readdir(directory);
        if (names.length > 20) return [];
        const matching: string[] = [];
        let bytes = 65536;
        for (const name of names) {
          if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
          const reference = NodePath.join(directory, name),
            content = await readBounded(reference, bytes);
          bytes -= content.length;
          const value = JSON.parse(content.toString());
          if (
            value.schema === "workspace-output-observation/v1" &&
            value.proofStatus === "deferred" &&
            value.lineage?.threadId === request.threadId &&
            value.lineage?.gitDirectory === bound.git_dir &&
            value.lineage?.rootDevice === String(bound.dev) &&
            value.lineage?.rootInode === String(bound.ino)
          )
            matching.push(reference);
        }
        return matching;
      }).pipe(Effect.orElseSucceed(() => []));
      for (const reference of references)
        yield* provenance.value
          .production(request.threadId, reference, request.worktree)
          .pipe(
            Effect.catch(() =>
              Effect.logDebug("Optional producer fact unavailable", { threadId: request.threadId }),
            ),
          );
    }
    if (!request.exact) yield* assess;
    // Only the owner's Retire of a confirmed proposal may preserve to a branch, push and force removal.
    const preserve =
      !request.exact &&
      Option.isSome(gitDriver) &&
      request.cause === "owner_action" &&
      request.ownerCoverage
        ? { git: gitDriver.value, host: yield* HostProcess.Hostname }
        : undefined;
    return yield* retire({
      cause: request.cause,
      worktree: request.worktree,
      ...(request.exact && request.ownerCoverage
        ? {
            exact: {
              receiptId: request.exact.receiptId,
              fingerprint: request.ownerCoverage.fingerprint,
              approvalCurrent: request.exact.approvalCurrent,
            },
          }
        : {}),
      projectRoot: request.projectRoot,
      maxLevel: request.rules.worktreeSettledScope,
      admit: request.admit,
      observe,
      revalidate: scriptGate.pipe(
        Effect.andThen(request.exact ? checkExactDuties(sql, bound) : Effect.void),
        Effect.andThen(request.revalidate),
      ),
      ...(Option.isSome(gitDriver)
        ? {
            remove: nativeWorktreeRemoval(gitDriver.value, {
              projectRoot: request.projectRoot,
              worktree: request.worktree,
            }).pipe(
              (remove) =>
                request.resumeBranch === undefined
                  ? remove
                  : gitDriver.value.removeKeepingHead(
                      { path: request.worktree, branch: request.resumeBranch },
                      remove,
                    ),
              mapError,
            ),
          }
        : {}),
      ...(preserve ? { preserve } : {}),
      finalizeOutputs: (receipt, source) => {
        // Owner confirmation may have observed outputs before the interrupted receipt was found.
        if (source === "reconciliation")
          return forgetWorktreeOutputs(registry, [request.worktree], receipt);
        const internal = outputs.filter(
          (r) => within(r.path) && r.state === "active" && r.class !== "evidence",
        );
        return registry?.forgetOutputs
          ? registry.forgetOutputs(internal).pipe(mapError)
          : internal.length
            ? Effect.fail(
                new RetirementError({
                  target: receipt.binding.path,
                  reason: "output_finalization_unavailable",
                }),
              )
            : Effect.void;
      },
    }).pipe(
      Effect.provideService(Receipts, {
        ...store,
        begin: (receipt) =>
          Effect.suspend(() => {
            began = true;
            return store.begin(receipt);
          }),
      }),
    );
  }).pipe(
    mapError,
    Effect.catch((error) =>
      Effect.succeed({
        state: "held" as const,
        reasons: [error.reason],
        target: error.target,
        outputs,
      }),
    ),
  );
  const qualification = "qualification" in result ? result.qualification : null;
  const nativeDetails: WorkspaceRetirementOutcome["details"] = Result.isFailure(nativeOutputs)
    ? [
        {
          reason: "native_output_observation_unavailable",
          target: request.worktree,
          root: request.worktree,
          fact: "Current-incarnation native output obligations could not be observed.",
          missingFact: "current_incarnation_native_output_obligations",
          lineage: [],
          nextAction:
            "Read this checkout's native producer records with their owning adapter before reevaluating retirement.",
        },
      ]
    : nativeOutputs.success.flatMap((record) =>
        (record.roots.length ? record.roots : [record.binding.path]).map((root) => ({
          reason: record.roots.length ? "obligation" : "producer_outputs_unknown",
          target: record.binding.path,
          root,
          fact: `${record.producer} production ${record.id}, owned by ${record.owner}, recorded status ${record.status} and outcome ${record.outcome}; reasons: ${record.reasons.join(", ") || "none"}.${record.roots.length ? "" : " Output roots were not recorded."}`,
          missingFact: record.roots.length ? null : "declared_output_roots",
          lineage: [
            {
              productionId: record.id,
              producer: record.producer,
              owner: record.owner,
              worktree: record.binding.path,
              gitDirectory: record.binding.git_dir,
              rootDevice: String(record.binding.dev),
              rootInode: String(record.binding.ino),
              adminId: record.binding.admin_id,
              ...(record.binding.breadcrumb_id === null
                ? {}
                : { breadcrumbId: record.binding.breadcrumb_id }),
            },
          ],
          nextAction: `Have the recorded producer owner run node scripts/jones/direct-producers/resolve.ts --worktree '${record.binding.path.replaceAll("'", "'\\''")}' --json on the workspace-owning server; reobserve the reported holder or host limitation, then reevaluate this checkout.`,
        })),
      );
  // A proposal names the remote a preserve push would target; an unresolved remote stays unstated.
  const proposalRemote =
    !request.exact &&
    !request.execute &&
    qualification?.recoverability?.verdict === "retirable_after_preserve" &&
    Option.isSome(gitDriver)
      ? yield* preserveRemote(gitDriver.value, {
          cwd: request.worktree,
          branch: qualification.branch ?? null,
        }).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const recoverability = recoverabilityOutcome(qualification, proposalRemote);
  const preserved = preserveOutcome("preserve" in result ? result.preserve : undefined);
  const outcome: WorkspaceRetirementOutcome = {
    state: result.state,
    reasonCodes: [...new Set([...result.reasons, ...nativeDetails.map((detail) => detail.reason)])],
    receiptId: "id" in result ? result.id : null,
    fingerprint: qualification?.fingerprint ?? null,
    paths: qualification
      ? [
          ...new Set(
            confirmedPaths(
              recoverability?.verdict,
              (qualification.ignored ?? []).flatMap((r) => [r.path, ...(r.paths ?? [])]),
              (qualification.untrackedPaths ?? []).map((p) =>
                NodePath.resolve(request.worktree, p),
              ),
            ),
          ),
        ]
      : [],
    ...(recoverability ? { recoverability } : {}),
    ...(preserved ? { preserve: preserved } : {}),
    details: [
      ...(qualification?.details ?? []),
      ...nativeDetails,
      ...result.reasons
        .filter(
          (reason) =>
            ![...(qualification?.details ?? []), ...nativeDetails].some(
              (detail) => detail.reason === reason,
            ),
        )
        .map((reason) => ({
          reason,
          target: request.worktree,
          root: request.worktree,
          fact:
            "removalDiagnostic" in result &&
            typeof result.removalDiagnostic === "string" &&
            (reason === "git_removal_refused" || reason === "removal_interrupted")
              ? result.removalDiagnostic
              : reason === "settle_script_unfinished"
                ? "Durable settle-script completion has not been recorded."
                : reason === "final_checkpoint_unfinished"
                  ? "The latest run has no ready final checkpoint, or its checkpoint capture is still outstanding."
                  : reason === "observation_failed" && qualification?.observationFailure
                    ? `Qualification observation failed at ${qualification.observationFailure.stage} (${qualification.observationFailure.errorClass}).`
                    : reason,
          missingFact:
            reason === "observation_failed" && qualification?.observationFailure
              ? `fresh_complete_${qualification.observationFailure.stage}_observation`
              : reason,
          lineage: request.threadId ? [{ threadId: request.threadId }] : [],
          nextAction:
            reason === "settle_script_unfinished"
              ? "Resolve the settle script's actual holder and record its completion before reevaluating this checkout."
              : "Resolve this named target fact, then request a fresh proposal.",
        })),
    ],
    outputObligations: [
      ...outputs.map((r) => ({ id: r.id, path: r.path, owner: r.owner, state: r.state })),
      ...(Result.isFailure(nativeOutputs)
        ? []
        : nativeOutputs.success.flatMap((record) =>
            record.roots.map((path) => ({
              id: record.id,
              path,
              owner: record.owner,
              state: record.status === "active" ? "active" : "unresolved",
            })),
          )),
    ],
  };
  if (request.threadId && !request.exact) {
    const t = yield* projections.getThread(ThreadId.make(request.threadId));
    if (t.settledAt) {
      const intent = yield* store.settlement(
        request.threadId,
        request.worktree,
        DateTime.formatIso(t.settledAt),
      );
      if (intent) yield* store.outcome(intent.event_id, outcome);
    }
  }
  return { ...result, outcome };
});
