// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
// A follower mints UUID v4 operation identifiers for its own stages, like the laptop does.
import {
  FleetHostError,
  type FleetActivateInput,
  type FleetEnrollment,
  type FleetEnrollmentInput,
  type FleetFollowerStatus,
  type FleetHostOperation,
  type FleetHostStatus,
  type FleetLeaderInput,
  type FleetStageInput,
  type FleetRetireInput,
  type FleetPlanDirectiveInput,
  type FleetPlanDirectiveFenceEvidence,
  type FleetReleasePlanDirectiveInput,
} from "@t3tools/contracts/jones/fleet-updates";
import type {
  JonesUpdateExactInput,
  JonesUpdatePolicy,
  JonesUpdateState,
} from "@t3tools/contracts/jones/jonesUpdates";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import { ServiceLauncherClient } from "../../cloud/serviceLauncherClient.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { ServerConfig } from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";
import { JonesUpdates } from "../updates/service.ts";
import { JonesSourceRelation } from "../updates/sourceRelation.ts";
import {
  AUTOMATIC_ACTIVATION_SPACING_MS,
  QUIET_INPUT_IDLE_MS,
  automaticActivationDecision,
  type AutomaticActivationDecision,
} from "../updates/followerPolicy.ts";
import type { FollowerLauncherAdmission } from "./launcherAdmission.ts";
import { makeFleetQuietSignals, type FleetQuietSignals } from "./quietSignals.ts";
import { makeOvernight, type Overnight } from "../unattendedUpdates/overnight.ts";
import { overnightActivation } from "../unattendedUpdates/policy.ts";
import {
  createFleetHostStore,
  DIRECTIVE_HISTORY_LIMIT,
  type FleetFollowerRecord,
  type FleetHostStore,
} from "./store.ts";

type NativeBinding = {
  readonly environmentId: string;
  readonly currentVersion: string;
  readonly expectedInstalledSource: string;
  readonly targetSource: string;
  readonly stagedHandle: string;
};
type NativeReconciliation = Effect.Success<ReturnType<FleetHostUpdater["reconcileOperation"]>>;
type RejectedStageAdoption = NonNullable<
  Parameters<FleetHostUpdater["stageExact"]>[0]["adoptRejectedStage"]
>;
type StagePreparation =
  | {
      readonly replace: NonNullable<JonesUpdateExactInput["replace"]>;
      readonly authority: NonNullable<Parameters<FleetHostUpdater["downloadExact"]>[1]>;
    }
  | {
      readonly adoptRejectedStage: RejectedStageAdoption;
    };
export interface FleetHostUpdater {
  readonly fleetOperationsSupported: boolean;
  readonly state: () => Effect.Effect<JonesUpdateState | null>;
  readonly stageExact: JonesUpdates["Service"]["stageExact"];
  readonly downloadExact: JonesUpdates["Service"]["downloadExact"];
  readonly installForOperation: JonesUpdates["Service"]["installForOperation"];
  readonly guardAutomaticStageRetirementAuthority: (
    priorEnrollmentId: string,
  ) => Effect.Effect<{ readonly safe: boolean; readonly reason?: string }>;
  readonly retireStagedOperation: (
    input: NativeBinding & { readonly operationId: string },
  ) => Effect.Effect<{ readonly retired: boolean; readonly reason?: string }>;
  readonly reconcileOperation: (operationId: string) => Effect.Effect<{
    readonly state: "absent" | "pending" | "committed" | "rolled-back" | "rejected" | "blocked";
    readonly operationId: string;
    readonly binding?: NativeBinding;
    readonly updateId?: string;
    readonly reason?: string;
  }>;
  readonly refreshPolicy: Effect.Effect<JonesUpdatePolicy | undefined>;
}

export class FleetUpdates extends Context.Service<
  FleetUpdates,
  {
    readonly status: (operationId?: string) => Effect.Effect<FleetHostStatus, FleetHostError>;
    readonly inspectStatus: (
      operationId?: string,
    ) => Effect.Effect<FleetHostStatus, FleetHostError>;
    readonly enroll: (
      input: FleetEnrollmentInput,
    ) => Effect.Effect<FleetHostStatus, FleetHostError>;
    readonly stage: (input: FleetStageInput) => Effect.Effect<FleetHostStatus, FleetHostError>;
    readonly retire: (input: FleetRetireInput) => Effect.Effect<FleetHostStatus, FleetHostError>;
    readonly activate: (
      input: FleetActivateInput,
    ) => Effect.Effect<FleetHostStatus, FleetHostError>;
    /** Records the laptop's committed source; a following host prepares and installs it itself. */
    readonly leader: (input: FleetLeaderInput) => Effect.Effect<FleetHostStatus, FleetHostError>;
    /** One pass of the following host's own updater; the layer runs it every minute. */
    readonly planDirective: (
      input: FleetPlanDirectiveInput,
    ) => Effect.Effect<FleetHostStatus, FleetHostError>;
    readonly releaseDirective: (
      input: FleetReleasePlanDirectiveInput,
    ) => Effect.Effect<FleetHostStatus, FleetHostError>;
    readonly fenceDirective: (
      input: FleetPlanDirectiveInput,
    ) => Effect.Effect<FleetHostStatus, FleetHostError>;
    readonly follow: Effect.Effect<void>;
  }
>()("t3/jones/fleetUpdates/service/FleetUpdates") {}

/** A failed preparation is retried after this long, unless the laptop's source changes. */
export const FOLLOWER_STAGE_RETRY_MS = 15 * 60_000;
const FOLLOWER_PASS_INTERVAL = "60 seconds";

const fail = (reason: FleetHostError["reason"], message: string) =>
  new FleetHostError({ reason, message });
const isFleetHostError = Schema.is(FleetHostError);

const storage = <T>(f: () => Promise<T>) =>
  Effect.tryPromise({
    try: f,
    catch: (cause) =>
      isFleetHostError(cause)
        ? cause
        : fail(
            "storage",
            "Fleet receipt storage is unavailable; operation acceptance requires reconciliation.",
          ),
  });
const sameIntent = (a: FleetStageInput, b: FleetStageInput) =>
  a.operationId === b.operationId &&
  a.enrollmentId === b.enrollmentId &&
  a.environmentId === b.environmentId &&
  a.targetSource === b.targetSource &&
  a.expectedInstalledSource === b.expectedInstalledSource;
const sameEnrollment = (a: FleetEnrollment, b: FleetEnrollment) =>
  a.enrollmentId === b.enrollmentId &&
  a.environmentId === b.environmentId &&
  a.enabled === b.enabled &&
  a.continueRunningThreads === b.continueRunningThreads;
const nativeMatches = (operation: FleetHostOperation, binding: NativeBinding | undefined) =>
  binding !== undefined &&
  binding.environmentId === operation.input.environmentId &&
  binding.currentVersion === operation.currentVersion &&
  binding.expectedInstalledSource === operation.input.expectedInstalledSource &&
  binding.targetSource === operation.input.targetSource &&
  binding.stagedHandle === operation.stagedHandle;
const nativeIsAbsent = (operationId: string, receipt: NativeReconciliation) =>
  receipt.operationId === operationId &&
  receipt.state === "absent" &&
  receipt.updateId === undefined &&
  receipt.binding === undefined;
const retainsStage = (operation: FleetHostOperation, update: JonesUpdateState | null) =>
  update?.environmentId === operation.input.environmentId &&
  update.currentVersion === operation.currentVersion &&
  update.installedSource?.sha === operation.input.expectedInstalledSource &&
  update.provenance?.sourceSha === operation.input.targetSource &&
  operation.stagedHandle !== undefined &&
  update.stagedHandle === operation.stagedHandle;
const emptyFollower: FleetFollowerRecord = {
  schema: 1,
  leader: null,
  operation: null,
  lastAutomaticActivationAt: null,
};
const epoch = (iso: string | null | undefined) =>
  iso === null || iso === undefined
    ? null
    : Option.match(DateTime.make(iso), {
        onNone: () => null,
        onSome: DateTime.toEpochMillis,
      });
const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const reportFor = (record: FleetFollowerRecord | null, enrollment: FleetEnrollment) =>
  record?.leader?.enrollmentId === enrollment.enrollmentId ? record.leader : null;
/** A report recorded without its tree is not usable provenance. */
const leaderFor = (record: FleetFollowerRecord | null, enrollment: FleetEnrollment) => {
  const report = reportFor(record, enrollment);
  return report?.committedTree === undefined ? null : report;
};
const reportRevision = (report: NonNullable<FleetFollowerRecord["leader"]>) =>
  report.revision ?? NodeCrypto.createHash("sha256").update(JSON.stringify(report)).digest("hex");
