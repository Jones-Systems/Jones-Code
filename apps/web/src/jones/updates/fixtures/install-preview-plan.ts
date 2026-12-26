import { randomUUID } from "../../../lib/utils";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type { FleetHostStatus } from "@t3tools/contracts/jones/fleet-updates";
import {
  type JonesInstallPlan,
  type JonesInstallPlanGrant,
  type JonesInstallPlanHostOperation,
  type JonesInstallPlanRequest,
  type JonesInstallPlanResult,
  type JonesInstallPlanState,
  JonesInstallPlan as PlanSchema,
  JonesInstallPlanState as PlanStateSchema,
} from "@t3tools/contracts/jones/installPlan";
import type {
  JonesOperationReceipt,
  JonesOperationStartInput,
} from "@t3tools/contracts/jones/jonesOperations";
import type {
  JonesUpdateDownloadProgress,
  JonesUpdateProgress,
  JonesUpdateState,
} from "@t3tools/contracts/jones/jonesUpdates";
import {
  applyEdit,
  deviceHasPriorInstallForLatestDownload,
  deviceHasRecoveryDuty,
  isPlanComplete,
  planHasLaptopRecoveryDuty,
  startPlan,
  validateDirectiveEvidence,
  validateOperationEvidence,
  validateReceipt,
  deviceState,
} from "@t3tools/client-runtime/jones/install-plan";
import { JonesOperationNotSentError } from "@t3tools/client-runtime/jones/updates";
import * as Schema from "effect/Schema";
import { createInstallStatusStore, type InstallStatusStore } from "../../installStatus/panelUi";
import type { InstallPlanServices } from "../../installStatus/services";

const FIXTURE_LAPTOP = EnvironmentId.make("install-fixture-laptop");
const decodePlanState = Schema.decodeUnknownSync(PlanStateSchema);
const decodeArchivedPlans = Schema.decodeUnknownSync(Schema.Array(PlanSchema));
export const FIXTURE_HOSTS = ["VPS", "Mini", "Test"].map((label) => ({
  label,
  environmentId: EnvironmentId.make(`install-fixture-${label.toLowerCase()}`),
}));
/** Joins the plan only in the step progress showcase, where it cannot be reached. */
const FIXTURE_SHOWCASE_HOST = {
  label: "Studio",
  environmentId: EnvironmentId.make("install-fixture-studio"),
};

const SHOWCASE_INSTALL_STEPS = [
  ["mark-threads", "Mark running threads"],
  ["verify-runtime", "Verify runtime"],
  ["startup-readiness", "Check startup readiness"],
  ["capture-continuity", "Capture continuity"],
  ["launcher-handoff", "Hand off to launcher"],
  ["restart", "Restart"],
  ["confirm-restart", "Confirm restart"],
] as const;
const SHOWCASE_DOWNLOAD_STEPS = [
  ["download", "Download build"],
  ["verify-stage", "Verify download"],
] as const;

/**
 * A synthetic progress record at one step. Finished steps take 20 seconds each and end when the
 * current step starts. `at` turns a millisecond offset before now into an ISO time.
 */
function showcaseProgress(input: {
  readonly kind: "install" | "download";
  readonly operationId: string;
  readonly stepIndex: number;
  readonly phase: JonesUpdateProgress["phase"];
  readonly stepAgoMs: number;
  readonly updatedAgoMs: number;
  /** When the host served this record, which is when the client heard it. */
  readonly reportedAgoMs: number;
  readonly at: (agoMs: number) => string;
  readonly error?: JonesUpdateProgress["error"];
}): JonesUpdateProgress {
  const catalog = input.kind === "install" ? SHOWCASE_INSTALL_STEPS : SHOWCASE_DOWNLOAD_STEPS;
  const finished = input.stepIndex - 1;
  const stepStarted = input.stepAgoMs;
  const [stepKey, stepLabel] = catalog[input.stepIndex - 1]!;
  return {
    schema: 1,
    kind: input.kind,
    operationId: input.operationId,
    phase: input.phase,
    stepIndex: input.stepIndex,
    stepCount: catalog.length,
    stepKey,
    stepLabel,
    stepStartedAt: input.at(stepStarted),
    startedAt: input.at(stepStarted + finished * 20_000),
    updatedAt: input.at(input.updatedAgoMs),
    reportedAt: input.at(input.reportedAgoMs),
    steps: catalog.map(([key, label], offset) => {
      const index = offset + 1;
      if (index > input.stepIndex) return { key, label };
      if (index === input.stepIndex)
        return {
          key,
          label,
          startedAt: input.at(stepStarted),
          ...(input.phase === "failed" ? { endedAt: input.at(input.updatedAgoMs) } : {}),
        };
      const ended = stepStarted + (finished - index) * 20_000;
      return { key, label, startedAt: input.at(ended + 20_000), endedAt: input.at(ended) };
    }),
    ...(input.error === undefined ? {} : { error: input.error }),
  };
}