const describeReport = (report: FleetFollowerRecord["leader"]) =>
  report === null
    ? null
    : { revision: reportRevision(report), ordered: report.revision !== undefined };
const directiveFor = (record: FleetFollowerRecord | null, enrollmentId: string) =>
  record?.directive?.enrollmentId === enrollmentId ? record.directive : undefined;
const directiveHoldsFollower = (
  directive: FleetFollowerRecord["directive"],
  leader: FleetFollowerRecord["leader"],
) =>
  directive !== undefined &&
  (leader === null ||
    leader.committedSource === directive.targetSource ||
    (leader.committedSource === directive.leaderAtIssue?.committedSource &&
      leader.publishedAt === directive.leaderAtIssue.publishedAt));
const fenceFor = (record: FleetFollowerRecord | null, directiveId: string) =>
  record?.fencedDirectives?.find((entry) => entry.directiveId === directiveId);

function requireDirectiveCapacity(releasedCount: number, historyCount: number) {
  // Each applied history entry reserves a slot for its eventual replay denial.
  if (releasedCount + historyCount >= DIRECTIVE_HISTORY_LIMIT)
    throw fail("storage", "The host's directive release history is full.");
}

function directiveBindingHash(input: FleetPlanDirectiveInput) {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        input.directiveId,
        input.enrollmentId,
        input.environmentId,
        input.repository,
        input.targetSource,
        input.targetTree,
        input.expectedDirectiveId,
      ]),
    )
    .digest("hex");
}

function directiveMatches(
  input: FleetPlanDirectiveInput,
  directive: NonNullable<FleetFollowerRecord["directive"]>,
) {
  return (
    directive.directiveId === input.directiveId &&
    directive.enrollmentId === input.enrollmentId &&
    directive.targetSource === input.targetSource &&
    directive.targetTree === input.targetTree
  );
}

function directiveNeedsApplying(
  record: FleetFollowerRecord | null,
  input: FleetPlanDirectiveInput,
) {
  const history = record?.directiveHistory ?? [];
  if (
    record?.releasedDirectives?.includes(input.directiveId) ||
    fenceFor(record, input.directiveId) !== undefined
  )
    return fail("conflict", "This directive was released or fenced and cannot be applied.");
  const current = directiveFor(record, input.enrollmentId);
  const prior = history.find((entry) => entry.directiveId === input.directiveId)?.prior;
  if (record?.directive?.directiveId === input.directiveId) {
    if (
      current === undefined ||
      !directiveMatches(input, current) ||
      (prior !== undefined && (prior?.directiveId ?? null) !== input.expectedDirectiveId)
    )
      return fail("conflict", "This directive ID is already bound to another request.");
    return false;
  }
  if (
    (current?.directiveId ?? null) !== input.expectedDirectiveId ||
    prior !== undefined ||
    history.some((entry) => entry.prior?.directiveId === input.directiveId)
  )
    return fail("conflict", "The update-plan directive changed; refresh before changing it.");
  return true;
}

/** Undefined indicates an already-recorded release. Null is a verified empty predecessor. */
function directiveReleasePrior(record: FleetFollowerRecord, input: FleetReleasePlanDirectiveInput) {
  if (fenceFor(record, input.directiveId) !== undefined)
    return fail("conflict", "This directive has a fence and its release cannot be confirmed.");
  const released = record.releasedDirectives ?? [];
  if (released.includes(input.directiveId)) return undefined;
  const directive = directiveFor(record, input.enrollmentId);
  const history = record.directiveHistory?.filter(
    (entry) => entry.directiveId === input.directiveId,
  );
  const prior = history?.length === 1 ? history[0]?.prior : undefined;
  if (
    directive === undefined ||
    !directiveMatches(input, directive) ||
    prior === undefined ||
    (prior?.directiveId ?? null) !== input.expectedDirectiveId ||
    (prior !== null && prior.enrollmentId !== input.enrollmentId)
  )
    return fail("conflict", "The current directive or its prior state could not be verified.");
  if (released.length >= DIRECTIVE_HISTORY_LIMIT)
    return fail("storage", "The host's directive release history is full.");
  return prior;
}

export const makeFleetUpdates = Effect.fn("FleetUpdates.makeFleetUpdates")(function* (options: {
  readonly environmentId: FleetHostStatus["environmentId"];
  readonly serviceMode: boolean;
  readonly store: FleetHostStore;
  readonly updates: FleetHostUpdater;
  readonly quiet: FleetQuietSignals;
  /** This host's own overnight setting; absent where unattended installs are not wired. */
  readonly overnight?: Pick<Overnight, "state" | "decide" | "noteSkip">;
  /** Ancestry of two commits; without it the staging check alone refuses a downgrade. */
  readonly relation?: JonesSourceRelation["Service"]["relation"];
  /** Ordered launcher readback. File absence alone cannot prove a dispatch ended. */
  readonly resolveDispatch?: (
    operationId: string,
  ) => Effect.Effect<"accepted" | "rejected" | "unknown">;
  readonly operationId?: () => string;
  /** Offered when the follower should run its next pass now. */
  readonly wakeups?: Queue.Queue<void>;
}) {
  const { environmentId, store, updates, quiet } = options;
  const newOperationId = options.operationId ?? (() => NodeCrypto.randomUUID());
  const gate = yield* Semaphore.make(1);
  const publicationGate = yield* Semaphore.make(1);
  const wakeups = options.wakeups ?? (yield* Queue.sliding<void>(1));
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const activeNative = new Set<string>();
  /** Exact refusals can await readable receipts in this server process. */
  const reportedRefusals = new Map<string, NativeBinding & { readonly reason: string }>();
  /** The follower's latest evaluation; status reads never repeat its work. */
  let followerView: FleetFollowerStatus | undefined;
  const stageAttempts = new Map<string, number>();
  /** One retirement identity per foreign stage, so a retry repeats the same launcher binding. */
  const retirements = new Map<string, string>();
  const requireEnrollment = Effect.fn("FleetUpdates.requireEnrollment")(function* (input: {
    environmentId: string;
    enrollmentId: string;
  }) {
    if (input.environmentId !== environmentId)
      return yield* fail("binding", "The connected environment changed.");
    const enrollment = yield* storage(store.readEnrollment);
    if (
      enrollment === null ||
      !enrollment.enabled ||
      enrollment.environmentId !== environmentId ||
      enrollment.enrollmentId !== input.enrollmentId
    ) {
      return yield* fail(
        "not-enrolled",
        "This service has not accepted the selected fleet enrollment.",
      );
    }
    return enrollment;
  });
  const requireQualifiedDirectiveHost = Effect.fn("FleetUpdates.requireQualifiedDirectiveHost")(
    function* (input: FleetPlanDirectiveInput) {
      if (
        !options.serviceMode ||
        !updates.fleetOperationsSupported ||
        input.repository !== "Jones-Systems/Jones-Code"
      )
        return yield* fail("binding", "Only a qualified service host manages plan directives.");
    },
  );
  const requireDirectiveAuthority = Effect.fn("FleetUpdates.requireDirectiveAuthority")(function* (
    input: FleetPlanDirectiveInput,
  ) {
    const enrollment = yield* requireEnrollment(input);
    yield* requireQualifiedDirectiveHost(input);
    return enrollment;
  });
  const editDirective = <A>(
    input: FleetPlanDirectiveInput,
    change: (record: FleetFollowerRecord | null) => {
      readonly record: FleetFollowerRecord | null;
      readonly result: A;
    },
  ) =>
    storage(() =>
      store.transactFollower((record, enrollment) => {
        if (
          enrollment?.enabled !== true ||
          enrollment.environmentId !== input.environmentId ||
          enrollment.enrollmentId !== input.enrollmentId
        )
          throw fail("not-enrolled", "The selected enrollment changed before the directive edit.");
        return change(record);
      }),
    );
  const save = (
    operation: FleetHostOperation,
    options?: {
      readonly provedNoAcceptance?: true;
      readonly statusSnapshot?: FleetHostOperation;
    },
  ) =>
    storage(() =>
      store.editOperation(operation.input.operationId, (old) => {
        if (old !== null && !sameIntent(old.input, operation.input))
          throw fail("conflict", "The operation identifier already belongs to another update.");
        if (options?.statusSnapshot !== undefined) {
          if (old === null)
            throw fail("conflict", "The operation receipt changed during status readback.");
          // Status can overlap a mutation that settles or dispatches this operation.
          if (
            activeNative.has(operation.input.operationId) ||
            !NodeUtil.isDeepStrictEqual(old, options.statusSnapshot)
          )
            return old;
        }
        const provedNoAcceptance = options?.provedNoAcceptance === true;
        if (
          old !== null &&
          (["current", "committed", "rolled-back", "blocked", "superseded"].includes(old.phase) ||
            (provedNoAcceptance && (old.updateId !== undefined || old.phase === "pending")) ||
            (["pending", "reconciling"].includes(old.phase) &&
              ["staging", "stage-blocked", "staged", "dispatching", "install-blocked"].includes(
                operation.phase,
              ) &&
              !provedNoAcceptance) ||
            (["dispatching", "install-blocked"].includes(old.phase) &&
              ["staging", "stage-blocked", "staged"].includes(operation.phase)))
        )
          return old;
        return operation;
      }),
    );
  const reconcile = Effect.fn("FleetUpdates.reconcile")(function* (
    operation: FleetHostOperation,
    readback?: NativeReconciliation,
  ) {
    const operationId = operation.input.operationId;
    if (
      !["dispatching", "install-blocked", "pending", "reconciling"].includes(operation.phase) ||
      (readback === undefined && activeNative.has(operationId))
    )
      return operation;
    const native = readback ?? (yield* updates.reconcileOperation(operationId));
    if (nativeIsAbsent(operationId, native) && operation.phase !== "pending") return operation;
    const observation = readback === undefined ? { statusSnapshot: operation } : {};
    const bound = native.operationId === operationId && nativeMatches(operation, native.binding);
    const provenFailure = native.state === "blocked" && bound && native.updateId === operationId;
    if (
      !bound ||
      native.state === "absent" ||
      (native.updateId !== undefined && native.updateId !== operationId) ||
      (native.state === "blocked" && !provenFailure) ||
      (native.state === "rejected" &&
        (native.updateId !== undefined ||
          operation.updateId !== undefined ||
          operation.phase === "pending"))
    ) {
      return yield* save(
        {
          ...operation,
          phase: "reconciling",
          ...(bound && native.updateId === operationId ? { updateId: operationId } : {}),
          reason:
            native.reason ??
            operation.reason ??
            "Native acceptance is uncertain. Status will be observed without repeating installation.",
        },
        observation,
      );
    }
    const { reason: _reason, ...previous } = operation;
    // The launcher proved this operation can never start; a new one may be staged.
    if (native.state === "rejected")
      return yield* save(
        {
          ...previous,
          phase: "blocked",
          reason: native.reason ?? "The launcher refused this operation before accepting it.",
        },
        { ...observation, provedNoAcceptance: true },
      );
    return yield* save(
      {
        ...previous,
        phase: native.state,
        ...(native.state === "pending" ? { updateId: native.operationId } : {}),
        ...(native.updateId === undefined ? {} : { updateId: native.updateId }),
        ...(native.reason === undefined ? {} : { reason: native.reason }),
      },
      observation,
    );
  });
  /** The current follower view, or a first one built from the durable record alone. */
  const followerStatus = (
    enrollment: FleetEnrollment | null,
    record: FleetFollowerRecord | null,
  ) => {
    if (
      !options.serviceMode ||
      enrollment === null ||
      !enrollment.enabled ||
      enrollment.environmentId !== environmentId
    )
      return undefined;
    const directive = directiveFor(record, enrollment.enrollmentId);
    const leader = leaderFor(record, enrollment);
    const leaderSource = leader?.committedSource ?? null;
    const leaderReport = describeReport(reportFor(record, enrollment));
    if (
      followerView !== undefined &&
      followerView.planDirective?.directiveId === directive?.directiveId &&
      followerView.leaderSource === leaderSource &&
      followerView.leaderReport?.revision === leaderReport?.revision &&
      followerView.leaderPublishedAt === leader?.publishedAt
    )
      return followerView;
    return {
      protocol: 1,
      leaderSource,
      leaderReport,
      ...(leader === null ? {} : { leaderPublishedAt: leader.publishedAt }),
      state: directive !== undefined || leaderSource === null ? "waiting-for-leader" : "preparing",
      ...(directive === undefined ? {} : { planDirective: directive }),
      reason:
        leaderSource === null
          ? "Waiting for the laptop to report its installed build."
          : "Checking the last source the laptop reported.",
    } satisfies FleetFollowerStatus;
  };
  const inspectStatus = Effect.fn("FleetUpdates.inspectStatus")(function* (operationId?: string) {
    const { enrollment, record, operation } = yield* storage(
      () =>
        store.readDiagnostics?.(operationId) ??
        Promise.resolve({ enrollment: null, record: null, operation: null }),
    );
    const follower = followerStatus(enrollment, record);
    return {
      operationProtocol: options.serviceMode && updates.fleetOperationsSupported ? 1 : null,
      environmentId,
      enrollment: enrollment?.environmentId === environmentId ? enrollment : null,
      operation: operation?.input.environmentId === environmentId ? operation : null,
      update: null,
      ...(follower === undefined ? {} : { follower }),
    } satisfies FleetHostStatus;
  });
  const status = Effect.fn("FleetUpdates.status")(function* (operationId?: string) {
    const { enrollment, record } = yield* storage(() =>
      store.withConfirmedOperationRoute(async (enrollment, record) => ({ enrollment, record })),
    );
    const operation =
      operationId === undefined ? null : yield* storage(() => store.readOperation(operationId));
    const follower = followerStatus(enrollment, record);
    const directiveId = follower?.planDirective?.directiveId;
    const releasableDirectiveId =
      directiveId !== undefined && fenceFor(record, directiveId) === undefined
        ? record?.directiveHistory?.find((entry) => entry.directiveId === directiveId)?.directiveId
        : undefined;
    return {
      ...(options.serviceMode && updates.fleetOperationsSupported
        ? {
            planDirectiveProtocol: 1 as const,
            releasePlanDirective: 1 as const,
            fencePlanDirective: 1 as const,
            fenceHistoricalPlanDirective: 1 as const,
          }
        : {}),
      ...(releasableDirectiveId === undefined ? {} : { releasableDirectiveId }),
      operationProtocol:
        options.serviceMode && updates.fleetOperationsSupported ? (1 as const) : null,
      environmentId,
      enrollment,
      operation: operation === null ? null : yield* reconcile(operation),
      update: yield* updates.state(),
      ...(follower === undefined ? {} : { follower }),
    } satisfies FleetHostStatus;
  });
  const enroll = Effect.fn("FleetUpdates.enroll")(function* (input: FleetEnrollmentInput) {
    if (input.enrollment.environmentId !== environmentId)
      return yield* fail("binding", "The connected environment changed.");
    const update = yield* updates.state();
    if (
      input.enrollment.enabled &&
      (!options.serviceMode ||
        !updates.fleetOperationsSupported ||
        !update?.capability.install ||
        !update.capability.download ||
        update.environmentId !== environmentId ||
        update.installedSource === undefined)
    ) {
      return yield* fail(
        "bootstrap-required",
        "This host needs explicit source-qualified service setup before enrollment.",
      );
    }
    const changeEnrollment = storage(() =>
      store.editEnrollment(async (old) => {
        if (old !== null && sameEnrollment(old, input.enrollment)) return old;
        if ((old?.enrollmentId ?? null) !== input.expectedEnrollmentId)
          throw fail("conflict", "Fleet enrollment changed; refresh before changing it.");
        if (old?.enabled === true) {
          // Keep the route locked between ordered proof and the durable authority change.
          const retirement = await runPromise(
            updates.guardAutomaticStageRetirementAuthority(old.enrollmentId),
          );
          if (!retirement.safe)
            throw fail(
              "conflict",
              retirement.reason ??
                "Waiting for the launcher to confirm an earlier stage retirement.",
            );
        }
        return input.enrollment;
      }),
    );
    // Once the store edit starts, apply a saved change even if the caller disconnects.
    yield* changeEnrollment.pipe(
      Effect.tap((saved) =>
        Effect.gen(function* () {
          if (followerView !== undefined && saved.enrollmentId !== input.expectedEnrollmentId)
            followerView = undefined;
          yield* updates.refreshPolicy;
          yield* Queue.offer(wakeups, undefined);
        }),
      ),
      Effect.uninterruptible,
    );
    return yield* status();
  });
  const refusePlanTarget = Effect.fn("FleetUpdates.refusePlanTarget")(function* (
    enrollment: FleetEnrollment,
    targetSource: string,
  ) {
    const record = yield* storage(store.readFollower);
    if (directiveFor(record, enrollment.enrollmentId)?.targetSource === targetSource)
      return yield* fail(
        "conflict",
        "This source is managed by the Laptop's update plan and requires a reviewed operation.",
      );
  });
  const stage = Effect.fn("FleetUpdates.stage")(function* (
    input: FleetStageInput,
    preparation?: StagePreparation,
  ) {
    const enrollment = yield* requireEnrollment(input);
    yield* refusePlanTarget(enrollment, input.targetSource);
    const old = yield* storage(() => store.readOperation(input.operationId));
    if (old !== null && !sameIntent(old.input, input))
      return yield* fail("conflict", "The operation identifier already belongs to another update.");
    if (old !== null && old.phase !== "staging" && old.phase !== "stage-blocked")
      return yield* status(input.operationId);
    const update = yield* updates.state();
    if (
      !options.serviceMode ||
      !updates.fleetOperationsSupported ||
      update?.environmentId !== environmentId ||
      !update.currentVersion ||
      update.installedSource?.sha !== input.expectedInstalledSource
    ) {
      return yield* fail("binding", "Installed source or service identity changed before staging.");
    }
    if (!update.capability.download || !update.capability.install)
      return yield* fail(
        "bootstrap-required",
        "The native launcher is not qualified for automatic updates.",
      );
    const selection = {
      input,
      currentVersion: update.currentVersion,
      continueRunningThreads: enrollment.continueRunningThreads,
    };
    if (preparation !== undefined && "adoptRejectedStage" in preparation) {
      const { adoptRejectedStage } = preparation;
      const operation = {
        ...selection,
        phase: "staged",
        stagedHandle: adoptRejectedStage.stagedHandle,
      } satisfies FleetHostOperation;
      if (
        !retainsStage(operation, update) ||
        update.currentVersion !== adoptRejectedStage.currentVersion ||
        update.provenance?.sourceTree !== adoptRejectedStage.sourceTree
      )
        return yield* fail("binding", "The verified rejected stage changed before adoption.");
      const staged = yield* updates.stageExact({
        operationId: input.operationId,
        targetSource: input.targetSource,
        adoptRejectedStage,
      });
      if (
        staged.phase !== "staged" ||
        !retainsStage(operation, staged) ||
        staged.provenance?.sourceTree !== adoptRejectedStage.sourceTree
      )
        return yield* fail(
          "binding",
          staged.message ?? "The rejected stage could not be verified for another operation.",
        );
      yield* save(operation);
      return yield* status(input.operationId);
    }
    let operation = yield* save({
      ...selection,
      phase: input.targetSource === input.expectedInstalledSource ? "current" : "staging",
    });
    if (operation.phase !== "staging") return yield* status(input.operationId);
    const staged =
      preparation === undefined
        ? yield* updates.stageExact({
            targetSource: input.targetSource,
            operationId: input.operationId,
          })
        : yield* updates.downloadExact(
            { targetSource: input.targetSource, replace: preparation.replace },
            preparation.authority,
          );
    operation = yield* save(
      staged.phase === "staged" &&
        staged.stagedHandle !== undefined &&
        staged.provenance?.sourceSha === input.targetSource &&
        staged.environmentId === environmentId &&
        staged.currentVersion === operation.currentVersion
        ? {
            ...operation,
            phase: "staged",
            stagedHandle: staged.stagedHandle,
          }
        : {
            ...operation,
            phase: "stage-blocked",
            reason: staged.message ?? "The exact selected source could not be staged.",
          },
    );
    return yield* status(operation.input.operationId);
  });
  const retire = Effect.fn("FleetUpdates.retire")(function* (input: FleetRetireInput) {
    if (input.environmentId !== environmentId)
      return yield* fail("binding", "The connected environment changed.");
    let operation = yield* storage(() => store.readOperation(input.operationId));
    if (operation !== null && !sameIntent(operation.input, input))
      return yield* fail("conflict", "The retired operation binding changed.");
    if (operation !== null && !["staging", "stage-blocked", "staged"].includes(operation.phase))
      return yield* status(input.operationId);
    const native = yield* updates.reconcileOperation(input.operationId);
    if (native.state !== "absent") {
      if (operation === null)
        return yield* fail(
          "conflict",
          "A native operation exists without its fleet stage receipt; it was preserved.",
        );
      yield* save({
        ...operation,
        phase: "reconciling",
        reason: "Native acceptance must be reconciled before this stage can be retired.",
      });
      return yield* status(input.operationId);
    }
    const update = yield* updates.state();
    if (operation === null) {
      if (!update?.currentVersion)
        return yield* fail("bootstrap-required", "The host cannot bind a retirement receipt.");
      operation = {
        input,
        phase: "staging",
        currentVersion: update.currentVersion,
        continueRunningThreads: false,
      };
    }
    const handle = operation.stagedHandle;
    if (
      handle === undefined &&
      update?.stagedHandle !== undefined &&
      update.provenance?.sourceSha === input.targetSource &&
      (update.environmentId !== environmentId ||
        update.currentVersion !== operation.currentVersion ||
        update.installedSource?.sha !== input.expectedInstalledSource)
    )
      return yield* fail("binding", "The stage identity changed before retirement.");
    if (handle !== undefined) {
      const result = yield* updates.retireStagedOperation({
        ...operation.input,
        currentVersion: operation.currentVersion,
        stagedHandle: handle,
      });
      if (!result.retired) {
        yield* save({
          ...operation,
          reason: result.reason ?? "The exact staged selection could not be retired safely.",
        });
        return yield* status(input.operationId);
      }
    }
    // A matching source is not ownership. A reviewed operation may now own the same source's
    // slot, so fence this unbound request without revoking its current handle.
    yield* save({
      ...operation,
      phase: "superseded",
      reason:
        handle === undefined
          ? "This update request was fenced. A selection it could not prove it owned was preserved."
          : "The unaccepted stage pointer was retired. Its payload was retained.",
    });
    return yield* status(input.operationId);
  });
  /**
   * Whether an automatic activation may start. The durable work snapshot is read only once the
   * cheap signals allow it. Admission just before the handoff ignores spacing, which the
   * activation itself has just recorded.
   */
  const ordinaryQuietDecision = Effect.fn("FleetUpdates.ordinaryQuietDecision")(function* (
    lastAutomaticActivationAt: number | null,
  ) {
    const base = {
      now: yield* Clock.currentTimeMillis,
      lastInputAt: yield* quiet.lastInputAt,
      runningTerminals: yield* quiet.runningTerminals,
      lastAutomaticActivationAt,
    };
    const cheap = automaticActivationDecision(base);
    if (cheap.ready || cheap.blockers.length > 0 || cheap.notBefore !== undefined) return cheap;
    const work = yield* quiet.work;
    return automaticActivationDecision({
      ...base,
      now: yield* Clock.currentTimeMillis,
      lastInputAt: yield* quiet.lastInputAt,
      runningTerminals: yield* quiet.runningTerminals,
      work,
    });
  });
  /**
   * Running work holds an update, except under this host's own overnight setting inside its own
   * window. Those rules can then only add a way to start; spacing still applies.
   */
  const quietDecision = Effect.fn("FleetUpdates.quietDecision")(function* (
    lastAutomaticActivationAt: number | null,
  ) {
    const ordinary = yield* ordinaryQuietDecision(lastAutomaticActivationAt);
    const { overnight } = options;
    if (ordinary.ready || overnight === undefined || (yield* overnight.state).kind !== "open")
      return ordinary;
    if (
      lastAutomaticActivationAt !== null &&
      (yield* Clock.currentTimeMillis) < lastAutomaticActivationAt + AUTOMATIC_ACTIVATION_SPACING_MS
    )
      return ordinary;
    const judged = yield* overnight.decide;
    if (!judged.ready) yield* overnight.noteSkip(judged);
    return overnightActivation(ordinary.inputIdleMs, judged);
  });
  const admit = () =>
    runPromise(
      quietDecision(null).pipe(
        Effect.map((decision) => (decision.ready ? undefined : decision.reason)),
      ),
    );
  const followerLaunchAdmission = (
    selected: FleetHostOperation,
    expectedTree: string | undefined,
  ): FollowerLauncherAdmission => ({
    publicationGate,
    check: storage(() =>
      store.withConfirmedOperationRoute(async (enrollment, record) => {
        if (
          enrollment === null ||
          !enrollment.enabled ||
          enrollment.environmentId !== selected.input.environmentId ||
          enrollment.enrollmentId !== selected.input.enrollmentId ||
          enrollment.continueRunningThreads !== selected.continueRunningThreads
        )
          return "Fleet enrollment changed before automatic installation.";
        const leader = leaderFor(record, enrollment);
        if (
          leader?.committedSource !== selected.input.targetSource ||
          leader.committedTree !== expectedTree
        )
          return "The laptop reported a different build before automatic installation.";
        if (directiveHoldsFollower(directiveFor(record, enrollment.enrollmentId), leader))
          return "The laptop now requires review for this build.";
        return undefined;
      }),
    ).pipe(
      Effect.orElseSucceed(() => "The host could not confirm its automatic update authority."),
    ),
  });
  /** Holds an automatic activation until a quiet window, or records it before dispatch. */
  const claimAutomaticActivation = Effect.gen(function* () {
    const record = yield* storage(store.readFollower);
    const decision = yield* quietDecision(epoch(record?.lastAutomaticActivationAt));
    if (!decision.ready) return decision;
    const now = isoAt(yield* Clock.currentTimeMillis);
    yield* storage(() =>
      store.editFollower((old) => ({
        ...(old ?? emptyFollower),
        lastAutomaticActivationAt: now,
      })),
    );
    return decision;
  });
  const settleUnacceptedDispatch = Effect.fn("FleetUpdates.settleUnacceptedDispatch")(function* (
    operation: FleetHostOperation,
    reason: string,
  ) {
    const update = yield* updates.state();
    return yield* save(
      {
        ...operation,
        ...(retainsStage(operation, update)
          ? { phase: "install-blocked" as const, dispatchNotAccepted: true as const }
          : { phase: "blocked" as const }),
        reason,
      },
      { provedNoAcceptance: true },
    );
  });
  const needsDispatchProof = (operation: FleetHostOperation) =>
    operation.phase === "dispatching" ||
    operation.phase === "reconciling" ||
    (operation.phase === "install-blocked" && operation.dispatchNotAccepted !== true);
  const reconcileDispatch = Effect.fn("FleetUpdates.reconcileDispatch")(function* (
    operation: FleetHostOperation,
    refusal?: string,
  ) {
    const operationId = operation.input.operationId;
    const native = yield* updates.reconcileOperation(operationId);
    const prior = yield* reconcile(operation, native);
    if (!needsDispatchProof(prior) || prior.updateId !== undefined) {
      reportedRefusals.delete(operationId);
      return prior;
    }
    const reported = reportedRefusals.get(operationId);
    const reason =
      reported !== undefined && nativeMatches(prior, reported)
        ? reported.reason
        : (refusal ??
          (prior.dispatchNotAccepted === true
            ? (prior.reason ?? "The host already verified that the operation was not accepted.")
            : undefined));
    if (reason === undefined || !nativeIsAbsent(operationId, native)) return prior;
    const settled = yield* settleUnacceptedDispatch(prior, reason);
    reportedRefusals.delete(operationId);
    return settled;
  });
  const recoverDispatch = Effect.fn("FleetUpdates.recoverDispatch")(function* (
    operation: FleetHostOperation,
  ) {
    const prior = needsDispatchProof(operation)
      ? yield* reconcileDispatch(operation)
      : yield* reconcile(operation);
    if (
      !needsDispatchProof(prior) ||
      prior.updateId !== undefined ||
      options.resolveDispatch === undefined
    )
      return prior;
    const operationId = prior.input.operationId;
    if ((yield* options.resolveDispatch(operationId)) !== "rejected") return prior;
    return yield* reconcileDispatch(
      prior,
      "The launcher confirmed it did not accept this automatic update.",
    );
  });
  /** Dispatches one staged operation. The caller has already admitted it. */
  const dispatch = Effect.fn("FleetUpdates.dispatch")(function* (
    selectedOperation: FleetHostOperation,
    expectedLeader?: NonNullable<FleetFollowerRecord["leader"]>,
  ) {
    const operationId = selectedOperation.input.operationId;
    const expectedTree =
      expectedLeader?.committedTree ?? (yield* updates.state())?.provenance?.sourceTree;
    const { dispatchNotAccepted: _proof, ...selection } = selectedOperation;
    const selected = yield* save({ ...selection, phase: "dispatching" });
    if (selected.phase !== "dispatching") return;
    // Status reads remain available while preparation runs, but cannot turn the
    // reservation-before-state interval of this invocation into a terminal result.
    activeNative.add(operationId);
    reportedRefusals.delete(operationId);
    yield* Effect.gen(function* () {
      let beforeDispatchRefusal: NativeBinding | undefined;
      const result = yield* updates.installForOperation({
        operationId,
        environmentId,
        currentVersion: selected.currentVersion,
        stagedHandle: selected.stagedHandle!,
        targetSource: selected.input.targetSource,
        expectedInstalledSource: selected.input.expectedInstalledSource,
        continueRunningThreads: selected.continueRunningThreads,
        admit,
        followerAdmission: followerLaunchAdmission(selected, expectedTree),
        onBeforeDispatchRefusal: (proof) => {
          if (proof.operationId === operationId && nativeMatches(selected, proof))
            beforeDispatchRefusal = proof;
        },
        onLauncherRejection: (proof) => {
          if (proof.operationId === operationId && nativeMatches(selected, proof))
            reportedRefusals.set(operationId, proof);
        },
      });
      if (beforeDispatchRefusal !== undefined && !reportedRefusals.has(operationId))
        reportedRefusals.set(operationId, {
          ...beforeDispatchRefusal,
          reason:
            result.message ?? "The host refused this automatic update before calling the launcher.",
        });
      const operation = yield* reconcileDispatch(
        result.phase === "installing" && result.updateId === operationId
          ? { ...selected, updateId: operationId }
          : selected,
      );
      if (operation.phase === "dispatching")
        yield* save({
          ...operation,
          phase: "reconciling",
          reason:
            (["blocked", "error", "staged"].includes(result.phase) ? result.message : undefined) ??
            "Waiting for the launcher to confirm the original automatic install outcome.",
        });
    }).pipe(Effect.ensuring(Effect.sync(() => activeNative.delete(operationId))));
  }, Effect.uninterruptible);
  const activate = Effect.fn("FleetUpdates.activate")(function* (input: FleetActivateInput) {
    const enrollment = yield* requireEnrollment(input);
    let operation = yield* storage(() => store.readOperation(input.operationId));
    if (
      operation === null ||
      operation.input.enrollmentId !== input.enrollmentId ||
      operation.input.environmentId !== input.environmentId
    )
      return yield* fail(
        "binding",
        "The selected staged operation does not exist in this enrollment.",
      );
    yield* refusePlanTarget(enrollment, operation.input.targetSource);
    operation = yield* recoverDispatch(operation);
    if (
      operation.phase !== "staged" &&
      !(operation.phase === "install-blocked" && operation.dispatchNotAccepted === true)
    )
      return yield* status(input.operationId);
    if (enrollment.continueRunningThreads !== operation.continueRunningThreads)
      return yield* fail(
        "conflict",
        "Continuation consent changed after staging; stage a new operation.",
      );
    if (operation.stagedHandle === undefined)
      return yield* fail("binding", "The selected operation has no staged artifact.");
    // The laptop's campaigns activate without a person at this host, so they wait for the
    // same quiet window as the host's own automatic updates.
    const decision = yield* claimAutomaticActivation;
    if (!decision.ready) {
      yield* save({
        ...operation,
        phase: "install-blocked",
        dispatchNotAccepted: true,
        reason: decision.reason,
      });
      return yield* status(input.operationId);
    }
    yield* dispatch(operation);
    return yield* status(input.operationId);
  });
  const leader = Effect.fn("FleetUpdates.leader")(function* (input: FleetLeaderInput) {
    if (!options.serviceMode || input.environmentId !== environmentId)
      return yield* fail("binding", "Only the selected service host follows a laptop.");
    const publishedAt = isoAt(yield* Clock.currentTimeMillis);
    yield* publicationGate.withPermits(1)(
      storage(() =>
        store.transactFollower((record, enrollment) => {
          if (
            enrollment?.enabled !== true ||
            enrollment.environmentId !== environmentId ||
            enrollment.enrollmentId !== input.enrollmentId
          )
            throw fail("not-enrolled", "The selected fleet enrollment changed before publication.");
          const leader = reportFor(record, enrollment);
          const sameReport =
            leader?.committedSource === input.committedSource &&
            leader.committedTree === input.committedTree;
          if (
            sameReport &&
            (leader.revision !== undefined || input.expectedLeaderRevision === undefined)
          )
            return { record, result: false };
          const currentRevision = leader === null ? null : reportRevision(leader);
          if (
            input.expectedLeaderRevision === undefined
              ? leader?.revision !== undefined
              : input.expectedLeaderRevision !== currentRevision
          )
            throw fail("conflict", "The laptop report changed. Refresh before publishing again.");
          return {
            record: {
              ...(record ?? emptyFollower),
              leader: {
                enrollmentId: input.enrollmentId,
                committedSource: input.committedSource,
                committedTree: input.committedTree,
                publishedAt: sameReport ? leader.publishedAt : publishedAt,
                ...(input.expectedLeaderRevision === undefined
                  ? {}
                  : { revision: NodeCrypto.randomBytes(32).toString("hex") }),
              },
            },
            result: true,
          };
        }),
      ).pipe(
        Effect.tap((changed) => {
          if (!changed) return Effect.void;
          followerView = undefined;
          return updates.refreshPolicy.pipe(Effect.andThen(Queue.offer(wakeups, undefined)));
        }),
        Effect.uninterruptible,
      ),
    );
    return yield* status();
  });

  const planDirective = Effect.fn("FleetUpdates.planDirective")(function* (
    input: FleetPlanDirectiveInput,
  ) {
    const enrollment = yield* requireDirectiveAuthority(input);
    const current = yield* storage(store.readFollower);
    const needsApplying = directiveNeedsApplying(current, input);
    if (typeof needsApplying !== "boolean") return yield* needsApplying;
    if (needsApplying) {
      const operation =
        current?.operation == null
          ? null
          : yield* storage(() => store.readOperation(current.operation!.operationId));
      const update = yield* updates.state();
      if (
        (operation !== null &&
          ["dispatching", "pending", "reconciling"].includes(operation.phase)) ||
        update === null ||
        ["downloading", "verifying", "preparing", "installing"].includes(update.phase)
      )
        return yield* fail(
          "conflict",
          "An update is already active; its exact outcome must be reconciled first.",
        );
    }
    const issuedAt = isoAt(yield* Clock.currentTimeMillis);
    const applied = yield* editDirective(input, (old) => {
      const pending = directiveNeedsApplying(old, input);
      if (typeof pending !== "boolean") throw pending;
      if (!pending) return { record: old, result: false };
      if (!needsApplying)
        throw fail("conflict", "The directive changed before its application could be confirmed.");
      const prior = directiveFor(old, enrollment.enrollmentId);
      const replaced = prior === undefined ? old?.directive : undefined;
      const history = (old?.directiveHistory ?? []).filter(
        (entry) => entry.directiveId !== replaced?.directiveId,
      );
      const released = old?.releasedDirectives ?? [];
      const denials =
        replaced === undefined || released.includes(replaced.directiveId)
          ? released
          : [...released, replaced.directiveId];
      requireDirectiveCapacity(denials.length, history.length);
      const leader = old?.leader?.enrollmentId === enrollment.enrollmentId ? old.leader : null;
      return {
        record: {
          ...(old ?? emptyFollower),
          ...(replaced === undefined ? {} : { releasedDirectives: denials }),
          directiveHistory: [...history, { directiveId: input.directiveId, prior: prior ?? null }],
          directive: {
            directiveId: input.directiveId,
            enrollmentId: enrollment.enrollmentId,
            targetSource: input.targetSource,
            targetTree: input.targetTree,
            mode: "manual-review",
            issuedAt,
            leaderAtIssue:
              leader === null
                ? null
                : { committedSource: leader.committedSource, publishedAt: leader.publishedAt },
          },
        },
        result: true,
      };
    });
    if (applied) followerView = undefined;
    yield* updates.refreshPolicy;
    yield* Queue.offer(wakeups, undefined);
    return yield* status();
  });

  const fenceDirective = Effect.fn("FleetUpdates.fenceDirective")(function* (
    input: FleetPlanDirectiveInput,
  ) {
    if (input.environmentId !== environmentId)
      return yield* fail("binding", "The connected environment changed.");
    yield* requireQualifiedDirectiveHost(input);
    const bindingHash = directiveBindingHash(input);
    const proof = { protocol: 1 as const, input };
    const directiveFence = yield* storage(() =>
      store.transactFollower<FleetPlanDirectiveFenceEvidence>((record, enrollment) => {
        // A replacement or disabled enrollment can still identify this host's journal.
        if (enrollment?.environmentId !== environmentId)
          throw fail("not-enrolled", "Fleet enrollment for the connected environment is required.");
        const fenced = record?.fencedDirectives ?? [];
        const existing = fenceFor(record, input.directiveId);
        if (existing !== undefined && existing.bindingHash !== bindingHash)
          throw fail("conflict", "This fence ID is already bound to another request.");
        const current =
          record?.directive?.directiveId === input.directiveId ? record.directive : undefined;
        const history = record?.directiveHistory ?? [];
        const prior = history.filter((entry) => entry.directiveId === input.directiveId);
        const predecessor = prior.length === 1 ? prior[0]?.prior : undefined;
        const issued =
          current ?? history.find((entry) => entry.prior?.directiveId === input.directiveId)?.prior;
        if (issued != null || prior.length > 0) {
          if (
            issued == null ||
            !directiveMatches(input, issued) ||
            predecessor === undefined ||
            (predecessor?.directiveId ?? null) !== input.expectedDirectiveId
          )
            throw fail("conflict", "The original directive or predecessor could not be proved.");
          return {
            record,
            result:
              current === undefined
                ? { ...proof, outcome: "superseded" }
                : { ...proof, outcome: "applied", directive: current },
          };
        }
        const released = record?.releasedDirectives ?? [];
        if (released.includes(input.directiveId)) {
          // A release beside an older fence could be from a real application by the old writer.
          if (existing?.rollbackDenied !== true)
            throw fail("conflict", "The directive's recorded release cannot prove it was fenced.");
          return { record, result: { ...proof, outcome: "fenced" } };
        }
        requireDirectiveCapacity(released.length, history.length);
        if (existing === undefined && fenced.length >= DIRECTIVE_HISTORY_LIMIT)
          throw fail("storage", "The host's directive fence history is full.");
        const fence = {
          directiveId: input.directiveId,
          bindingHash,
          rollbackDenied: true as const,
        };
        // Rollback protection starts with Round 1, which checks releasedDirectives at its CAS.
        return {
          record: {
            ...(record ?? emptyFollower),
            fencedDirectives:
              existing === undefined
                ? [...fenced, fence]
                : fenced.map((entry) => (entry === existing ? fence : entry)),
            releasedDirectives: [...released, input.directiveId],
          },
          result: { ...proof, outcome: "fenced" },
        };
      }),
    );
    return { ...(yield* status()), directiveFence };
  });

  /** Whether the host has an install or follower dispatch that a directive release would cut. */
  const hostWorkActive = Effect.fn("FleetUpdates.hostWorkActive")(function* (
    current: FleetFollowerRecord,
  ) {
    const operation =
      current.operation === null
        ? null
        : yield* storage(() => store.readOperation(current.operation!.operationId));
    const update = yield* updates.state();
    return (
      update === null ||
      (operation !== null && ["dispatching", "pending", "reconciling"].includes(operation.phase)) ||
      ["downloading", "verifying", "preparing", "installing"].includes(update.phase) ||
      (update.operation !== undefined &&
        ["accepted", "running", "stop-requested", "adopting", "handed-off", "held"].includes(
          update.operation.phase,
        ))
    );
  });
  /** Restores the directive's verified predecessor and denies its replay. */
  const applyDirectiveRelease = (input: FleetReleasePlanDirectiveInput, confirmed: boolean) =>
    editDirective(input, (old) => {
      if (old === null)
        throw fail("conflict", "The directive changed before it could be released.");
      const prior = directiveReleasePrior(old, input);
      if (isFleetHostError(prior)) throw prior;
      if (prior === undefined) return { record: old, result: false };
      if (!confirmed)
        throw fail("conflict", "The directive changed before its release could be confirmed.");
      const { directive: _current, ...rest } = old;
      return {
        record: {
          ...rest,
          ...(prior === null ? {} : { directive: prior }),
          directiveHistory: (old.directiveHistory ?? []).filter(
            (entry) => entry.directiveId !== input.directiveId,
          ),
          releasedDirectives: [...(old.releasedDirectives ?? []), input.directiveId],
        },
        result: true,
      };
    });
  /**
   * Expires a manual-review hold whose target is older than the verified running build, as a
   * release would. It needs a proven `ahead` relation, an unfenced directive with a verifiable
   * predecessor, settled host work, and no newer Laptop report the follower would then install.
   * Anything unproved keeps the hold; an explicit older request is still refused as a downgrade.
   */
  const expireStaleDirective = Effect.fn("FleetUpdates.expireStaleDirective")(function* (
    record: FleetFollowerRecord,
    enrollment: FleetEnrollment,
    directive: NonNullable<FleetFollowerRecord["directive"]>,
    installed: string | undefined,
  ) {
    const relation = options.relation;
    if (
      relation === undefined ||
      installed === undefined ||
      installed === directive.targetSource ||
      fenceFor(record, directive.directiveId) !== undefined
    )
      return false;
    const ahead = (base: string) =>
      relation({ base, head: installed }).pipe(
        Effect.map((result) => result.relation === "ahead"),
        Effect.orElseSucceed(() => false),
      );
    if (!(yield* ahead(directive.targetSource))) return false;
    const leader = leaderFor(record, enrollment);
    if (
      leader !== null &&
      leader.committedSource !== installed &&
      !(yield* ahead(leader.committedSource))
    )
      return false;
    const history = record.directiveHistory?.filter(
      (entry) => entry.directiveId === directive.directiveId,
    );
    if (history?.length !== 1) return false;
    const input: FleetReleasePlanDirectiveInput = {
      directiveId: directive.directiveId,
      enrollmentId: enrollment.enrollmentId,
      environmentId,
      repository: "Jones-Systems/Jones-Code",
      targetSource: directive.targetSource,
      targetTree: directive.targetTree,
      expectedDirectiveId: history[0]?.prior?.directiveId ?? null,
    };
    const prior = directiveReleasePrior(record, input);
    if (isFleetHostError(prior) || prior === undefined || (yield* hostWorkActive(record)))
      return false;
    return yield* applyDirectiveRelease(input, true).pipe(Effect.orElseSucceed(() => false));
  });

  const releaseDirective = Effect.fn("FleetUpdates.releaseDirective")(function* (
    input: FleetReleasePlanDirectiveInput,
  ) {
    yield* requireDirectiveAuthority(input);
    const current = yield* storage(store.readFollower);
    if (current === null)
      return yield* fail("binding", "This host cannot release an update-plan directive.");
    const checked = directiveReleasePrior(current, input);
    if (isFleetHostError(checked)) return yield* checked;
    if (checked !== undefined && (yield* hostWorkActive(current)))
      return yield* fail(
        "conflict",
        "Settle the host's current work before releasing its directive.",
      );
    const released = yield* applyDirectiveRelease(input, checked !== undefined);
    if (released) followerView = undefined;
    yield* updates.refreshPolicy;
    // The normal follower can act on the restored policy on its next scheduled pass.
    return { ...(yield* status()), releasedDirectiveId: input.directiveId };
  });

  const quietView = (decision: AutomaticActivationDecision, now: number) => ({
    inputIdleMs: decision.inputIdleMs,
    requiredInputIdleMs: QUIET_INPUT_IDLE_MS,
    blockers: decision.blockers,
    evaluatedAt: isoAt(now),
  });
  /**
   * One pass of a following host: catch up to exactly the laptop's committed source. A different
   * unaccepted stage is replaced by a verified new one. Preparation is automatic; activation waits
   * for a quiet window and keeps automatic activations apart.
   */
  const followOnce = Effect.gen(function* () {
    const enrollment = yield* storage(store.readEnrollment);
    if (
      !options.serviceMode ||
      enrollment === null ||
      !enrollment.enabled ||
      enrollment.environmentId !== environmentId
    ) {
      followerView = undefined;
      if (options.serviceMode && (yield* updates.state())?.policy?.role === "follower")
        yield* updates.refreshPolicy;
      return;
    }
    yield* updates.refreshPolicy;
    const record = (yield* storage(store.readFollower)) ?? emptyFollower;
    const leaderRecord = leaderFor(record, enrollment);
    const directive = directiveFor(record, enrollment.enrollmentId);
    const base = {
      ...(directive === undefined ? {} : { planDirective: directive }),
      protocol: 1 as const,
      leaderSource: leaderRecord?.committedSource ?? null,
      leaderReport: describeReport(reportFor(record, enrollment)),
      ...(leaderRecord === null ? {} : { leaderPublishedAt: leaderRecord.publishedAt }),
    };
    const show = (view: Omit<FleetFollowerStatus, keyof typeof base>) => {
      followerView = { ...base, ...view };
    };
    if (directive !== undefined && directiveHoldsFollower(directive, leaderRecord)) {
      const update = yield* updates.state();
      if (
        yield* expireStaleDirective(record, enrollment, directive, update?.installedSource?.sha)
      ) {
        yield* updates.refreshPolicy;
        const { planDirective: _expired, ...released } = base;
        followerView = {
          ...released,
          state: "waiting-for-leader",
          reason: `The Laptop's update plan for ${directive.targetSource.slice(0, 7)} is older than the build running here, so its hold expired.`,
          newerThanSource: directive.targetSource,
        };
        return;
      }
      return show({
        state:
          update?.installedSource?.sha === directive.targetSource
            ? "current"
            : "waiting-for-leader",
        reason: `Managed by the Laptop's update plan for ${directive.targetSource.slice(0, 7)}; installs here need review.`,
      });
    }
    if (!updates.fleetOperationsSupported)
      return show({
        state: "unavailable",
        reason: "This host's launcher cannot run automatic updates.",
      });
    if (leaderRecord?.committedTree === undefined)
      return show({
        state: "waiting-for-leader",
        reason: "Waiting for the laptop to report its installed build.",
      });
    const target = leaderRecord.committedSource;
    const sourceTree = leaderRecord.committedTree;
    const update = yield* updates.state();
    const installed = update?.installedSource?.sha;
    if (
      update === null ||
      update.environmentId !== environmentId ||
      update.currentVersion === undefined ||
      installed === undefined
    )
      return show({ state: "unavailable", reason: "This host's installed build is unknown." });

    const own = record.operation;
    let operation =
      own === null ? null : yield* storage(() => store.readOperation(own.operationId));
    if (operation !== null) operation = yield* recoverDispatch(operation);
    if (operation !== null && needsDispatchProof(operation))
      return show({
        state: "reconciling",
        operationId: operation.input.operationId,
        reason:
          operation.reason ??
          "Waiting for the launcher to confirm the original automatic install outcome.",
      });
    if (operation?.phase === "pending")
      return show({
        state: "activating",
        operationId: operation.input.operationId,
        reason: "Installing the laptop's build.",
      });
    if (installed === target) return show({ state: "current" });
    if (update.phase === "preparing" || update.phase === "installing")
      return show({ state: "activating", reason: "An installation is already running." });
    // A host installed ahead of the laptop never goes back. Without a proven relation the
    // staging check refuses a target that does not descend from the installed source.
    if (
      options.relation !== undefined &&
      (yield* options.relation({ base: target, head: installed })).relation === "ahead"
    )
      return show({
        state: "waiting-for-leader",
        reason:
          "This host runs a newer build than the last one the laptop reported. It will wait for a newer report.",
        newerThanSource: target,
      });

    const intended =
      operation !== null &&
      operation.input.enrollmentId === enrollment.enrollmentId &&
      operation.input.targetSource === target &&
      operation.input.expectedInstalledSource === installed &&
      operation.continueRunningThreads === enrollment.continueRunningThreads &&
      !["blocked", "superseded"].includes(operation.phase)
        ? operation
        : null;
    if (intended !== null && ["rolled-back", "committed"].includes(intended.phase))
      return show({
        state: "prepare-blocked",
        operationId: intended.input.operationId,
        reason:
          intended.phase === "rolled-back"
            ? "The laptop's build rolled back on this host. It waits for another laptop build or a manual Install."
            : (intended.reason ?? "The last automatic update for this build did not complete."),
      });

    let adoptRejectedStage: RejectedStageAdoption | undefined;
    if (operation?.phase === "blocked" && operation.input.targetSource === target) {
      const native = yield* updates.reconcileOperation(operation.input.operationId);
      if (
        operation.updateId !== undefined ||
        native.state !== "rejected" ||
        native.operationId !== operation.input.operationId ||
        native.updateId !== undefined ||
        !nativeMatches(operation, native.binding) ||
        operation.input.enrollmentId !== enrollment.enrollmentId ||
        operation.continueRunningThreads !== enrollment.continueRunningThreads ||
        operation.stagedHandle === undefined ||
        !retainsStage(operation, update) ||
        update.provenance?.sourceTree !== sourceTree
      )
        return show({
          state: "prepare-blocked",
          operationId: operation.input.operationId,
          reason: operation.reason ?? "The retained operation cannot authorize another Install.",
        });
      adoptRejectedStage = {
        operationId: operation.input.operationId,
        environmentId,
        currentVersion: operation.currentVersion,
        expectedInstalledSource: installed,
        targetSource: target,
        stagedHandle: operation.stagedHandle,
        sourceTree,
      };
    }

    const now = yield* Clock.currentTimeMillis;

    const input: FleetStageInput = {
      operationId: intended?.input.operationId ?? newOperationId(),
      enrollmentId: enrollment.enrollmentId,
      environmentId,
      targetSource: target,
      expectedInstalledSource: installed,
    };
    const followerOperation = {
      operationId: input.operationId,
      targetSource: target,
      expectedInstalledSource: installed,
    };
    const retainOperation = storage(() =>
      store.transactFollower((old, current) => {
        if (adoptRejectedStage !== undefined) {
          const leader = leaderFor(old, enrollment);
          if (
            current === null ||
            !sameEnrollment(current, enrollment) ||
            old?.operation?.operationId !== adoptRejectedStage.operationId ||
            leader?.committedSource !== target ||
            leader.committedTree !== sourceTree ||
            directiveHoldsFollower(directiveFor(old, current.enrollmentId), leader)
          )
            throw fail("conflict", "Fleet authority changed before adopting the verified stage.");
        }
        return {
          record: { ...(old ?? emptyFollower), operation: followerOperation },
          result: undefined,
        };
      }),
    );
    // A failed adoption must leave the predecessor reachable for the next pass.
    if (intended === null && adoptRejectedStage === undefined) yield* retainOperation;
    if (intended === null || ["staging", "stage-blocked"].includes(intended.phase)) {
      const attempted = stageAttempts.get(target);
      if (
        (intended?.phase === "stage-blocked" || adoptRejectedStage !== undefined) &&
        attempted !== undefined &&
        now < attempted + FOLLOWER_STAGE_RETRY_MS
      )
        return show({
          state: "prepare-blocked",
          operationId: adoptRejectedStage?.operationId ?? input.operationId,
          reason: intended?.reason ?? "The laptop's build could not be prepared.",
          notBefore: isoAt(attempted + FOLLOWER_STAGE_RETRY_MS),
        });
      const previousHandle = update.stagedHandle;
      const previousSource = update.provenance?.sourceSha;
      let preparation: StagePreparation | undefined =
        adoptRejectedStage === undefined ? undefined : { adoptRejectedStage };
      if (previousHandle !== undefined && previousSource !== target) {
        if (previousSource === undefined)
          return show({
            state: "prepare-blocked",
            reason: "The retained stage has no verified source.",
          });
        const replacementId = retirements.get(previousHandle) ?? newOperationId();
        retirements.set(previousHandle, replacementId);
        preparation = {
          replace: {
            operationId: replacementId,
            environmentId,
            currentVersion: update.currentVersion,
            expectedInstalledSource: installed,
            sourceSha: previousSource,
            stagedHandle: previousHandle,
          },
          authority: {
            followerEnrollmentId: enrollment.enrollmentId,
            continueRunningThreads: enrollment.continueRunningThreads,
            leader: {
              committedSource: target,
              committedTree: sourceTree,
              publishedAt: leaderRecord.publishedAt,
              ...(leaderRecord.revision === undefined ? {} : { revision: leaderRecord.revision }),
            },
          },
        };
      }
      stageAttempts.set(target, now);
      show({ state: "preparing", operationId: input.operationId });
      const staged = yield* stage(input, preparation).pipe(Effect.result);
      if (staged._tag === "Failure")
        return show({
          state: "prepare-blocked",
          operationId: adoptRejectedStage?.operationId ?? input.operationId,
          reason: staged.failure.message,
        });
      operation = staged.success.operation;
      if (operation?.phase === "staged") {
        stageAttempts.delete(target);
        if (adoptRejectedStage !== undefined) yield* retainOperation;
      }
      if (
        preparation !== undefined &&
        "replace" in preparation &&
        staged.success.update?.stagedHandle !== preparation.replace.stagedHandle
      )
        retirements.delete(preparation.replace.stagedHandle);
    } else {
      operation = intended;
    }
    if (operation === null || !["staged", "install-blocked"].includes(operation.phase))
      return show({
        state: "prepare-blocked",
        operationId: input.operationId,
        reason: operation?.reason ?? "The laptop's build could not be prepared.",
      });

    const currentStage = yield* updates.state();
    if (
      !retainsStage(operation, currentStage) ||
      currentStage?.provenance?.sourceTree !== sourceTree
    )
      return show({
        state: "prepare-blocked",
        operationId: operation.input.operationId,
        reason: "The staged build no longer matches this host and the laptop's verified source.",
      });
    const decision = yield* claimAutomaticActivation;
    if (!decision.ready)
      return show({
        state: "waiting-for-quiet",
        operationId: input.operationId,
        reason: decision.reason,
        quiet: quietView(decision, now),
        ...(decision.notBefore === undefined ? {} : { notBefore: isoAt(decision.notBefore) }),
      });
    show({
      state: "activating",
      operationId: input.operationId,
      quiet: quietView(decision, now),
    });
    yield* dispatch(operation, leaderRecord);
    const settled = yield* storage(() => store.readOperation(input.operationId));
    if (settled?.phase === "install-blocked")
      show({
        state: "waiting-for-quiet",
        operationId: input.operationId,
        reason: settled.reason ?? "The automatic update was withdrawn before it started.",
      });
  });
  const follow = gate
    .withPermits(1)(followOnce)
    .pipe(
      // Any cause: an interrupt inherited from shared work is one failed pass, not a shutdown.
      Effect.catchCause((cause) => {
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        const reason =
          error?.message ?? "The update check stopped unexpectedly. It will run again.";
        return Effect.sync(() => {
          if (followerView !== undefined)
            followerView = { ...followerView, state: "unavailable", reason };
        }).pipe(
          Effect.andThen(
            error === undefined
              ? Effect.logWarning("fleet update follower pass failed", { cause })
              : Effect.void,
          ),
        );
      }),
    );
  return FleetUpdates.of({
    status,
    inspectStatus,
    enroll: Effect.fn("FleetUpdates.enroll")((input) => gate.withPermits(1)(enroll(input))),
    stage: Effect.fn("FleetUpdates.stage")((input) => gate.withPermits(1)(stage(input))),
    retire: Effect.fn("FleetUpdates.retire")((input) => gate.withPermits(1)(retire(input))),
    activate: Effect.fn("FleetUpdates.activate")((input) => gate.withPermits(1)(activate(input))),
    leader,
    planDirective: Effect.fn("FleetUpdates.planDirective")((input) =>
      gate.withPermits(1)(planDirective(input)),
    ),
    releaseDirective: Effect.fn("FleetUpdates.releaseDirective")((input) =>
      gate.withPermits(1)(releaseDirective(input)),
    ),
    fenceDirective: Effect.fn("FleetUpdates.fenceDirective")((input) =>
      gate.withPermits(1)(fenceDirective(input)),
    ),
    follow,
  });
});