/** Scripted receipts exercise renderer boundaries only; none proves a native or host effect. */
export function createScriptedInstallPlan(input: {
  readonly readDesktop: () => DesktopUpdateState;
  readonly publishDesktop: (state: DesktopUpdateState) => void;
  readonly record: (action: string, payload?: unknown) => void;
  readonly storageKey?: string;
  readonly now?: () => number;
  readonly store?: InstallStatusStore;
  readonly nextLaptopOutcome?: (action: "download" | "install") => "accept" | "reject" | "refuse";
  readonly confirmManualClosure?: (message: string) => Promise<boolean>;
  readonly recoveryHistory?: boolean;
  readonly laptopOptions?: boolean;
  readonly migrationLimit?: boolean;
}) {
  const now = input.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  const uuid = () => randomUUID();
  const store = input.store ?? createInstallStatusStore();
  const listeners = new Set<(state: JonesInstallPlanState) => void>();
  const receipts = new Map<string, JonesOperationReceipt>();
  const archived = new Map<string, JonesInstallPlan>();
  const cleanupTokens = new Map<string, string>();
  const permissions = new Map<EnvironmentId, boolean>();
  const hosts = new Map<EnvironmentId, JonesUpdateState>(
    FIXTURE_HOSTS.map((host) => [
      host.environmentId,
      {
        ...input.readDesktop().jones!,
        environmentId: host.environmentId,
        phase: "available" as const,
        capability: {
          check: true,
          download: true,
          install: true,
          exactSource: true,
          operations: 1 as const,
          boundAdmission: 1 as const,
        },
      },
    ]),
  );
  const fleets = new Map<EnvironmentId, FleetHostStatus>(
    FIXTURE_HOSTS.map((host) => [
      host.environmentId,
      {
        environmentId: host.environmentId,
        operationProtocol: 1,
        planDirectiveProtocol: 1,
        enrollment: null,
        operation: null,
        update: hosts.get(host.environmentId)!,
      },
    ]),
  );
  /** Showcase-only reachability: when each host was last heard, and whether it is fresh. */
  const reachability = new Map<
    EnvironmentId,
    { readonly heardAt: number; readonly freshness: "fresh" | "stale" }
  >();
  const showcaseHosts: (typeof FIXTURE_SHOWCASE_HOST)[] = [];
  let native: JonesInstallPlanState = {
    schema: 1,
    current: null,
    last: null,
    laptop: {
      environmentId: FIXTURE_LAPTOP,
      observedAt: iso(),
      activationBlocked: false,
      ...(input.migrationLimit ? { activeGeneration: "fixture-generation-1" } : {}),
    },
    view: { complete: false, autoInstall: 1 },
  };
  if (input.storageKey !== undefined) {
    const saved = sessionStorage.getItem(input.storageKey);
    if (saved !== null) {
      const data = JSON.parse(saved);
      native = decodePlanState(data);
      if (input.recoveryHistory && Array.isArray(data.archived))
        for (const plan of decodeArchivedPlans(data.archived)) archived.set(plan.planId, plan);
    }
    for (const device of [
      ...[...archived.values()].flatMap((plan) => plan.devices),
      ...(native.current?.devices ?? []),
    ]) {
      for (const operation of device.operations)
        if (operation.receipt !== undefined) receipts.set(operation.operationId, operation.receipt);
      const latest = device.operations.at(-1)?.receipt;
      if (latest !== undefined)
        hosts.set(device.environmentId, {
          ...hosts.get(device.environmentId)!,
          operation: latest,
          phase:
            latest.phase === "completed" && latest.action.kind !== "install"
              ? "staged"
              : latest.phase === "stop-requested"
                ? "downloading"
                : latest.phase === "held"
                  ? "blocked"
                  : "available",
          ...(latest.staged === undefined ? {} : { stagedHandle: latest.staged.stagedHandle }),
        });
    }
  }
  let durableState = "";
  const notify = () => {
    const history = [...archived.values()].reverse().flatMap((plan) => {
      const pendingLaptop = planHasLaptopRecoveryDuty(plan);
      const pendingDevices = plan.devices
        .filter(deviceHasRecoveryDuty)
        .map(({ environmentId, label }) => ({ environmentId, label }));
      return !pendingLaptop && pendingDevices.length === 0
        ? []
        : [
            {
              planId: plan.planId,
              revision: plan.revision,
              targetVersion: plan.target.version,
              closedAt: plan.dismissedAt ?? plan.supersededAt ?? plan.createdAt,
              pendingLaptop,
              pendingDevices,
            },
          ];
    });
    const nextState = JSON.stringify([native.current, native.last, [...archived.values()]]);
    native = {
      ...native,
      ...(input.recoveryHistory
        ? {
            documentRevision: (native.documentRevision ?? 0) + (nextState === durableState ? 0 : 1),
            recoveryHistory: history,
          }
        : {}),
      view: {
        ...native.view,
        complete: native.current !== null && isPlanComplete(native.current),
        boundAdmission: 1,
        autoInstall: 1,
        ...(input.laptopOptions ? { laptopAutoInstall: 1 } : {}),
        ...(input.migrationLimit ? { migrationLimit: 1 } : {}),
        ...(native.current === null ? {} : { cancelPlan: 1 }),
        ...(input.recoveryHistory ? { recoveryHistory: 1 } : {}),
      },
    };
    durableState = nextState;
    if (input.storageKey !== undefined)
      sessionStorage.setItem(
        input.storageKey,
        JSON.stringify(
          input.recoveryHistory ? { ...native, archived: [...archived.values()] } : native,
        ),
      );
    store.update({ native, desktop: input.readDesktop(), devices: devices() });
    for (const listener of listeners) listener(native);
  };
  const devices = () =>
    [...FIXTURE_HOSTS, ...showcaseHosts].map((host) => {
      const reach = reachability.get(host.environmentId);
      if (reach === undefined)
        return {
          ...host,
          observation: { state: hosts.get(host.environmentId)!, freshness: "fresh" as const },
          canOperate: permissions.get(host.environmentId) ?? true,
          fleetStatus: fleets.get(host.environmentId)!,
          lastObservedAt: iso(),
        };
      const { heardAt } = reach;
      return {
        ...host,
        observation: {
          state: hosts.get(host.environmentId)!,
          freshness: reach.freshness,
          heardAt,
          ...(reach.freshness === "stale"
            ? { message: "Update status is temporarily unavailable; retrying." }
            : {}),
        },
        canOperate: permissions.get(host.environmentId) ?? true,
        fleetStatus: fleets.get(host.environmentId)!,
        lastObservedAt: new Date(heardAt).toISOString(),
      };
    });
  const result = (
    extras: Omit<Partial<JonesInstallPlanResult>, "state"> = {},
  ): JonesInstallPlanResult => ({ state: native, ...extras });
  const refuse = (code: NonNullable<JonesInstallPlanResult["refused"]>["code"], message: string) =>
    result({ refused: { code, message } });
  const revise = (plan: NonNullable<JonesInstallPlanState["current"]>) => {
    const revised = { ...plan, revision: plan.revision + 1 };
    if (archived.has(plan.planId)) {
      archived.set(plan.planId, revised);
      if (native.last?.planId === plan.planId) native = { ...native, last: revised };
    } else native = { ...native, current: revised };
    notify();
  };
  const close = (plan: JonesInstallPlan) => {
    const last = { ...plan, revision: plan.revision + 1, dismissedAt: iso() };
    if (input.recoveryHistory) archived.set(plan.planId, last);
    native = { ...native, current: null, last, view: { complete: false } };
    notify();
  };
  function laptopChanged() {
    const desktop = input.readDesktop();
    const jones = desktop.jones;
    if (jones === undefined) return;
    native = {
      ...native,
      laptop: {
        environmentId: FIXTURE_LAPTOP,
        observedAt: iso(),
        activationBlocked: jones.phase === "preparing" || jones.phase === "installing",
        activeVersion: desktop.currentVersion,
        ...(input.migrationLimit ? { activeGeneration: "fixture-generation-1" } : {}),
        ...(jones.installedSource === undefined
          ? {}
          : { activeSource: jones.installedSource.sha, activeTree: jones.installedSource.tree }),
        ...(jones.phase === "committed"
          ? {
              committedTransactionId: "fixture-native-commit",
              activeGeneration: "fixture-generation-2",
            }
          : {}),
      },
    };
    const plan = native.current;
    if (plan !== null) {
      const previous = plan.laptop.operations.at(-1);
      const status =
        jones.phase === "staged"
          ? "completed"
          : jones.phase === "committed"
            ? "committed"
            : jones.phase === "rolled-back"
              ? "rolled-back"
              : undefined;
      const gate =
        jones.phase === "committed" && jones.installedSource?.sha === plan.target.sourceSha
          ? {
              openedAt: iso(),
              basis: "plan-install" as const,
              transactionId: "fixture-native-commit",
              activeGeneration: "fixture-generation-2",
              activeSource: plan.target.sourceSha,
              activeTree: plan.target.sourceTree,
            }
          : plan.laptop.gate;
      native = {
        ...native,
        current: {
          ...plan,
          revision: plan.revision + 1,
          laptop: {
            ...plan.laptop,
            ...(gate === undefined ? {} : { gate }),
            operations:
              previous !== undefined && status !== undefined
                ? [
                    ...plan.laptop.operations.slice(0, -1),
                    { ...previous, result: { status, at: iso() } },
                  ]
                : plan.laptop.operations,
          },
        },
      };
    }
    notify();
  }
  async function laptop(
    action: "download" | "install" | "stop",
    review?: import("@t3tools/contracts/jones/installPlan").JonesInstallPlanReview,
    expectedOperationId?: string,
  ) {
    const plan = native.current;
    if (plan === null) return refuse("plan-mismatch", "No current fixture plan.");
    const desktop = input.readDesktop();
    if (
      action === "install" &&
      (review === undefined ||
        review.stagedHandle !== desktop.jones?.stagedHandle ||
        review.targetSource !== plan.target.sourceSha)
    )
      return refuse("invalid-evidence", "Fixture install requires the reviewed stage.");
    const outcome = action === "stop" ? "accept" : (input.nextLaptopOutcome?.(action) ?? "accept");
    const download = plan.laptop.operations.findLast((o) => o.step === "download");
    if (
      action === "stop" &&
      (download === undefined ||
        (expectedOperationId !== undefined && expectedOperationId !== download.operationId) ||
        download.result?.status !== "running")
    )
      return refuse("outstanding-operation", "The fixture Laptop download is no longer running.");
    const op = {
      operationId: uuid(),
      step: action,
      requestedAt: iso(),
      ...(review === undefined ? {} : { review }),
      ...(action === "stop" ? { of: download!.operationId } : {}),
      result: {
        status: action === "stop" ? ("stop-requested" as const) : ("running" as const),
        at: iso(),
      },
    };
    revise({
      ...plan,
      laptop: {
        ...plan.laptop,
        ...(action === "install" && input.laptopOptions ? { autoInstall: false } : {}),
        operations: [...plan.laptop.operations, op],
      },
    });
    input.record(`fixture-laptop-${action}`, {
      planId: plan.planId,
      operationId: op.operationId,
      fixtureOnly: true,
    });
    if (outcome !== "accept") {
      const message = `Synthetic ${action} ${outcome === "reject" ? "transport failure; native outcome not confirmed" : "refused"}.`;
      revise({
        ...native.current!,
        laptop: {
          ...native.current!.laptop,
          operations: native.current!.laptop.operations.map((entry) =>
            entry.operationId === op.operationId
              ? {
                  ...entry,
                  result: { status: outcome === "reject" ? "held" : "refused", at: iso(), message },
                }
              : entry,
          ),
        },
      });
      input.publishDesktop({
        ...desktop,
        status: "error",
        message,
        errorContext: action === "stop" ? "download" : action,
        jones: { ...desktop.jones!, phase: "blocked", message },
      });
      return result();
    }
    input.publishDesktop({
      ...desktop,
      status: action === "download" ? "downloading" : desktop.status,
      downloadPercent: null,
      jones: {
        ...desktop.jones!,
        phase:
          action === "install"
            ? "preparing"
            : action === "download"
              ? "downloading"
              : desktop.jones!.phase,
      },
    });
    return result();
  }
  async function request(request: JonesInstallPlanRequest): Promise<JonesInstallPlanResult> {
    input.record("fixture-installPlan", request);
    if (request.type === "read") return result();
    if (request.type === "set-migration-limit") {
      if (
        !input.migrationLimit ||
        native.current ||
        request.expectedGeneration !== native.laptop.activeGeneration
      )
        return refuse("unsupported", "Only preview limits are scripted.");
      native = {
        ...native,
        view: {
          ...native.view,
          pendingMigration: {
            target: request.target,
            environmentId: request.environmentId,
            generation: request.expectedGeneration,
            migrationSeconds: request.migrationSeconds,
          },
        },
      };
      notify();
      return result();
    }
    if (request.type === "read-history") {
      const historyPlan =
        archived.get(request.planId) ??
        (native.last?.planId === request.planId ? native.last : undefined);
      return input.recoveryHistory && historyPlan !== undefined
        ? result({ historyPlan })
        : refuse("plan-mismatch", "This closed fixture plan is unavailable.");
    }
    if (request.type === "recovery-preflight" || request.type === "reconcile-orphan")
      return refuse("unsupported", "Fixture recovery capability is not advertised.");
    if (request.type === "publication")
      return result({
        publication: {
          kind: "withheld",
          code: "plan-managed",
          message: "Fixture never publishes a plan target.",
        },
      });
    if (request.type === "start") {
      if (input.recoveryHistory && [...archived.values()].some(planHasLaptopRecoveryDuty))
        return refuse(
          "outstanding-operation",
          "An earlier Laptop operation still needs verification.",
        );
      if (
        input.recoveryHistory &&
        request.select.some((selection) =>
          [...archived.values()].some((plan) =>
            plan.devices.some(
              (d) => d.environmentId === selection.environmentId && deviceHasRecoveryDuty(d),
            ),
          ),
        )
      ) {
        return refuse(
          "outstanding-operation",
          "An earlier operation on this fixture device needs recovery.",
        );
      }
      if (native.current !== null && native.current.laptop.operations.length > 0)
        return refuse("plan-active", "Finish the current plan first.");
      if (request.laptop === undefined && native.laptop.activeSource !== request.target.sourceSha)
        return refuse(
          "laptop-action-required",
          "Start with Download on Laptop; review staged installation from Install status.",
        );
      const started = startPlan({
        planId: uuid(),
        origin: request.origin,
        target: request.target,
        from: { version: input.readDesktop().currentVersion },
        laptopEnvironmentId: FIXTURE_LAPTOP,
        select: request.select,
        now: iso(),
      });
      const { pendingMigration, ...view } = native.view;
      const migrationSeconds =
        request.laptop?.migrationSeconds ??
        (pendingMigration &&
        pendingMigration.environmentId === native.laptop.environmentId &&
        pendingMigration.generation === native.laptop.activeGeneration &&
        pendingMigration.target.laptopArtifactId === request.target.laptopArtifactId &&
        pendingMigration.target.version === request.target.version &&
        pendingMigration.target.sourceTree === request.target.sourceTree &&
        pendingMigration.target.sourceSha === request.target.sourceSha
          ? pendingMigration.migrationSeconds
          : undefined);
      native = {
        ...native,
        view,
        last: native.current ?? native.last,
        current:
          input.laptopOptions && request.laptop !== undefined
            ? {
                ...started,
                laptop: {
                  ...started.laptop,
                  autoInstall: request.laptop.autoInstall === true,
                  ...(migrationSeconds === undefined
                    ? { extendedMigration: request.laptop.extendedMigration === true }
                    : { migrationSeconds }),
                },
              }
            : started,
      };
      notify();
      return request.laptop === undefined
        ? result()
        : laptop(request.laptop.action, request.laptop.review);
    }
    const historical =
      request.type === "report" || request.type === "claim"
        ? archived.get(request.planId)
        : undefined;
    const plan = historical ?? native.current;
    if (plan === null || plan.planId !== request.planId)
      return refuse("plan-mismatch", "The fixture plan changed.");
    if (
      (request.type === "claim" || request.type === "laptop") &&
      (historical !== undefined || request.expectedRevision !== undefined) &&
      request.expectedRevision !== plan.revision
    )
      return refuse("stale-revision", "The exact fixture attempt changed.");
    if (request.type === "edit") {
      const edit = applyEdit(plan, request, iso());
      if (edit.refused !== undefined)
        return refuse(edit.refused, "The plan changed during Edit. Review the current rows.");
      const current =
        input.laptopOptions && request.laptop
          ? {
              ...edit.plan,
              revision: plan.revision + 1,
              laptop: { ...edit.plan.laptop, ...request.laptop },
            }
          : edit.plan;
      native = { ...native, current };
      notify();
      return result({ applied: edit.applied });
    }
    if (request.type === "cancel-plan") {
      if (request.expectedRevision !== plan.revision)
        return refuse("stale-revision", "The plan changed before cancelling.");
      close({
        ...plan,
        cancelled: true,
        ...(input.recoveryHistory ? { cancelledFromRevision: request.expectedRevision } : {}),
      });
      return result();
    }
    if (request.type === "dismiss") {
      if (request.expectedRevision !== plan.revision)
        return refuse("stale-revision", "The plan changed before Done.");
      if (!isPlanComplete(plan))
        return refuse("not-complete", "The whole chosen plan has not finished.");
      close(plan);
      return result();
    }
    if (request.type === "close-after-manual-install") {
      if (request.expectedRevision !== plan.revision)
        return refuse("stale-revision", "The plan changed before closing.");
      if (!native.view.manualClose)
        return refuse("invalid-evidence", "The fixture has no proof of manual installation.");
      close({ ...plan, manualClosure: { ...native.view.manualClose, devices: request.devices } });
      return result();
    }
    if (request.type === "laptop")
      return request.action === "preflight" || request.action === "abandon-stage"
        ? refuse("unsupported", "Fixture recovery capability is not advertised.")
        : laptop(request.action, request.review, request.operationId);
    const device = plan.devices.find((d) => d.environmentId === request.environmentId);
    if (device === undefined || device.membership !== "selected")
      return refuse("not-selectable", "The fixture device is not selected.");
    if (request.type === "end") {
      if (request.expectedRevision !== plan.revision)
        return refuse("stale-revision", "The plan changed.");
      if (deviceState(plan, device, now()) !== "staged")
        return refuse("outstanding-operation", "Only a retained stage can end.");
      revise({
        ...plan,
        devices: plan.devices.map((d) => (d === device ? { ...d, ended: { at: iso() } } : d)),
      });
      return result();
    }
    if (request.type === "report") {
      const op = device.operations.find((o) => o.operationId === request.operationId);
      const evidence = request.evidence;
      const replace = (next: JonesInstallPlanHostOperation) =>
        revise({
          ...plan,
          devices: plan.devices.map((d) =>
            d === device ? { ...d, operations: d.operations.map((o) => (o === op ? next : o)) } : d,
          ),
        });
      if (
        op?.request.kind === "plan-directive" &&
        evidence.kind === "directive" &&
        validateDirectiveEvidence(op.request.input, evidence.status) &&
        evidence.status.follower?.planDirective !== undefined
      ) {
        if (op.directive === undefined)
          replace({
            ...op,
            directive: {
              kind: "applied",
              observedAt: iso(),
              directive: evidence.status.follower.planDirective,
            },
          });
        return result();
      }
      if (evidence.kind !== "receipt")
        return refuse("invalid-evidence", "Fixture setup evidence did not match.");
      const receipt = evidence.receipt;
      if (
        op?.request.kind !== "operation-start" ||
        !validateOperationEvidence(op.request.input, receipt, evidence) ||
        (op.receipt !== undefined && !validateReceipt(op.receipt, receipt, evidence))
      )
        return refuse("invalid-evidence", "Receipt binding failed.");
      if (op.receipt !== undefined && JSON.stringify(op.receipt) === JSON.stringify(receipt))
        return result();
      replace({ ...op, receipt });
      return result();
    }
    if (request.type !== "claim")
      return refuse("unsupported", "The fixture has no recovery script for this operation.");
    const lease = {
      claimant: request.claimant,
      reservedAt: iso(),
      leaseUntil: new Date(now() + 120_000).toISOString(),
    };
    if (request.step === "stop" || request.step === "fence") {
      const op = device.operations.find((o) => o.operationId === request.operationId);
      if (op?.request.kind !== "operation-start")
        return refuse("outstanding-operation", "No bound operation.");
      if (
        request.step === "stop" &&
        (!request.explicit ||
          op.step !== "download" ||
          op.receipt === undefined ||
          !["accepted", "running", "stop-requested"].includes(op.receipt.phase))
      )
        return refuse("outstanding-operation", "Download cannot be stopped in this phase.");
      if (
        request.step === "fence" &&
        (op.receipt !== undefined ||
          Date.parse(op.lease.leaseUntil) > now() ||
          (historical !== undefined && !request.explicit))
      )
        return refuse("outstanding-operation", "Only the exact expired reservation can be fenced.");
      const stopId = request.step === "stop" ? (op.stop?.stopId ?? uuid()) : undefined;
      const reserved =
        stopId === undefined ? { ...op, fence: { lease } } : { ...op, stop: { stopId, lease } };
      revise({
        ...plan,
        devices: plan.devices.map((d) =>
          d === device
            ? { ...d, operations: d.operations.map((o) => (o === op ? reserved : o)) }
            : d,
        ),
      });
      const grant: JonesInstallPlanGrant = {
        planId: plan.planId,
        environmentId: device.environmentId,
        operationId: op.operationId,
        step: request.step,
        leaseUntil: lease.leaseUntil,
        request:
          stopId !== undefined
            ? {
                kind: "operation-stop",
                input: {
                  operationId: op.operationId,
                  stopId,
                  environmentId: device.environmentId,
                },
              }
            : { kind: "operation-fence", input: op.request.input },
      };
      return result({ grant });
    }
    if (historical !== undefined)
      return refuse("plan-mismatch", "This closed fixture plan cannot issue new work.");
    if (plan.laptop.gate === undefined || plan.laptop.gateClosed !== undefined)
      return refuse("gate-closed", "Laptop is not verified.");
    if (request.step !== "download" && request.step !== "install")
      return refuse("unsupported", "Fixture directive is not advertised.");
    const latest = device.operations.at(-1);
    if (
      latest !== undefined &&
      latest.receipt === undefined &&
      latest.lease.claimant === request.claimant &&
      latest.request.kind === "operation-start"
    )
      return result({
        grant: {
          planId: plan.planId,
          environmentId: device.environmentId,
          operationId: latest.operationId,
          step: request.step,
          leaseUntil: latest.lease.leaseUntil,
          request: latest.request,
        },
      });
    if (
      latest !== undefined &&
      ["accepted", "running", "stop-requested", "held", "handed-off", "adopting"].includes(
        latest.receipt?.phase ?? "held",
      )
    )
      return refuse("outstanding-operation", "An operation is outstanding.");
    if (request.action === undefined || request.expectedInstalledSource === undefined)
      return refuse("invalid-evidence", "A bound action is required.");
    if (
      request.step === "install" &&
      !request.explicit &&
      device.autoInstall === true &&
      deviceHasPriorInstallForLatestDownload(device)
    )
      return refuse(
        "outstanding-operation",
        "Another install requires an explicit retry after a proved terminal result.",
      );
    if (
      request.step === "install" &&
      ((!request.explicit && device.autoInstall !== true) || request.review === undefined)
    )
      return refuse("invalid-evidence", "Every install needs review.");
    let admission: JonesOperationStartInput["admission"];
    if (request.boundAdmission === 1) {
      if (device.route === "operations") admission = { kind: "ordinary" };
      else {
        const directive = device.operations.findLast(
          (op) => op.directive?.kind === "applied",
        )?.directive;
        if (directive?.kind !== "applied" || device.enrollmentId === undefined)
          return refuse(
            "directive-required",
            "The fixture needs the exact applied setup directive.",
          );
        admission = {
          kind: "follower",
          enrollmentId: device.enrollmentId,
          directiveId: directive.directive.directiveId,
          targetSource: plan.target.sourceSha,
          targetTree: plan.target.sourceTree,
        };
      }
    }
    const operationId = uuid();
    const start: JonesOperationStartInput = {
      operationId,
      environmentId: device.environmentId,
      expectedInstalledSource: request.expectedInstalledSource,
      action: request.action,
      correlation: { planId: plan.planId, deviceKey: device.environmentId },
      ...(admission === undefined ? {} : { admission }),
    };
    const op = {
      operationId,
      step: request.step,
      request: { kind: "operation-start" as const, input: start },
      lease,
      ...(request.review === undefined ? {} : { review: request.review }),
    };
    revise({
      ...plan,
      devices: plan.devices.map((d) =>
        d === device ? { ...d, operations: [...d.operations, op] } : d,
      ),
    });
    return result({
      grant: {
        planId: plan.planId,
        environmentId: device.environmentId,
        operationId,
        step: request.step,
        leaseUntil: lease.leaseUntil,
        request: op.request,
      },
    });
  }
  const publishReceipt = (receipt: JonesOperationReceipt) => {
    receipts.set(receipt.operationId, receipt);
    const old = hosts.get(receipt.environmentId)!;
    const planId = receipt.correlation?.planId;
    const plan =
      native.current?.planId === planId
        ? native.current
        : planId === undefined
          ? undefined
          : archived.get(planId);
    const committed = receipt.phase === "completed" && receipt.action.kind === "install";
    hosts.set(receipt.environmentId, {
      ...old,
      operation: receipt,
      phase:
        receipt.phase === "stop-requested" || receipt.phase === "running"
          ? "downloading"
          : receipt.phase === "held"
            ? "blocked"
            : receipt.phase === "completed" && !committed
              ? "staged"
              : committed
                ? "committed"
                : "available",
      ...(receipt.staged === undefined ? {} : { stagedHandle: receipt.staged.stagedHandle }),
      ...(plan?.target === undefined || old.provenance === undefined
        ? {}
        : {
            provenance: {
              ...old.provenance,
              sourceSha: plan.target.sourceSha,
              sourceTree: plan.target.sourceTree,
              version: plan.target.version,
            },
          }),
      ...(committed && plan?.target !== undefined
        ? {
            currentVersion: plan.target.version,
            installedSource: {
              repository: "Jones-Systems/Jones-Code",
              sha: plan.target.sourceSha,
              tree: plan.target.sourceTree,
            },
          }
        : {}),
    });
    store.update({ devices: devices() });
    input.record("fixture-target-receipt", { ...receipt, fixtureOnly: true });
  };
  const services = (bridge: InstallPlanServices["bridge"]): InstallPlanServices => ({
    bridge,
    devices,
    readStatus: async (environmentId) => {
      input.record("fixture-host-status-read", { environmentId });
      return reachability.get(environmentId)?.freshness === "stale"
        ? null
        : (hosts.get(environmentId) ?? null);
    },
    observe: async (id) => {
      const d = devices().find((d) => d.environmentId === id);
      if (d === undefined) throw new Error("Unknown fixture host.");
      return d;
    },
    legacy: async () => {
      throw new Error("Fixture host effects require operations.");
    },
    operation: async (id, command) => {
      if (
        (command.action === "operationStart" || command.action === "operationFence") &&
        command.beforeSend !== undefined &&
        !(await command.beforeSend())
      )
        throw new JonesOperationNotSentError({});
      input.record(`fixture-host-${command.action}`, { environmentId: id, input: command.input });
      if (command.action === "operationRead") {
        if (reachability.get(id)?.freshness === "stale")
          throw new Error("Synthetic host is offline.");
        const inspected = command.input.inspectCleanup;
        const held = inspected === undefined ? undefined : receipts.get(inspected);
        const recoveryToken =
          input.recoveryHistory &&
          held?.environmentId === id &&
          held.phase === "held" &&
          held.code === "cleanup-unconfirmed" &&
          held.jobId !== undefined
            ? (cleanupTokens.get(held.operationId) ?? uuid())
            : undefined;
        if (recoveryToken !== undefined && inspected !== undefined)
          cleanupTokens.set(inspected, recoveryToken);
        return {
          ...(recoveryToken === undefined || inspected === undefined
            ? {}
            : {
                cleanupInspection: {
                  operationId: inspected,
                  status: "eligible" as const,
                  recoveryToken,
                },
              }),
          receipts: command.input.operationIds.map((operationId) => ({
            operationId,
            receipt: receipts.get(operationId) ?? null,
          })),
        };
      }
      if (command.action === "recoverCleanup") {
        const { operationId, jobId, recoveryToken } = command.input;
        const held = receipts.get(operationId);
        if (
          !input.recoveryHistory ||
          held?.environmentId !== id ||
          held.jobId !== jobId ||
          held.phase !== "held" ||
          held.code !== "cleanup-unconfirmed" ||
          cleanupTokens.get(operationId) !== recoveryToken
        )
          return { recoveredCleanup: null };
        cleanupTokens.delete(operationId);
        const released = {
          ...held,
          phase: "interrupted" as const,
          code: "cleanup-recovered" as const,
          updatedAt: iso(),
          message: "Synthetic cleanup hold released.",
        };
        publishReceipt(released);
        return { recoveredCleanup: released };
      }
      if (command.action === "abandonStage")
        return { receipt: null, reason: "Fixture has no owned stage." };
      if (command.action === "recoveryPreflight")
        throw new Error("Fixture recovery is unsupported.");
      const previous = receipts.get(command.input.operationId);
      if (previous !== undefined) return previous;
      // One clock read: the receipt validator rejects acceptedAt later than updatedAt, which two
      // separate reads allow whenever the clock ticks between them.
      const receivedAt = iso();
      const receipt: JonesOperationReceipt = {
        protocol: 1,
        ...command.input,
        phase: command.action === "operationFence" ? "fenced" : "running",
        updatedAt: receivedAt,
        ...(command.action === "operationFence" ? {} : { acceptedAt: receivedAt, jobId: uuid() }),
      };
      publishReceipt(receipt);
      return receipt;
    },
    stop: async (id, command) => {
      input.record("fixture-host-operationStop", { environmentId: id, input: command.input });
      const receipt = receipts.get(command.input.operationId);
      if (receipt === undefined) throw new Error("No fixture operation was accepted.");
      const next: JonesOperationReceipt = {
        ...receipt,
        phase: "stop-requested",
        updatedAt: iso(),
        stop: { stopId: command.input.stopId, requestedAt: iso() },
      };
      publishReceipt(next);
      return next;
    },
    host: async (id) => fleets.get(id)!,
    confirm: async (message) => {
      input.record("fixture-review", { message });
      if (native.view.manualClose !== undefined && input.confirmManualClosure !== undefined)
        return input.confirmManualClosure(message);
      return true;
    },
    chooseRecovery: async () => null,
    now,
  });
  const settleHost = async (
    label: string,
    phase: "staged" | "committed" | "stopped" | "held",
    heldCode: "unreaped" | "cleanup-unconfirmed" = "unreaped",
  ) => {
    const device = native.current?.devices.find((d) => d.label === label);
    const op = device?.operations.at(-1);
    if (device === undefined || op === undefined || op.request.kind !== "operation-start")
      throw new Error("No matching fixture host operation.");
    const previous = receipts.get(op.operationId);
    if (previous === undefined) throw new Error("No accepted fixture operation.");
    const receipt: JonesOperationReceipt = {
      ...previous,
      phase: phase === "staged" || phase === "committed" ? "completed" : phase,
      updatedAt: iso(),
      ...(phase === "staged"
        ? {
            staged: {
              stagedHandle: `fixture-stage-${label}`,
              sourceSha: native.current!.target.sourceSha,
              sourceTree: native.current!.target.sourceTree,
              artifactId: 9001,
              version: native.current!.target.version,
            },
          }
        : {}),
      ...(phase === "committed"
        ? {
            updateId: op.operationId,
            outcome: {
              status: "committed",
              fromVersion:
                hosts.get(device.environmentId)!.currentVersion ??
                input.readDesktop().currentVersion,
              targetVersion: native.current!.target.version,
            },
          }
        : {}),
      ...(phase === "held"
        ? { code: heldCode, message: "Synthetic cleanup is unproved. No new work starts." }
        : {}),
      ...(phase === "stopped" && previous.stop !== undefined
        ? { stop: { ...previous.stop, result: "stopped" } }
        : {}),
    };
    publishReceipt(receipt);
    await request({
      type: "report",
      planId: native.current!.planId,
      environmentId: device.environmentId,
      operationId: op.operationId,
      evidence: { kind: "receipt", receipt },
    });
  };
  const settleLaptopStop = (held = false) => {
    const plan = native.current;
    if (plan === null) throw new Error("No fixture plan.");
    revise({
      ...plan,
      laptop: {
        ...plan.laptop,
        operations: plan.laptop.operations.map((op) =>
          op.result?.status === "running" || op.result?.status === "stop-requested"
            ? {
                ...op,
                result: {
                  status: held ? "held" : "stopped",
                  at: iso(),
                  ...(held && op.step === "install" ? { code: "native-unconfirmed" } : {}),
                },
              }
            : op,
        ),
      },
    });
    const desktop = input.readDesktop();
    input.publishDesktop({
      ...desktop,
      status: held ? "error" : "available",
      downloadPercent: null,
      jones: { ...desktop.jones!, phase: held ? "blocked" : "available" },
    });
  };
  const setSupported = (label: string, supported: boolean) => {
    const id = FIXTURE_HOSTS.find((h) => h.label === label)?.environmentId;
    if (id === undefined) throw new Error("Unknown fixture host.");
    const host = hosts.get(id)!;
    hosts.set(id, {
      ...host,
      capability: {
        check: true,
        download: true,
        install: true,
        exactSource: true,
        ...(supported ? { operations: 1 as const } : {}),
      },
    });
    notify();
  };
  /**
   * Replace the plan with a verified Laptop and four hosts mid-flight: VPS preparing an install,
   * Mini failed at a step, Test stalled mid-download, and Studio unreachable. Synthetic only.
   */
  const showcaseStepProgress = (showUnconfirmedLauncher = false) => {
    const desktop = input.readDesktop();
    const provenance = desktop.jones?.provenance;
    if (provenance === undefined) throw new Error("The showcase needs a Laptop target build.");
    const at = (agoMs: number) => new Date(now() - agoMs).toISOString();
    if (!showcaseHosts.includes(FIXTURE_SHOWCASE_HOST)) {
      showcaseHosts.push(FIXTURE_SHOWCASE_HOST);
      const template = hosts.get(FIXTURE_HOSTS[0]!.environmentId)!;
      hosts.set(FIXTURE_SHOWCASE_HOST.environmentId, {
        ...template,
        environmentId: FIXTURE_SHOWCASE_HOST.environmentId,
      });
      fleets.set(FIXTURE_SHOWCASE_HOST.environmentId, {
        ...fleets.get(FIXTURE_HOSTS[0]!.environmentId)!,
        environmentId: FIXTURE_SHOWCASE_HOST.environmentId,
        update: hosts.get(FIXTURE_SHOWCASE_HOST.environmentId)!,
      });
    }
    const target = {
      repository: "Jones-Systems/Jones-Code" as const,
      sourceSha: provenance.sourceSha,
      sourceTree: provenance.sourceTree,
      version: provenance.version ?? desktop.availableVersion ?? "fixture",
    };
    const all = [...FIXTURE_HOSTS, FIXTURE_SHOWCASE_HOST];
    const plan = startPlan({
      planId: uuid(),
      origin: "update-button",
      target,
      from: { version: desktop.currentVersion },
      laptopEnvironmentId: FIXTURE_LAPTOP,
      select: all.map(({ environmentId, label }) => ({
        environmentId,
        label,
        route: "operations" as const,
      })),
      now: at(30 * 60_000),
    });
    const byLabel = (label: string) => all.find((host) => host.label === label)!;
    const scenarios = [
      {
        host: byLabel("VPS"),
        step: "install" as const,
        phase: "running" as const,
        progress: { kind: "install" as const, stepIndex: 3, phase: "prep" as const },
        stepAgoMs: 102_000,
        updatedAgoMs: 8_000,
        reach: { heardAgoMs: 5_000, freshness: "fresh" as const },
      },
      {
        host: byLabel("Mini"),
        step: "install" as const,
        phase: "failed" as const,
        progress: { kind: "install" as const, stepIndex: 3, phase: "failed" as const },
        stepAgoMs: 9 * 60_000,
        updatedAgoMs: 8 * 60_000,
        reach: { heardAgoMs: 20_000, freshness: "fresh" as const },
        error: {
          code: "startup-not-ready",
          message: "The new build did not report ready within 60 seconds. Nothing was installed.",
        },
      },
      {
        host: byLabel("Test"),
        step: "download" as const,
        phase: "running" as const,
        progress: { kind: "download" as const, stepIndex: 1, phase: "download" as const },
        stepAgoMs: 7 * 60_000,
        updatedAgoMs: 4 * 60_000,
        reach: { heardAgoMs: 12_000, freshness: "fresh" as const },
      },
      {
        host: byLabel("Studio"),
        step: "install" as const,
        phase: "running" as const,
        progress: { kind: "install" as const, stepIndex: 4, phase: "prep" as const },
        stepAgoMs: 19 * 60_000,
        updatedAgoMs: 18 * 60_000,
        reach: { heardAgoMs: 18 * 60_000, freshness: "stale" as const },
      },
    ];
    const devicesWithWork = plan.devices.map((device) => {
      const scenario = scenarios.find((s) => s.host.environmentId === device.environmentId)!;
      const unconfirmed = showUnconfirmedLauncher && device.label === "VPS";
      const progressError = unconfirmed
        ? {
            code: "outcome-unavailable",
            message: "The launcher reported no outcome for this install.",
          }
        : scenario.error;
      const operationId = uuid();
      const start: JonesOperationStartInput = {
        operationId,
        environmentId: device.environmentId,
        expectedInstalledSource: desktop.jones!.installedSource?.sha ?? "b".repeat(40),
        action:
          scenario.step === "install"
            ? {
                kind: "install",
                stagedHandle: `fixture-stage-${device.label}`,
                currentVersion: desktop.currentVersion,
                targetSource: target.sourceSha,
              }
            : { kind: "download-exact", targetSource: target.sourceSha },
        correlation: { planId: plan.planId, deviceKey: device.environmentId },
      };
      const receipt: JonesOperationReceipt = {
        protocol: 1,
        ...start,
        phase: scenario.phase,
        acceptedAt: at(scenario.stepAgoMs + 60_000),
        jobId: uuid(),
        updatedAt: at(scenario.updatedAgoMs),
        ...(scenario.error === undefined
          ? {}
          : { code: scenario.error.code, message: scenario.error.message }),
      };
      receipts.set(operationId, receipt);
      hosts.set(device.environmentId, {
        ...hosts.get(device.environmentId)!,
        operation: receipt,
        phase:
          scenario.phase === "failed" || unconfirmed
            ? "error"
            : scenario.step === "install"
              ? "preparing"
              : "downloading",
        ...(unconfirmed
          ? {
              currentVersion: target.version,
              installedSource: {
                repository: target.repository,
                sha: target.sourceSha,
                tree: target.sourceTree,
              },
              capability: { check: true, download: false, install: false, operationReceipts: 1 },
            }
          : {}),
        progress: showcaseProgress({
          ...scenario.progress,
          ...(unconfirmed ? { phase: "failed", stepIndex: 5 } : {}),
          operationId,
          stepAgoMs: scenario.stepAgoMs,
          updatedAgoMs: scenario.updatedAgoMs,
          reportedAgoMs: scenario.reach.heardAgoMs,
          at,
          ...(progressError === undefined ? {} : { error: progressError }),
        }),
      });
      reachability.set(device.environmentId, {
        heardAt: now() - scenario.reach.heardAgoMs,
        freshness: scenario.reach.freshness,
      });
      return {
        ...device,
        operations: [
          {
            operationId,
            step: scenario.step,
            request: { kind: "operation-start" as const, input: start },
            lease: { claimant: "fixture-showcase", reservedAt: at(0), leaseUntil: at(-120_000) },
            receipt,
          },
        ],
      };
    });
    native = {
      ...native,
      current: {
        ...plan,
        laptop: {
          ...plan.laptop,
          gate: {
            openedAt: at(25 * 60_000),
            basis: "plan-install",
            transactionId: "fixture-native-commit",
            activeGeneration: "fixture-generation-2",
            activeSource: target.sourceSha,
            activeTree: target.sourceTree,
          },
        },
        devices: devicesWithWork,
      },
    };
    notify();
    store.update({
      pollHealth: {
        ...store.get().pollHealth,
        [FIXTURE_SHOWCASE_HOST.environmentId]: { failures: 3, lastSuccessAt: now() - 18 * 60_000 },
      },
    });
  };
  /** Current source evidence alongside interrupted, staged, cached and held attempts. */
  const showcaseSourceProof = () => {
    showcaseStepProgress();
    const plan = native.current!;
    const at = (agoMs: number) => new Date(now() - agoMs).toISOString();
    const phases = ["interrupted", "completed", "interrupted", "held"] as const;
    const devicesWithProof = plan.devices.map((device, index) => {
      const operationId = uuid();
      const phase = phases[index]!;
      const action = { kind: "download-exact" as const, targetSource: plan.target.sourceSha };
      const staged =
        phase === "completed"
          ? {
              stagedHandle: `fixture-proof-${index}`,
              sourceSha: plan.target.sourceSha,
              sourceTree: plan.target.sourceTree,
              artifactId: 9001,
            }
          : undefined;
      const receipt: JonesOperationReceipt = {
        protocol: 1,
        operationId,
        environmentId: device.environmentId,
        action,
        expectedInstalledSource: "b".repeat(40),
        correlation: { planId: plan.planId, deviceKey: device.environmentId },
        phase,
        acceptedAt: at(600_000),
        updatedAt: at(300_000),
        jobId: operationId,
        ...(staged === undefined ? {} : { staged }),
        ...(phase === "held"
          ? { code: "cleanup-unconfirmed" }
          : phase === "interrupted"
            ? { code: "cleanup-recovered" }
            : {}),
      };
      receipts.set(operationId, receipt);
      const host = hosts.get(device.environmentId)!;
      hosts.set(device.environmentId, {
        ...host,
        phase: staged === undefined ? "available" : "staged",
        operation: receipt,
        installedSource: {
          repository: plan.target.repository,
          sha: plan.target.sourceSha,
          tree: plan.target.sourceTree,
        },
        ...(staged === undefined ? {} : { stagedHandle: staged.stagedHandle }),
        progress: showcaseProgress({
          kind: "download",
          operationId,
          stepIndex: 2,
          phase: phase === "completed" ? "done" : "failed",
          stepAgoMs: 360_000,
          updatedAgoMs: 300_000,
          reportedAgoMs: index === 2 ? 300_000 : 0,
          at,
          ...(phase === "completed"
            ? {}
            : { error: { code: receipt.code!, message: "Synthetic earlier attempt." } }),
        }),
      });
      reachability.set(device.environmentId, {
        freshness: index === 2 ? "stale" : "fresh",
        heardAt: now() - (index === 2 ? 300_000 : 0),
      });
      return {
        ...device,
        operations: [
          {
            operationId,
            step: "download" as const,
            lease: {
              claimant: "fixture-source-proof",
              reservedAt: at(600_000),
              leaseUntil: at(480_000),
            },
            request: { kind: "operation-start" as const, input: receipt },
            receipt,
          },
        ],
      };
    });
    native = { ...native, current: { ...plan, devices: devicesWithProof } };
    notify();
  };
  const showcaseManualInstall = () => {
    showcaseSourceProof();
    const plan = native.current!;
    const laptop = {
      version: "0.1.0-manual.3",
      sourceSha: "1".repeat(40),
      sourceTree: "2".repeat(40),
    };
    const activeGeneration = "3".repeat(64);
    const vps = FIXTURE_HOSTS[0]!.environmentId;
    const mini = FIXTURE_HOSTS[1]!.environmentId;
    hosts.set(vps, {
      ...hosts.get(vps)!,
      currentVersion: laptop.version,
      installedSource: {
        repository: plan.target.repository,
        sha: laptop.sourceSha,
        tree: laptop.sourceTree,
      },
    });
    hosts.set(mini, { ...hosts.get(mini)!, currentVersion: plan.target.version });
    native = {
      ...native,
      current: {
        ...plan,
        revision: plan.revision + 1,
        laptop: { ...plan.laptop, gateClosed: { at: iso(), reason: "changed" } },
        devices: plan.devices.filter(
          (device) => device.environmentId !== FIXTURE_SHOWCASE_HOST.environmentId,
        ),
      },
      view: { complete: false, manualClose: { laptop, activeGeneration } },
    };
    notify();
  };
  const showcaseRecoveryHistory = () => {
    const desktop = input.readDesktop();
    const provenance = desktop.jones!.provenance!;
    const [vps, mini, test] = FIXTURE_HOSTS;
    const enrollmentId = uuid();
    const select = [
      { ...vps!, route: "follower-operations" as const, enrollmentId },
      { ...mini!, route: "operations" as const },
      { ...test!, route: "operations" as const },
    ];
    const base =
      native.current ??
      startPlan({
        planId: uuid(),
        origin: "update-button",
        target: {
          repository: provenance.repository,
          sourceSha: provenance.sourceSha,
          sourceTree: provenance.sourceTree,
          version: provenance.version ?? desktop.availableVersion!,
        },
        from: { version: desktop.currentVersion },
        laptopEnvironmentId: FIXTURE_LAPTOP,
        select,
        now: iso(),
      });
    const laptop = base.laptop.operations.at(-1) ?? {
      operationId: uuid(),
      step: "download" as const,
      requestedAt: iso(),
      result: { status: "running" as const, at: iso() },
    };
    const lease = {
      claimant: "fixture-recovery",
      reservedAt: new Date(now() - 180_000).toISOString(),
      leaseUntil: new Date(now() - 60_000).toISOString(),
    };
    const seeded = select.map((selection) => {
      const { label, environmentId } = selection;
      const operationId = uuid();
      let operation: JonesInstallPlanHostOperation;
      if (label === "VPS") {
        const fleet = fleets.get(environmentId)!;
        fleets.set(environmentId, {
          ...fleet,
          enrollment: { environmentId, enrollmentId, enabled: true, continueRunningThreads: false },
          follower: {
            protocol: 1,
            state: "waiting-for-leader",
            leaderSource: base.target.sourceSha,
          },
        });
        operation = {
          operationId,
          lease,
          step: "directive",
          request: {
            kind: "plan-directive",
            input: {
              environmentId,
              enrollmentId,
              directiveId: operationId,
              expectedDirectiveId: uuid(),
              repository: base.target.repository,
              targetSource: base.target.sourceSha,
              targetTree: base.target.sourceTree,
            },
          },
        };
      } else {
        const currentVersion = desktop.currentVersion;
        const start: JonesOperationStartInput = {
          operationId,
          environmentId,
          expectedInstalledSource: hosts.get(environmentId)!.installedSource!.sha,
          correlation: { planId: base.planId, deviceKey: environmentId },
          action:
            label === "Test"
              ? {
                  kind: "install",
                  stagedHandle: "fixture-recovery-test-stage",
                  targetSource: base.target.sourceSha,
                  currentVersion,
                }
              : { kind: "download-exact", targetSource: base.target.sourceSha },
        };
        const receipt: JonesOperationReceipt = {
          ...start,
          protocol: 1,
          phase: label === "Test" ? "accepted" : "held",
          acceptedAt: lease.reservedAt,
          jobId: uuid(),
          updatedAt: iso(),
          ...(label === "Mini" ? { code: "cleanup-unconfirmed" as const } : {}),
        };
        operation = {
          operationId,
          lease,
          step: label === "Test" ? "install" : "download",
          request: { kind: "operation-start", input: start },
          receipt,
        };
        publishReceipt(receipt);
      }
      return {
        ...selection,
        membership: "selected" as const,
        addedAt: base.createdAt,
        operations: [operation],
      };
    });
    revise({ ...base, laptop: { ...base.laptop, operations: [laptop] }, devices: seeded });
    return native.current!;
  };
  const sampleShowcaseDownload = (downloadProgress: JonesUpdateDownloadProgress) => {
    const id = FIXTURE_HOSTS.find((host) => host.label === "Test")!.environmentId;
    const state = hosts.get(id);
    if (state?.phase !== "downloading") throw new Error("Start the showcase download first.");
    const reportedAt = now();
    hosts.set(id, {
      ...state,
      capability: { ...state.capability, downloadProgress: 1 },
      downloadProgress,
      ...(state.progress === undefined
        ? {}
        : { progress: { ...state.progress, reportedAt: new Date(reportedAt).toISOString() } }),
    });
    reachability.set(id, { heardAt: reportedAt, freshness: "fresh" });
    notify();
  };

  const setHostReachability = (label: string, fresh: boolean) => {
    const id = FIXTURE_HOSTS.find((host) => host.label === label)!.environmentId;
    reachability.set(id, {
      freshness: fresh ? "fresh" : "stale",
      heardAt: fresh ? now() : now() - 16 * 60_000,
    });
    notify();
  };
  notify();
  return {
    request,
    showcaseStepProgress,
    sampleShowcaseDownload,
    showcaseSourceProof,
    showcaseManualInstall,
    showcaseRecoveryHistory,
    setHostReachability,
    setHostPermission(label: string, allowed: boolean) {
      permissions.set(FIXTURE_HOSTS.find((host) => host.label === label)!.environmentId, allowed);
      notify();
    },
    confirmRetainedLaptop(planId: string) {
      const plan = archived.get(planId);
      if (plan === undefined) throw new Error("The exact closed fixture plan is unavailable.");
      revise({
        ...plan,
        laptop: {
          ...plan.laptop,
          operations: plan.laptop.operations.map((op) =>
            op.result?.status === "running"
              ? { ...op, result: { status: "completed", at: iso() } }
              : op,
          ),
        },
      });
    },
    confirmRetainedSetup(planId: string) {
      const device = archived.get(planId)?.devices.find((d) => d.label === "VPS");
      const request = device?.operations.at(-1)?.request;
      if (device === undefined || request?.kind !== "plan-directive")
        throw new Error("The exact fixture setup is unavailable.");
      const host = fleets.get(device.environmentId)!;
      const { directiveId, targetSource, targetTree } = request.input;
      fleets.set(device.environmentId, {
        ...host,
        follower: {
          ...host.follower!,
          planDirective: {
            directiveId,
            targetSource,
            targetTree,
            mode: "manual-review",
            issuedAt: iso(),
          },
        },
      });
      setHostReachability(device.label, true);
    },
    onInstallPlan: (listener: (state: JonesInstallPlanState) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    services,
    store,
    laptopChanged,
    publishHostReceipt: publishReceipt,
    settleHost,
    settleLaptopStop,
    // Supply the native side of the restart boundary, without a renderer install request.
    beginAutomaticLaptopInstall() {
      const plan = native.current;
      const desktop = input.readDesktop();
      const stage = desktop.jones?.stagedHandle;
      const from = desktop.jones?.installedSource;
      if (
        !plan?.laptop.autoInstall ||
        !stage ||
        !from ||
        plan.laptop.operations.at(-1)?.result?.status !== "completed"
      )
        throw new Error("Missing scripted Laptop consent or stage.");
      return laptop("install", {
        stagedHandle: stage,
        targetSource: plan.target.sourceSha,
        currentVersion: desktop.currentVersion,
        expectedInstalledSource: from.sha,
        reviewedAt: iso(),
      });
    },
    setLaptopGatePaused(paused: boolean) {
      const plan = native.current;
      if (plan?.laptop.gate === undefined) throw new Error("Fixture Laptop was never verified.");
      const { gatePause: _pause, gateClosed: _closed, ...laptop } = plan.laptop;
      revise({
        ...plan,
        laptop: paused
          ? { ...laptop, gatePause: true, gateClosed: { at: iso(), reason: "blocked" } }
          : laptop,
      });
    },
    requireLaptopReopen() {
      native = { ...native, laptop: { ...native.laptop, reopenToCheckInstall: true } };
      notify();
    },
    setSupported,
    snapshot: () => native,
  };
}