export const layer = Layer.effect(
  FleetUpdates,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const launcher = yield* ServiceLauncherClient;
    const environment = yield* ServerEnvironment;
    const updates = yield* JonesUpdates;
    const sourceRelation = yield* JonesSourceRelation;
    const serviceMode = config.mode !== "desktop";
    const wakeups = yield* Queue.sliding<void>(1);
    const quiet = yield* makeFleetQuietSignals;
    const follows = serviceMode && updates.fleetOperationsSupported;
    const fleet = yield* makeFleetUpdates({
      wakeups,
      environmentId: yield* environment.getEnvironmentId,
      serviceMode,
      store: createFleetHostStore(config.baseDir),
      updates,
      quiet,
      // A planned host update carries queued runs over to the next server.
      ...(follows ? { overnight: yield* makeOvernight({ quiet, queuesCarryOver: true }) } : {}),
      relation: sourceRelation.relation,
      ...(launcher.qualifiedOutcomes && launcher.reconcileUpdate !== undefined
        ? {
            resolveDispatch: (operationId: string) =>
              launcher.reconcileUpdate!(operationId).pipe(
                Effect.map(({ outcome }) => outcome),
                Effect.orElseSucceed(() => "unknown" as const),
              ),
          }
        : {}),
    });
    if (follows)
      yield* forkParked(
        fleet.follow.pipe(
          Effect.andThen(
            Queue.take(wakeups).pipe(
              Effect.timeoutOrElse({
                duration: FOLLOWER_PASS_INTERVAL,
                orElse: () => Effect.void,
              }),
            ),
          ),
          Effect.forever,
        ),
      );
    return fleet;
  }),
);
