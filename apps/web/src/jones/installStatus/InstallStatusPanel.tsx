import { msg, T, useGT, useMessages, Var } from "gt-react";
import { Children, type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  JonesInstallPlan,
  JonesInstallPlanHostOperation,
  JonesInstallPlanSelection,
} from "@t3tools/contracts/jones/installPlan";
import type {
  JonesRecoveryPolicy,
  JonesRecoveryPreflight,
} from "@t3tools/contracts/jones/jonesOperations";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Clock3Icon,
  LaptopIcon,
  Maximize2Icon,
  MonitorIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import {
  allowsOperationRecovery,
  buildInstallStatusDiagnosticReport,
  formatInstallStatusDiagnosticReport,
  deviceSelectionLocked,
  deviceStatusActive,
  operationHasUnverifiedUnsupported,
  operationOutstanding,
  orphanReceiptCheck,
} from "@t3tools/client-runtime/jones/install-plan";
import { cn } from "../../lib/utils";
import { useInstallPlan, useInstallPlanBinding } from "./useInstallPlan";
import { installStatusStore, type InstallStatusSnapshot, type InstallStatusStore } from "./panelUi";
import {
  deviceAttention,
  deviceHeardAt,
  deviceLiveness,
  packageCheckLine,
  panelPresentation,
} from "./presentation";
import { CheckChange } from "./CheckChange";
import { Elapsed, HeardAgo } from "./Elapsed";
import { ProgressSteps } from "./ProgressSteps";
import { StageTimeline, stageTimelineHasData } from "./StageTimeline";
import {
  desktopCanPreviewInstallPlan,
  joinEvaluationFor,
  retainedRecoveryIssue,
  retainedRecoveryPlan,
  selectionFor,
  targetForDesktop,
} from "./entrypoints";
import {
  confirmClosedPlan,
  installPlanServices,
  nativePlanIssue,
  planEnrollmentFor,
  readTargetPlan,
  readWritableTarget,
  requestInstallPlan,
  requestLatestPlan,
  requireWritablePlan,
  supportsSetupFence,
  type InstallPlanBinding,
} from "./services";
import {
  canFenceArchivedOperation,
  canStopOperation,
  checkOrphanedPlanCommand,
  fencePanelOperation,
  heldCleanupReceipt,
  inspectPanelCleanup,
  performPanelAction,
  recoverPanelCleanup,
  stopPanelDownload,
  type CleanupInspection,
  type PanelAction,
  type PanelActionTarget,
} from "./actions";
import { finishPlan } from "./finishPlan";
import { abandonDevice, deviceAbandonTarget } from "./abandonDevice";
import { ManualInstallClosure } from "./ManualInstallClosure";
import {
  INSTALL_PLAN_GO,
  INSTALL_PLAN_WAIT,
  LAPTOP_REOPEN_TO_CHECK_INSTALL,
  lastUpdateLabel,
  operationAdmissionMessage,
} from "./copy";
import { installDeviceNames } from "./deviceNames";
import {
  buildCurrency,
  canceledPlanSummary,
  deviceStatusSummary,
  laptopStatusSummary,
  planStatus,
  withoutStatusCode,
  WAITING_ON_LAPTOP_DETAIL,
  type BuildCurrency,
  type StatusSummary,
  type StatusTone,
} from "./statusSummary";
import {
  AutoInstallBadge,
  Callout,
  StatusBadge,
  CopyStatusButton,
  TechnicalDetails,
  type CalloutTone,
  UnavailableAction,
  type TechnicalDetail,
} from "./StatusParts";
import { MigrationLimitInput } from "./MigrationLimitInput";
import { migrationReview, parseMigrationSeconds } from "./migrationLimit";

interface EditDraft {
  readonly planId: string;
  /** The plan as it was when editing began. */
  readonly shown: JonesInstallPlan;
  readonly selected: ReadonlySet<EnvironmentId>;
  readonly autoInstall: ReadonlySet<EnvironmentId>;
  readonly laptop?: InstallStatusSnapshot["previewLaptop"];
}

type InlineConfirmScope = "laptop" | "plan" | "manual-closure" | EnvironmentId;

interface PendingInlineConfirm {
  readonly scope: InlineConfirmScope;
  readonly message: string;
  readonly resolve: (confirmed: boolean) => void;
}

interface PendingInlineRecovery {
  readonly scope: "laptop" | EnvironmentId;
  readonly preflight: JonesRecoveryPreflight;
  readonly resolve: (policy: JonesRecoveryPolicy | null) => void;
}

const AUTO_INSTALL_FINISHED_PHASES = new Set([
  "done",
  "updated-elsewhere",
  "ended",
  "removed",
  "installing",
]);

export type InstallStatusLayout = "sidebar" | "page";

export interface InstallStatusPanelProps {
  readonly store?: InstallStatusStore;
  /** "page" fills the main area at /install-status; "sidebar" is the compact footer panel. */
  readonly layout?: InstallStatusLayout;
  /** Opens the full-page view. The sidebar panel shows its expand button only when supplied. */
  readonly onExpand?: () => void;
  /** Returns from the full-page view to the thread it opened over. */
  readonly onBack?: () => void;
}

export function InstallStatusPanel({
  store = installStatusStore,
  layout = "sidebar",
  onExpand,
  onBack,
}: InstallStatusPanelProps) {
  const snapshot = useInstallPlan(store);
  const resolve = useMessages();
  const page = layout === "page";
  // The full page shows the same plan whether or not the sidebar panel is open.
  const visible = page || snapshot.open;
  const view = panelPresentation(snapshot, snapshot.updatedAt, resolve);
  const active = useInstallPlanBinding();
  const binding = active?.store === store ? active : undefined;
  const selection = snapshot.historySelection;
  const historyId = snapshot.showLast ? snapshot.historyPlanId : null;
  const documentRevision = snapshot.native?.documentRevision;
  const historyRevision =
    snapshot.native?.recoveryHistory?.find((entry) => entry.planId === historyId)?.revision ??
    (snapshot.native?.last?.planId === historyId ? snapshot.native.last.revision : undefined);
  const needsHistory =
    visible &&
    historyId !== null &&
    snapshot.native?.view.recoveryHistory === 1 &&
    snapshot.native.readOnly === undefined &&
    (snapshot.historyPlan === null ||
      (historyRevision === undefined
        ? snapshot.historyDocumentRevision !== documentRevision
        : historyRevision !== snapshot.historyPlan.revision));
  const requestedRevision = needsHistory ? (historyRevision ?? documentRevision ?? 0) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Archive detail is fetched for this exact desk, selection and durable revision.
  useEffect(() => {
    if (requestedRevision === null || binding === undefined || historyId === null) return;
    let cancelled = false;
    const showError = (error: string) => {
      if (!cancelled && installPlanServices() === binding && store.historySelection() === selection)
        store.update({ error });
    };
    void readTargetPlan(binding, { planId: historyId, archived: true })
      .then(({ result, plan }) => {
        const issue = nativePlanIssue(result);
        if (issue !== undefined || plan === null)
          showError(issue ?? "This saved update is unavailable.");
      })
      .catch(() => showError("Install recovery history could not be read from Laptop."));
    return () => {
      cancelled = true;
    };
  }, [binding, store, historyId, requestedRevision, selection]);

  if (!visible) return null;
  if (snapshot.native === null)
    return page ? (
      <section aria-label="Install status" data-install-status data-install-layout="page">
        <PageHeader onBack={onBack} />
        <p role="status" className="mt-6 text-sm text-muted-foreground">
          <T>Install status is available in the Jones Code desktop app on Laptop.</T>
        </p>
      </section>
    ) : null;
  if (view?.plan == null) {
    const message = snapshot.native.readOnly?.message ?? snapshot.nativeRefusal ?? snapshot.error;
    if (
      !page &&
      message === null &&
      historyId === null &&
      !snapshot.native.recoveryHistory?.length &&
      !snapshot.native.orphanedCommands?.length
    )
      return null;
    return (
      <section
        aria-label="Install status"
        data-install-status
        data-install-layout={layout}
        className={
          page
            ? "space-y-4 text-sm text-muted-foreground"
            : "shrink-0 rounded-lg border border-sidebar-border p-2 text-xs text-muted-foreground"
        }
      >
        {page ? <PageHeader onBack={onBack} /> : <h2>Install status</h2>}
        <HistoryNavigation
          store={store}
          snapshot={snapshot}
          binding={binding}
          preview={false}
          page={page}
        />
        {message !== null || needsHistory ? (
          <p role="status">{message ?? "Reading recovery history…"}</p>
        ) : page ? (
          <p role="status">
            <T>No update is in progress, and there is no saved update to show.</T>
          </p>
        ) : null}
      </section>
    );
  }
  return (
    <InstallStatusPlan
      key={`${selection}:${view.plan.planId}`}
      store={store}
      snapshot={snapshot}
      binding={binding}
      view={view}
      historyRefreshing={needsHistory && historyRevision !== view.plan.revision}
      layout={layout}
      onExpand={onExpand}
      onBack={onBack}
    />
  );
}

function PageHeader({
  onBack,
  badge,
  children,
  controls,
}: {
  readonly onBack: (() => void) | undefined;
  readonly badge?: ReactNode;
  readonly children?: ReactNode;
  readonly controls?: ReactNode;
}) {
  return (
    <header className="space-y-3 border-b border-border pb-4" data-install-header>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {onBack === undefined ? (
          <span />
        ) : (
          <Button variant="ghost" size="sm" onClick={onBack}>
            <ArrowLeftIcon aria-hidden />
            <T>Back to thread</T>
          </Button>
        )}
        {controls === undefined ? null : (
          <div className="flex flex-wrap items-center gap-1.5">{controls}</div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground" data-install-title>
          <T>Install status</T>
        </h1>
        {badge}
      </div>
      {children}
      <CheckChange compact={badge !== undefined} />
    </header>
  );
}

function InstallStatusPlan({
  store,
  snapshot,
  binding,
  view,
  historyRefreshing,
  layout,
  onExpand,
  onBack,
}: {
  readonly store: InstallStatusStore;
  readonly snapshot: InstallStatusSnapshot;
  readonly binding: InstallPlanBinding | undefined;
  readonly view: NonNullable<ReturnType<typeof panelPresentation>>;
  readonly historyRefreshing: boolean;
  readonly layout: InstallStatusLayout;
  readonly onExpand: (() => void) | undefined;
  readonly onBack: (() => void) | undefined;
}) {
  const messages = useMessages();
  const gt = useGT();
  const page = layout === "page";
  const [draft, setDraft] = useState<EditDraft | null>(null);
  const [limitDraft, setLimitDraft] = useState<{ revision: number; value: string }>();
  // A Recovery history jump opens this plan with the held device's details showing.
  const [detail, setDetail] = useState<EnvironmentId | "laptop" | null>(
    () => snapshot.focusEnvironmentId,
  );
  const [attemptChoices, setAttemptChoices] = useState<ReadonlyMap<EnvironmentId, string>>(
    () => new Map(),
  );
  const allDevicesButton = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [cleanupInspection, setCleanupInspection] = useState<{
    readonly key: string;
    readonly inspection: CleanupInspection;
    readonly recovery?: "released" | "released-plan-unconfirmed" | "unproved";
  } | null>(null);
  const [inlineConfirm, setInlineConfirm] = useState<PendingInlineConfirm | null>(null);
  const inlineConfirmRef = useRef<PendingInlineConfirm | null>(null);
  const [inlineRecovery, setInlineRecovery] = useState<PendingInlineRecovery | null>(null);
  const inlineRecoveryRef = useRef<PendingInlineRecovery | null>(null);
  const dismissInlineConfirm = (confirmed = false) => {
    const active = inlineConfirmRef.current;
    if (active === null) return;
    inlineConfirmRef.current = null;
    setInlineConfirm(null);
    active.resolve(confirmed);
  };
  const dismissInlineRecovery = (policy: JonesRecoveryPolicy | null = null) => {
    const active = inlineRecoveryRef.current;
    if (active === null) return;
    inlineRecoveryRef.current = null;
    setInlineRecovery(null);
    active.resolve(policy);
  };
  const cancelInlineInteractions = () => {
    dismissInlineConfirm(false);
    dismissInlineRecovery(null);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Resolve pending inline confirmations if the panel unmounts or switches plans.
  useEffect(
    () => () => {
      const pendingConfirm = inlineConfirmRef.current;
      if (pendingConfirm !== null) {
        inlineConfirmRef.current = null;
        pendingConfirm.resolve(false);
      }
      const pendingRecovery = inlineRecoveryRef.current;
      if (pendingRecovery !== null) {
        inlineRecoveryRef.current = null;
        pendingRecovery.resolve(null);
      }
    },
    [inlineConfirmRef, inlineRecoveryRef],
  );
  const requestInlineConfirm = (scope: InlineConfirmScope) => (message: string) =>
    new Promise<boolean>((resolve) => {
      cancelInlineInteractions();
      const next: PendingInlineConfirm = { scope, message, resolve };
      inlineConfirmRef.current = next;
      setInlineConfirm(next);
    });
  const requestInlineRecovery =
    (scope: "laptop" | EnvironmentId) =>
    async (preflight: JonesRecoveryPreflight): Promise<JonesRecoveryPolicy | null> => {
      if (!preflight.firstInstall && preflight.policies.cloneOrCopy.admissible)
        return "clone-or-copy";
      return new Promise<JonesRecoveryPolicy | null>((resolve) => {
        cancelInlineInteractions();
        const next: PendingInlineRecovery = { scope, preflight, resolve };
        inlineRecoveryRef.current = next;
        setInlineRecovery(next);
      });
    };
  const interactionOverridesFor = (scope: "laptop" | EnvironmentId) => ({
    confirm: requestInlineConfirm(scope),
    chooseRecovery: requestInlineRecovery(scope),
  });
  const descriptionId = useId();
  if (view.plan === null || snapshot.native === null) return null;
  const plan = view.plan;
  const native = snapshot.native;
  const supportsAutoInstall = native.view.autoInstall === 1;
  const editing = draft !== null && draft.planId === plan.planId && !view.readOnly;
  const selected = editing
    ? draft!.selected
    : new Set(plan.devices.filter((d) => d.membership === "selected").map((d) => d.environmentId));
  const autoInstallSet = editing
    ? draft!.autoInstall
    : new Set(
        plan.devices
          .filter((d) => d.membership === "selected" && d.autoInstall === true)
          .map((d) => d.environmentId),
      );
  const complete = view.headerDoneVisible && !editing;
  const laptopId = plan.laptop.environmentId;
  const devices = new Map(
    snapshot.devices.filter((d) => d.environmentId !== laptopId).map((d) => [d.environmentId, d]),
  );
  const memberIds = plan.devices.map((d) => d.environmentId);
  const ids = view.archived ? memberIds : [...new Set([...memberIds, ...devices.keys()])];
  const names = installDeviceNames(
    ids.map((environmentId) => {
      const device = devices.get(environmentId);
      const member = plan.devices.find((d) => d.environmentId === environmentId);
      return {
        key: environmentId,
        label: device?.label ?? member?.label ?? "Device",
        fullLabel: device?.fullLabel ?? member?.label,
      };
    }),
  );
  const closed = view.archived || plan.cancelled === true;
  const laptopVerified = plan.laptop.gate !== undefined && plan.laptop.gateClosed === undefined;
  const choices = ids.map((environmentId) => {
    const device = devices.get(environmentId);
    const member = plan.devices.find((d) => d.environmentId === environmentId);
    const locked = member !== undefined && deviceSelectionLocked(plan, member);
    const recoveryHeld =
      !view.archived &&
      !locked &&
      (view.preview || member?.membership !== "selected") &&
      retainedRecoveryIssue(native, environmentId) !== undefined;
    const join = joinEvaluationFor(device, {
      locked,
      recoveryHeld,
      recoveryMessage: messages(msg("Review this device in Recovery history first.")),
    });
    const selection = join.selectable && device !== undefined ? selectionFor(device) : undefined;
    const reason = join.selectable ? undefined : join.reason;
    const row = view.rows.find((r) => r.environmentId === environmentId);
    const active = deviceStatusActive(device?.observation, member);
    const health = snapshot.pollHealth[environmentId];
    const liveness = deviceLiveness(device, health, snapshot.updatedAt);
    const attention = deviceAttention(row?.progress, liveness, snapshot.updatedAt);
    const name = names.get(environmentId) ?? { short: "Device", full: "Device" };
    const state = device?.observation.freshness === "fresh" ? device.observation.state : undefined;
    const currency: BuildCurrency =
      state?.environmentId === environmentId &&
      state.installedSource?.repository === plan.target.repository
        ? buildCurrency(state.installedSource.sha, plan.target.sourceSha)
        : "unknown";
    const silent = attention.kind === "unreachable" || attention.kind === "restart-silent";
    const baseText =
      view.archived && row?.setupUnconfirmed
        ? "Setup unconfirmed"
        : row?.phase === "not-started" && view.laptop?.gateIssue?.phase === "gateClosed"
          ? "Not started · queue closed"
          : (row?.text ?? reason ?? gt`Not in plan`);
    const lineText =
      silent &&
      !row?.launcherOutcomeUnconfirmed &&
      !(view.archived && row?.hasRecoveryDuty) &&
      row?.attemptText === undefined &&
      row?.sourceText === undefined
        ? attention.text
        : baseText;
    return {
      environmentId,
      active,
      liveness,
      attention,
      silent,
      lineText,
      heardAt: deviceHeardAt(device, health),
      checkLine: packageCheckLine(row, device, active, snapshot.updatedAt),
      label: name.short,
      fullLabel: name.full,
      member,
      currency,
      recoveryPlanId: recoveryHeld ? retainedRecoveryPlan(native, environmentId) : undefined,
      selection,
      locked,
      recoveryHeld,
      reason,
      join,
      lastJoinBlock: snapshot.joinCheckHistory[environmentId],
      row,
      device,
    };
  });
  type Choice = (typeof choices)[number];
  /** The row's plain-English status, from the same facts its recovery controls use. */
  const summaryFor = (choice: Choice): StatusSummary => {
    const { row, member, attention, silent, lineText } = choice;
    return deviceStatusSummary(
      {
        ...(row === undefined ? {} : { phase: row.phase }),
        text: lineText,
        ...(member === undefined ? {} : { membership: member.membership }),
        operationCount: member?.operations.length ?? 0,
        runningTarget: row?.runningTarget === true,
        runsNewerBuild: row?.runsNewerBuild === true,
        launcherOutcomeUnconfirmed: row?.launcherOutcomeUnconfirmed === true && !row.settled,
        setupUnconfirmed: row?.setupUnconfirmed === true,
        recoveryPending: view.archived && row?.hasRecoveryDuty === true,
        ...(row?.progress === undefined
          ? {}
          : {
              progress: {
                active: row.progress.active,
                kind: row.progress.kind,
                phase: row.progress.phase,
                restarting: row.progress.restarting === true,
              },
            }),
        ...(silent && "text" in attention && lineText === attention.text ? { attention } : {}),
        recoveryHeld: choice.recoveryHeld,
        ...(!choice.join.selectable
          ? {
              joinReason: choice.join.reason,
              joinCode: choice.join.code,
              joinCategory: choice.join.category,
            }
          : {}),
        currency: choice.currency,
        ...(row?.code === undefined ? {} : { code: row.code }),
        laptopVerified,
        closed,
      },
      messages,
    );
  };
  const summaries = new Map(choices.map((choice) => [choice.environmentId, summaryFor(choice)]));
  const waitingOnLaptopDetail = messages(WAITING_ON_LAPTOP_DETAIL);
  const perform = async (key: string, work: () => Promise<void>) => {
    if (pending.has(key)) return;
    if (binding === undefined || installPlanServices() !== binding) {
      store.update({ error: "Install status connection changed. Refresh Install status." });
      return;
    }
    const selection = store.historySelection();
    setPending((old) => new Set([...old, key]));
    store.update({ error: null });
    await Promise.resolve()
      .then(work)
      .catch((error: unknown) => {
        if (store.historySelection() !== selection || installPlanServices() !== binding) return;
        store.update({
          error:
            error instanceof Error
              ? error.message
              : "The request is not confirmed. Read status before continuing.",
        });
      })
      .finally(() => {
        setPending((old) => new Set([...old].filter((item) => item !== key)));
      });
  };
  const planTarget = {
    planId: plan.planId,
    archived: view.archived,
    expectedRevision: plan.revision,
    ...(view.archived ? {} : { shown: plan }),
  };
  const targetFor = (environmentId: EnvironmentId | "laptop"): PanelActionTarget => {
    const laptop = environmentId === "laptop";
    const operationId = laptop
      ? view.laptop?.operationId
      : view.rows.find((r) => r.environmentId === environmentId)?.operationId;
    const stagedHandle = laptop
      ? snapshot.desktop?.jones?.stagedHandle
      : devices.get(environmentId)?.observation.state?.stagedHandle;
    return {
      ...planTarget,
      operationId: operationId ?? null,
      ...(laptop ? { laptopEnvironmentId: laptopId } : {}),
      ...(stagedHandle === undefined ? {} : { stagedHandle }),
      ...(view.preview ? { preview: plan.target } : {}),
    };
  };
  const action = (environmentId: EnvironmentId | "laptop", value: PanelAction) =>
    void perform(`${environmentId}:${value}`, () =>
      performPanelAction(
        environmentId,
        value,
        targetFor(environmentId),
        binding,
        interactionOverridesFor(environmentId),
      ),
    );
  const stop = (kind: "laptop" | "device", environmentId: EnvironmentId, operationId: string) =>
    void perform(`${kind === "laptop" ? "laptop" : environmentId}:stop`, () =>
      stopPanelDownload({ ...planTarget, kind, environmentId, operationId }, binding),
    );
  const canConfigureAutoInstall = (choice: Choice, isIncluded: boolean) => {
    if (!supportsAutoInstall || !isIncluded || choice.recoveryHeld) return false;
    if (choice.member?.abandoning === true) return false;
    if (choice.row !== undefined && AUTO_INSTALL_FINISHED_PHASES.has(choice.row.phase))
      return false;
    if (choice.row?.targetBuildRunning === true) return false;
    return true;
  };
  const autoInstallHoldFor = (choice: Choice) => {
    const hold = snapshot.autoInstallHolds[choice.environmentId];
    const stagedHandle = choice.device?.observation.state?.stagedHandle;
    return hold !== undefined &&
      hold.planId === plan.planId &&
      stagedHandle !== undefined &&
      hold.stagedHandle === stagedHandle &&
      choice.member?.autoInstall === true &&
      choice.row?.phase === "staged"
      ? hold
      : undefined;
  };
  const validatePreview = async (connection: InstallPlanBinding, changingLaptop: boolean) => {
    const read = await requestInstallPlan({ type: "read" }, connection);
    requireWritablePlan(connection, read);
    const current = store.get();
    const desktopTarget = targetForDesktop(current.desktop);
    if (
      current.previewId !== plan.planId ||
      read.state.current !== null ||
      desktopTarget === undefined ||
      desktopTarget.sourceSha !== plan.target.sourceSha ||
      desktopTarget.sourceTree !== plan.target.sourceTree ||
      desktopTarget.version !== plan.target.version ||
      desktopTarget.laptopArtifactId !== plan.target.laptopArtifactId ||
      read.state.laptop.environmentId !== laptopId ||
      (changingLaptop &&
        (read.state.view.laptopAutoInstall !== 1 ||
          current.desktop?.jones?.stagedHandle !== snapshot.desktop?.jones?.stagedHandle))
    )
      throw new Error("The available update changed. Review the devices again.");
  };
  const validateOptionsEdit = async (
    connection: InstallPlanBinding,
    shown: JonesInstallPlan,
    changingLaptop: boolean,
  ) => {
    const { state, plan: latest } = await readWritableTarget(connection, {
      ...planTarget,
      expectedRevision: shown.revision,
      shown,
    });
    if (
      changingLaptop &&
      (state.view.laptopAutoInstall !== 1 ||
        state.view.migrationLimit !== native.view.migrationLimit ||
        state.laptop.activeGeneration !== native.laptop.activeGeneration)
    )
      throw new Error("Laptop install options changed. Refresh Install status.");
    return latest.revision;
  };
  const saveInstallOptions = (
    key: string,
    {
      targets = [],
      enabled = false,
      laptop,
    }: {
      targets?: readonly EnvironmentId[];
      enabled?: boolean;
      laptop?: InstallStatusSnapshot["previewLaptop"];
    },
  ) =>
    void perform(key, async () => {
      if ((!supportsAutoInstall || targets.length === 0) && laptop === undefined) return;
      if (binding === undefined) throw new Error("Install status is not connected.");
      const targetSet = new Set(targets);
      if (view.preview) {
        await validatePreview(binding, laptop !== undefined);
        const nextSelection: JonesInstallPlanSelection[] = store
          .get()
          .previewSelection.map((entry) => {
            if (!targetSet.has(entry.environmentId)) return entry;
            if (enabled) return { ...entry, autoInstall: true };
            const { autoInstall: _removed, ...rest } = entry;
            return rest;
          });
        store.update({
          ...(targets.length === 0 ? {} : { previewSelection: nextSelection }),
          ...(laptop === undefined
            ? {}
            : { previewLaptop: { ...store.get().previewLaptop, ...laptop } }),
        });
        return;
      }
      const { result } = await requestLatestPlan(async () => ({
        result: await requestInstallPlan(
          {
            type: "edit",
            planId: plan.planId,
            expectedRevision: await validateOptionsEdit(binding, plan, laptop !== undefined),
            select: [],
            deselect: [],
            ...(targets.length === 0
              ? {}
              : {
                  autoInstall: targets.map((environmentId) => ({
                    environmentId,
                    autoInstall: enabled,
                  })),
                }),
            ...(laptop === undefined ? {} : { laptop }),
          },
          binding,
        ),
      }));
      const issue = nativePlanIssue(result);
      if (issue !== undefined) throw new Error(issue);
    });
  const editDone = () =>
    void perform("edit", async () => {
      if (!editing) return;
      const laptop = draft!.laptop;
      const select: JonesInstallPlanSelection[] = choices.flatMap((c) => {
        if (!selected.has(c.environmentId) || c.selection === undefined) return [];
        const enableAuto =
          supportsAutoInstall &&
          canConfigureAutoInstall(c, true) &&
          autoInstallSet.has(c.environmentId);
        return [enableAuto ? { ...c.selection, autoInstall: true } : c.selection];
      });
      if (view.preview) {
        if (binding === undefined) throw new Error("Install status is not connected.");
        await validatePreview(binding, laptop !== undefined);
        store.update({
          previewSelection: select,
          ...(laptop === undefined
            ? {}
            : { previewLaptop: { ...store.get().previewLaptop, ...laptop } }),
        });
      } else {
        if (binding === undefined) throw new Error("Install status is not connected.");
        const autoInstallUpdates = supportsAutoInstall
          ? choices.flatMap((c) => {
              if (!canConfigureAutoInstall(c, selected.has(c.environmentId))) return [];
              const nextAuto = autoInstallSet.has(c.environmentId);
              const previousAuto = c.member?.autoInstall === true;
              return nextAuto !== previousAuto
                ? [{ environmentId: c.environmentId, autoInstall: nextAuto }]
                : [];
            })
          : [];
        const { result } = await requestLatestPlan(async () => ({
          result: await requestInstallPlan(
            {
              type: "edit",
              planId: plan.planId,
              expectedRevision: await validateOptionsEdit(
                binding,
                draft!.shown,
                laptop !== undefined,
              ),
              select,
              deselect: plan.devices
                .filter((d) => d.membership === "selected" && !selected.has(d.environmentId))
                .map((d) => d.environmentId),
              ...(laptop === undefined || (automaticReview && laptop.autoInstall === true)
                ? {}
                : { laptop }),
              ...(autoInstallUpdates.length === 0 ? {} : { autoInstall: autoInstallUpdates }),
            },
            binding,
          ),
        }));
        const issue = nativePlanIssue(result);
        if (issue !== undefined) throw new Error(issue);
        const locked = result.applied?.filter((d) => d.result === "locked-started") ?? [];
        if (locked.length > 0)
          store.update({
            error: locked
              .map(
                (d) =>
                  `${choices.find((c) => c.environmentId === d.environmentId)?.label ?? "Device"} started before the edit applied. Open device details for recovery options.`,
              )
              .join(" "),
          });
      }
      setDraft(null);
    });
  const collapse = () => {
    cancelInlineInteractions();
    setDraft(null);
    setLimitDraft(undefined);
    setDetail(null);
    store.collapse(!snapshot.collapsed);
  };
  const rowClass = cn(
    "flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-sidebar-row-hover focus-visible:outline-2 focus-visible:outline-ring",
    page ? "text-sm" : "text-xs",
  );
  // One device's details: a framed card with its name, status, guidance and actions.
  const detailCardClass = page
    ? "rounded-xl border border-border/80 bg-card p-5"
    : "rounded-lg border border-border/70 bg-card/60 p-3";
  const detailBodyClass = cn(
    "text-muted-foreground",
    page ? "mt-3 space-y-3 text-sm" : "mt-2 space-y-2 text-xs",
  );
  const detailNameClass = cn(
    "min-w-0 truncate rounded-sm text-left font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    page ? "text-base" : "text-sm",
  );
  const detailIconClass = cn("shrink-0 text-muted-foreground", page ? "size-4" : "size-3.5");
  const actionSize = page ? "sm" : "xs";
  const availableLaptop = view.laptop?.actions;
  const laptopOperationId = view.laptop?.operationId;
  const gateIssue = view.laptop?.gateIssue;
  const gatePaused = gateIssue?.phase === "gatePaused";
  const reopenToCheckInstall = view.laptop?.reopenToCheckInstall === true;
  const focusedDevice =
    detail === "laptop" || choices.some((choice) => choice.environmentId === detail)
      ? detail
      : null;
  const overview = focusedDevice === null;
  const canCheckLaptop = !view.readOnly || view.archived || view.deskReadOnly;
  const archivedRecovery = view.archived && snapshot.native.view.recoveryHistory === 1;
  const canRecoverHistory = archivedRecovery && !view.deskReadOnly && !historyRefreshing;
  const archivedLaptopStop =
    archivedRecovery &&
    plan.laptop.operations.at(-1)?.step === "download" &&
    [undefined, "running"].includes(plan.laptop.operations.at(-1)?.result?.status);
  const pendingLaptopAbandonment = plan.laptop.stageAbandonment;
  const archivedLaptopAbandon =
    archivedRecovery &&
    pendingLaptopAbandonment !== undefined &&
    pendingLaptopAbandonment.status !== "retired";
  const laptopOperation = plan.laptop.operations.at(-1);
  const laptopPhase = view.laptop?.phase ?? "preview";
  const laptopStageBlock = view.laptopStageBlock;
  const laptopSummary: StatusSummary =
    laptopStageBlock === undefined
      ? laptopStatusSummary(
          {
            phase: laptopPhase,
            ...(view.laptop?.text === undefined ? {} : { text: view.laptop.text }),
            archived: view.archived,
            recoveryPending: view.laptop?.hasRecoveryDuty === true,
            reopenToCheckInstall,
            ...(gateIssue === undefined ? {} : { gateIssue }),
            earlierAttemptFailed:
              laptopOperation !== undefined && laptopOperation.result?.status !== "committed",
            ...(laptopOperation === undefined ? {} : { lastStep: laptopOperation.step }),
            ...(view.laptop?.progress === undefined
              ? {}
              : {
                  progress: {
                    active: view.laptop.progress.active,
                    restarting: view.laptop.progress.restarting === true,
                  },
                }),
            ...(laptopOperation?.result?.code === undefined
              ? {}
              : { code: laptopOperation.result.code }),
          },
          messages,
        )
      : {
          tone: "destructive",
          headline: messages(msg("Blocked")),
          detail: `${laptopStageBlock} ${
            availableLaptop?.abandon && binding !== undefined
              ? "Abandon the staged update in Laptop details."
              : "Copy status from Laptop details for troubleshooting."
          }`,
        };
  const memberSummaries = choices.flatMap((choice) =>
    choice.member?.membership === "selected" ? [summaries.get(choice.environmentId)!] : [],
  );
  const status = planStatus(
    {
      preview: view.preview,
      archived: view.archived,
      cancelled: plan.cancelled === true,
      complete: view.complete,
      recoveryNeeded:
        view.archived &&
        (view.laptop?.hasRecoveryDuty === true || view.rows.some((row) => row.hasRecoveryDuty)),
    },
    messages,
  );
  const summary = view.archived
    ? plan.cancelled === true
      ? canceledPlanSummary([laptopSummary, ...memberSummaries], messages)
      : lastUpdateLabel(plan.dismissedAt ?? plan.supersededAt ?? plan.createdAt)
    : view.preview
      ? "Laptop first"
      : (gateIssue?.title ?? view.summary);
  // The page banner names the plan, so a closed plan's date moves from its summary to its title.
  const bannerTitle = view.preview
    ? gt`Available update`
    : view.archived
      ? lastUpdateLabel(plan.dismissedAt ?? plan.supersededAt ?? plan.createdAt).replace(
          /^Last update/,
          gt`Update`,
        )
      : gt`Current update`;
  const bannerSummary = view.archived && plan.cancelled !== true ? undefined : summary;
  const laptopRunning = {
    version: snapshot.native.laptop.activeVersion ?? snapshot.desktop?.currentVersion,
    source: snapshot.native.laptop.activeSource ?? snapshot.desktop?.jones?.installedSource?.sha,
  };
  const laptopDetails: TechnicalDetail[] = [
    { label: gt`Environment ID`, value: laptopId },
    ...(laptopOperation === undefined
      ? []
      : [{ label: gt`Operation ID`, value: laptopOperation.operationId }]),
    ...(laptopOperation?.result?.code === undefined
      ? []
      : [{ label: gt`Status code`, value: laptopOperation.result.code }]),
    ...buildDetails(laptopRunning, plan.target, gt),
    {
      label: gt`Last heard`,
      value: formatHeard(Date.parse(snapshot.native.laptop.observedAt), gt),
      copy: false,
    },
  ];
  const recoveryFor = (choice: Choice) => {
    const { environmentId, member, row, device } = choice;
    const operations = member?.operations;
    const enrollment = member === undefined ? "unknown" : planEnrollmentFor(member, device);
    const canInspect = !view.archived || archivedRecovery || plan.cancelled === true;
    const hostRecoveryReason = view.deskReadOnly
      ? (snapshot.native?.readOnly?.message ??
        snapshot.nativeRefusal ??
        "Install status is read-only.")
      : historyRefreshing
        ? "Reading updated recovery history."
        : device?.canOperate === false
          ? "This session cannot change updates."
          : device?.observation.freshness !== "fresh" ||
              device.observation.state?.environmentId !== environmentId
            ? "Fresh status for this device is required."
            : device.observation.state.capability.operations !== 1
              ? "This device does not currently support update operations."
              : undefined;
    const routeUnconfirmed = "The original device route is unconfirmed. Refresh this device.";
    const recoveryReason =
      hostRecoveryReason ??
      (view.archived && member !== undefined && enrollment !== "match"
        ? routeUnconfirmed
        : undefined);
    const stopReason =
      hostRecoveryReason ??
      (!allowsOperationRecovery(enrollment, "stop") ? routeUnconfirmed : undefined);
    const cleanupReason =
      hostRecoveryReason ??
      (!allowsOperationRecovery(enrollment, "cleanup") ? routeUnconfirmed : undefined);
    const canStopArchived = (attempt: JonesInstallPlanHostOperation) =>
      archivedRecovery && member?.abandoning !== true && canStopOperation(attempt);
    const canFenceArchived = (attempt: JonesInstallPlanHostOperation) =>
      archivedRecovery &&
      member?.abandoning !== true &&
      (attempt.request.kind !== "plan-directive" || member?.membership === "selected") &&
      canFenceArchivedOperation(attempt, snapshot.updatedAt);
    const fenceReasonFor = (attempt: JonesInstallPlanHostOperation) => {
      if (hostRecoveryReason !== undefined) return hostRecoveryReason;
      if (!allowsOperationRecovery(enrollment, "fence")) return routeUnconfirmed;
      if (attempt.request.kind === "plan-directive") {
        if (
          snapshot.native?.view.directiveFence !== 1 ||
          !supportsSetupFence(environmentId, member?.enrollmentId, device?.fleetStatus)
        )
          return messages(
            msg("Voiding this old setup needs support on both this device and Laptop."),
          );
      } else if (
        attempt.request.input.admission !== undefined &&
        device?.observation.state?.capability.boundAdmission !== 1
      )
        return operationAdmissionMessage("admission-binding-required", messages);
      return undefined;
    };
    const outstanding = view.archived ? (operations?.filter(operationOutstanding) ?? []) : [];
    const operation = view.archived
      ? (outstanding.find((item) => item.operationId === attemptChoices.get(environmentId)) ??
        outstanding.find(
          (item) =>
            (canStopArchived(item) && stopReason === undefined) ||
            (canFenceArchived(item) && fenceReasonFor(item) === undefined) ||
            (canInspect && cleanupReason === undefined && heldCleanupReceipt(item) !== undefined),
        ) ??
        outstanding[0] ??
        operations?.at(-1))
      : operations?.find((item) => item.operationId === row?.operationId);
    const operationId = operation?.operationId;
    const receipt = operation?.receipt;
    const attemptCleanup = heldCleanupReceipt(operation);
    const cleanupTarget =
      attemptCleanup === undefined
        ? undefined
        : {
            ...planTarget,
            environmentId,
            operationId: attemptCleanup.receipt.operationId,
            jobId: attemptCleanup.jobId,
          };
    const inspectKey =
      cleanupTarget === undefined
        ? null
        : `${plan.planId}:${environmentId}:${cleanupTarget.operationId}:${cleanupTarget.jobId}:${receipt?.updatedAt}:cleanup`;
    const cleanup = cleanupInspection?.key === inspectKey ? cleanupInspection : null;
    const stopAvailable = view.archived
      ? operation !== undefined && canStopArchived(operation)
      : row?.actions.stop === true;
    const fenceArchived = operation !== undefined && canFenceArchived(operation);
    const fenceReason = operation === undefined ? undefined : fenceReasonFor(operation);
    return {
      operations,
      enrollment,
      canInspect,
      recoveryReason,
      stopReason,
      cleanupReason,
      outstanding,
      operation,
      operationId,
      receipt,
      attemptCleanup,
      cleanupTarget,
      inspectKey,
      cleanup,
      stopAvailable,
      fenceArchived,
      fenceReason,
    };
  };
  const copyStatus = () =>
    formatInstallStatusDiagnosticReport(
      buildInstallStatusDiagnosticReport({
        now: Date.now(),
        viewKind: view.archived ? "archive" : view.preview ? "preview" : "current",
        headline: status.label,
        verdict: status.state,
        detail: summary,
        plan,
        focusedDevice,
        pollHealth: snapshot.pollHealth,
        laptop: {
          ...laptopSummary,
          phase: laptopPhase,
          progress: view.laptop?.progress,
          operationId: laptopOperationId,
          hasRecoveryDuty: view.laptop?.hasRecoveryDuty,
          desktop: snapshot.desktop,
          evidence: native.laptop,
          readOnly: view.deskReadOnly,
        },
        devices: choices.map((choice) => {
          const recovery = recoveryFor(choice);
          return {
            ...summaries.get(choice.environmentId)!,
            phase: choice.row?.phase,
            operationId: choice.row?.operationId,
            hasRecoveryDuty: choice.row?.hasRecoveryDuty,
            progress: choice.row?.progress,
            stages: choice.row?.stages,
            environmentId: choice.environmentId,
            label: choice.fullLabel,
            observation: choice.device,
            heardAt: choice.heardAt,
            lastObservedAt: choice.device?.lastObservedAt,
            lastJoinBlock: choice.lastJoinBlock,
            ...(!choice.join.selectable
              ? {
                  joinCode: choice.join.code,
                  joinCategory: choice.join.category,
                  joinReason: choice.join.reason,
                }
              : {}),
            selectedAttempt:
              view.archived && focusedDevice === choice.environmentId
                ? recovery.operation
                : undefined,
            cleanupInspection:
              recovery.cleanup === null || recovery.operationId === undefined
                ? undefined
                : { operationId: recovery.operationId, status: recovery.cleanup.inspection.status },
          };
        }),
      }),
    );
  const copyDetailButton = (
    <CopyStatusButton mode="labeled" size={actionSize} buildReport={copyStatus} />
  );
  const canCancelPlan =
    !editing && !view.archived && !view.preview && snapshot.native.view.cancelPlan === 1;
  const cancelPlan = () =>
    void perform("cancel-plan", async () => {
      if (binding === undefined) throw new Error("Install status is not connected.");
      const selection = store.historySelection();
      await readWritableTarget(binding, planTarget);
      if (
        !(await requestInlineConfirm("plan")(
          "Stop scheduling this plan? Already-issued work may finish. You can check its outcomes and recovery in Install status.",
        ))
      )
        return;
      let cancelledRevision = plan.revision;
      const { result } = await requestLatestPlan(async () => {
        cancelledRevision = (await readWritableTarget(binding, planTarget)).plan.revision;
        return {
          result: await requestInstallPlan(
            {
              type: "cancel-plan",
              planId: plan.planId,
              expectedRevision: cancelledRevision,
            },
            binding,
          ).catch(() => undefined),
        };
      });
      await confirmClosedPlan(
        binding,
        plan.planId,
        (closed) =>
          closed.cancelled === true &&
          (closed.cancelledFromRevision === undefined ||
            closed.cancelledFromRevision === cancelledRevision),
        result,
      );
      if (store.historySelection() === selection) {
        store.update({ previewSelection: [], previewLaptop: {}, error: null });
        store.open(true, plan.planId);
      }
    });
  const cancelButton = (
    <Button
      size={page ? "sm" : "micro"}
      variant={page ? "outline" : "ghost-muted"}
      disabled={pending.has("cancel-plan") || view.deskReadOnly}
      onClick={cancelPlan}
    >
      <T>Stop scheduling this plan</T>
    </Button>
  );
  // Each check is the same read a device's own refresh button performs.
  const refreshAll = () =>
    void perform("refresh-all", async () => {
      await performPanelAction("laptop", "check", targetFor("laptop"), binding);
      for (const choice of choices)
        if (choice.device !== undefined)
          await performPanelAction(
            choice.environmentId,
            "check",
            targetFor(choice.environmentId),
            binding,
          );
    });
  const startEdit = () => {
    cancelInlineInteractions();
    setLimitDraft(undefined);
    setDraft({
      planId: plan.planId,
      shown: plan,
      selected: new Set(selected),
      autoInstall: new Set(
        plan.devices
          .filter((d) => d.membership === "selected" && d.autoInstall === true)
          .map((d) => d.environmentId),
      ),
    });
  };
  const doneButton = (
    <Button
      variant={page ? "default" : "ghost"}
      size={page ? "sm" : "micro"}
      aria-label={gt`Done with update plan`}
      disabled={pending.has("dismiss")}
      onClick={() => void perform("dismiss", () => finishPlan(plan.planId, plan.revision, binding))}
    >
      <T>Done</T>
    </Button>
  );
  const selectDetail = (next: EnvironmentId | "laptop" | null) => {
    cancelInlineInteractions();
    // An unsaved migration limit belongs to Laptop's details and never follows elsewhere.
    if (next !== "laptop") setLimitDraft(undefined);
    setDetail(next);
  };
  const returnToOverview = () => {
    cancelInlineInteractions();
    setLimitDraft(undefined);
    setDetail(null);
    allDevicesButton.current?.focus();
  };
  const renderInlineConfirm = (scope: InlineConfirmScope, size: "micro" | "xs" | "sm") =>
    inlineConfirm?.scope === scope ? (
      <InlineConfirmationBox
        message={inlineConfirm.message}
        size={size}
        onConfirm={() => dismissInlineConfirm(true)}
        onCancel={() => dismissInlineConfirm(false)}
      />
    ) : null;
  const renderInlineRecovery = (scope: "laptop" | EnvironmentId, size: "micro" | "xs" | "sm") =>
    inlineRecovery?.scope === scope ? (
      <InlineRecoveryBox
        preflight={inlineRecovery.preflight}
        size={size}
        onChoose={(policy) => dismissInlineRecovery(policy)}
      />
    ) : null;
  const autoInstallableChoices = choices.filter((choice) =>
    canConfigureAutoInstall(choice, selected.has(choice.environmentId)),
  );
  const supportsLaptopOptions =
    !view.readOnly && !plan.hostOnly && native.view.laptopAutoInstall === 1;
  const exactLaptopBuild =
    plan.target.laptopArtifactId !== undefined &&
    plan.target.laptopArtifactId === snapshot.desktop?.jones?.provenance?.artifactId &&
    plan.target.version === snapshot.desktop?.jones?.provenance?.version &&
    plan.target.sourceSha === snapshot.desktop?.jones?.provenance?.sourceSha &&
    plan.target.sourceTree === snapshot.desktop?.jones?.provenance?.sourceTree;
  const canEnableLaptop =
    supportsLaptopOptions &&
    exactLaptopBuild &&
    plan.laptop.autoInstallHold === undefined &&
    snapshot.desktop?.jones?.stagedHandle === undefined &&
    ((availableLaptop?.download === true && snapshot.desktop?.jones?.phase === "available") ||
      (laptopOperation?.step === "download" &&
        (laptopPhase === "downloading" || laptopPhase === "verifying")));
  // A completed download can still be awaiting the native recovery check. Consent
  // remains revocable until the coordinator reserves the install and consumes it.
  const automaticReview =
    supportsLaptopOptions &&
    !canEnableLaptop &&
    laptopStageBlock === undefined &&
    plan.laptop.autoInstall === true &&
    plan.laptop.autoInstallHold === undefined &&
    laptopOperation?.step === "download" &&
    (laptopOperation.result?.status === "running" ||
      laptopOperation.result?.status === "completed");
  const canAutoInstallLaptop = canEnableLaptop || automaticReview;
  const laptopOptions = view.preview ? snapshot.previewLaptop : plan.laptop;
  const laptopChanges = editing ? draft!.laptop : undefined;
  const laptopAuto =
    canAutoInstallLaptop && (laptopChanges?.autoInstall ?? laptopOptions.autoInstall ?? false);
  const extendedMigration =
    laptopChanges?.extendedMigration ?? laptopOptions.extendedMigration ?? false;
  const updateLaptop = (change: InstallStatusSnapshot["previewLaptop"]) => {
    if (editing) setDraft({ ...draft!, laptop: { ...laptopChanges, ...change } });
    else saveInstallOptions("laptop:options", { laptop: change });
  };
  const optionsPending =
    pending.has("edit") ||
    pending.has("auto-install-all") ||
    pending.has("laptop:options") ||
    [...pending].some((key) => key.endsWith(":auto-install"));
  const laptopBusy =
    optionsPending || pending.has("laptop:download") || pending.has("laptop:install");
  const autoInstallCount = autoInstallableChoices.length + Number(canAutoInstallLaptop);
  const autoInstallEnabledCount =
    autoInstallableChoices.filter((choice) => autoInstallSet.has(choice.environmentId)).length +
    Number(laptopAuto);
  const autoInstallAllChecked =
    autoInstallCount > 0 && autoInstallEnabledCount === autoInstallCount;
  const autoInstallIndeterminate =
    autoInstallEnabledCount > 0 && autoInstallEnabledCount < autoInstallCount;
  const canChangeMigration =
    canEnableLaptop || (!automaticReview && exactLaptopBuild && availableLaptop?.install === true);
  const migration = migrationReview(native, snapshot.desktop?.jones?.provenance);
  const cliSeconds = view.preview ? migration?.seconds : undefined;
  // The migration limit is edited only on Laptop's own details, outside device editing.
  // A draft is never applied, or allowed to block an action, where it is not shown.
  const limitShown = focusedDevice === "laptop" && !editing && canChangeMigration;
  const migrationInput =
    limitShown && migration && limitDraft?.revision === plan.revision
      ? limitDraft.value
      : undefined;
  const migrationValue =
    migrationInput ??
    String(laptopOptions.migrationSeconds ?? (extendedMigration ? 1800 : (cliSeconds ?? 900)));
  const seconds = parseMigrationSeconds(migrationValue);
  const invalidMigration = migrationInput !== undefined && seconds === undefined;
  const unsavedLimit = !view.preview && migrationInput !== undefined;
  const changeLimit = (value: string) => {
    if (!view.preview) {
      setLimitDraft({ revision: plan.revision, value });
      return;
    }
    // Typing edits only the local preview. The start route revalidates it against native state.
    const current = store.get();
    if (current.previewId !== plan.planId) return;
    const migrationSeconds = parseMigrationSeconds(value);
    setLimitDraft(migrationSeconds === undefined ? { revision: plan.revision, value } : undefined);
    const {
      migrationSeconds: _previous,
      extendedMigration: _legacy,
      ...other
    } = current.previewLaptop;
    store.update({
      previewLaptop: migrationSeconds === undefined ? other : { ...other, migrationSeconds },
    });
  };
  const allLabel = editing
    ? gt`Auto-install all included devices`
    : gt`Auto-install all when downloaded`;
  const laptopBusyReason = optionsPending
    ? gt`Saving install options…`
    : laptopBusy
      ? gt`A Laptop update request is in progress.`
      : undefined;
  const laptopControls =
    supportsLaptopOptions &&
    laptopStageBlock === undefined &&
    (canChangeMigration || automaticReview || plan.laptop.autoInstallHold !== undefined) ? (
      <div
        className={cn(
          "min-w-0 space-y-1.5 text-muted-foreground [overflow-wrap:anywhere]",
          overview && "px-2 pb-2",
          page ? "text-xs" : "text-2xs",
        )}
      >
        {plan.laptop.autoInstallHold !== undefined ? (
          <p role="status" className="text-warning">
            {plan.laptop.autoInstallHold}
          </p>
        ) : automaticReview ? (
          <p role="status">
            <T>
              Checking the download for automatic installation. Jones Code may restart and interrupt
              active work.
            </T>
            {editing ? <T> Select Done to save changes before installation starts.</T> : null}
          </p>
        ) : !canAutoInstallLaptop && availableLaptop?.install ? (
          <p>
            <T>This build is already downloaded. Install it manually on Laptop.</T>
          </p>
        ) : null}
        {canAutoInstallLaptop ? (
          <UnavailableAction label={gt`Auto-install Laptop`} reason={laptopBusyReason}>
            <label
              className={cn(
                "flex cursor-pointer items-center gap-1.5",
                // On All it lines up with the other devices' compact auto-install checkboxes.
                overview
                  ? "w-fit pl-6 text-2xs text-muted-foreground hover:text-foreground"
                  : "text-foreground",
              )}
            >
              <Checkbox
                aria-label={gt`Auto-install Laptop`}
                checked={laptopAuto}
                disabled={laptopBusy}
                onCheckedChange={(checked) => updateLaptop({ autoInstall: checked === true })}
              />
              <span>
                {/* The overview row already names Laptop; its own details spell out when. */}
                {overview ? <T>Auto-install</T> : <T>Auto-install on Laptop when downloaded</T>}
              </span>
            </label>
          </UnavailableAction>
        ) : null}
        {limitShown ? (
          migration ? (
            <>
              <MigrationLimitInput
                value={migrationValue}
                onChange={changeLimit}
                disabled={laptopBusy}
                fromCli={
                  cliSeconds !== undefined &&
                  laptopOptions.migrationSeconds === undefined &&
                  migrationInput === undefined
                }
              />
              {unsavedLimit ? (
                <div className="flex flex-wrap gap-1">
                  <Button
                    size="micro"
                    variant="outline"
                    disabled={laptopBusy || invalidMigration}
                    onClick={() => {
                      if (seconds === undefined) return;
                      if (seconds === laptopOptions.migrationSeconds) setLimitDraft(undefined);
                      else updateLaptop({ migrationSeconds: seconds });
                    }}
                  >
                    <T>Save limit</T>
                  </Button>
                  <Button
                    size="micro"
                    variant="ghost"
                    disabled={laptopBusy}
                    onClick={() => setLimitDraft(undefined)}
                  >
                    <T>Cancel</T>
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            <UnavailableAction
              label={gt`Allow 30 minutes for Laptop migration`}
              reason={laptopBusyReason}
            >
              <label className="flex cursor-pointer items-center gap-1.5 text-foreground">
                <Checkbox
                  aria-label={gt`Allow 30 minutes for Laptop migration`}
                  checked={extendedMigration}
                  disabled={laptopBusy}
                  onCheckedChange={(checked) =>
                    updateLaptop({ extendedMigration: checked === true })
                  }
                />
                <span>
                  <T>Allow 30 minutes for this migration (normally 15)</T>
                </span>
              </label>
            </UnavailableAction>
          )
        ) : null}
      </div>
    ) : null;
  /** Laptop's download, install and stop for the open plan, at the row's or the card's size. */
  const laptopPlanActions = (size: "micro" | "xs" | "sm") =>
    view.readOnly || editing
      ? []
      : [
          ...(availableLaptop?.download
            ? [
                <Button
                  key="download"
                  size={size}
                  variant="outline"
                  disabled={laptopBusy || invalidMigration || unsavedLimit}
                  onClick={() => action("laptop", "download")}
                >
                  {view.laptop?.downloadLabel}
                </Button>,
              ]
            : []),
          ...(availableLaptop?.install && !automaticReview
            ? [
                <Button
                  key="install"
                  size={size}
                  variant="outline"
                  disabled={laptopBusy || invalidMigration || unsavedLimit}
                  onClick={() => action("laptop", "install")}
                >
                  <T>Install on Laptop</T>
                </Button>,
              ]
            : []),
          ...(availableLaptop?.stop && laptopOperationId !== undefined
            ? [
                <Button
                  key="stop"
                  size={size}
                  variant="outline"
                  disabled={pending.has("laptop:stop")}
                  onClick={() => stop("laptop", laptopId, laptopOperationId)}
                >
                  {pending.has("laptop:stop") ? "Requesting stop…" : "Stop download"}
                </Button>,
              ]
            : []),
        ];
  return (
    <section
      aria-label={gt`Install status`}
      data-install-status
      data-install-layout={layout}
      data-plan-id={plan.planId}
      data-plan-preview={view.preview || undefined}
      data-plan-state={status.state}
      className={
        page
          ? "flex min-h-0 flex-col gap-4 text-foreground"
          : "flex max-h-[min(26rem,45dvh)] min-h-0 shrink-0 flex-col rounded-xl border border-sidebar-border bg-sidebar text-sidebar-foreground"
      }
      onKeyDown={(event) => {
        // Escape inside a portaled popup closes only that popup.
        if (!event.currentTarget.contains(event.target as Node)) return;
        if (event.key === "Escape") {
          if (inlineConfirmRef.current !== null || inlineRecoveryRef.current !== null) {
            cancelInlineInteractions();
            return;
          }
          setDraft(null);
          if (!overview) returnToOverview();
        }
      }}
    >
      {page ? (
        <PageHeader
          onBack={onBack}
          badge={
            <StatusBadge tone={status.tone} data-plan-badge="">
              {status.label}
            </StatusBadge>
          }
          controls={
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={pending.has("refresh-all")}
                onClick={refreshAll}
              >
                <RefreshCwIcon aria-hidden />
                {pending.has("refresh-all") ? <T>Refreshing…</T> : <T>Refresh all</T>}
              </Button>
              {overview ? copyDetailButton : null}
              {!view.readOnly && !editing ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={invalidMigration || unsavedLimit}
                  onClick={startEdit}
                >
                  <T>Edit devices</T>
                </Button>
              ) : null}
              {canCancelPlan ? cancelButton : null}
              {complete ? doneButton : null}
            </>
          }
        >
          <div
            data-plan-banner={status.state}
            className={cn(
              "flex flex-wrap items-center justify-between gap-x-6 gap-y-2 rounded-xl border px-4 py-3",
              status.state === "canceled" || status.state === "recovery"
                ? "border-warning/30 bg-warning/8"
                : "border-border/80 bg-card",
            )}
          >
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-semibold text-foreground">{bannerTitle}</p>
              {bannerSummary === undefined ? null : (
                <p className="text-sm text-muted-foreground" data-install-summary>
                  {bannerSummary}
                </p>
              )}
            </div>
            <p className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <span>{view.preview ? <T>Available build</T> : <T>Target build</T>}</span>
              <span className="rounded-md bg-muted/60 px-1.5 py-0.5 font-mono text-foreground">
                {plan.target.version}
              </span>
              <TechnicalDetails
                label={gt`Technical details for the target build`}
                details={buildDetails({}, plan.target, gt)}
              />
            </p>
          </div>
        </PageHeader>
      ) : (
        <header
          className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)_2.5rem_auto] grid-rows-[2.25rem_auto] items-center gap-x-1 px-2"
          data-install-header
        >
          <h2 className="whitespace-nowrap text-xs font-medium" data-install-title>
            <T>Install status</T>
          </h2>
          <span className="flex min-w-0 items-center gap-1">
            {status.state === "active" ? null : (
              <StatusBadge tone={status.tone} data-plan-badge="">
                {status.label}
              </StatusBadge>
            )}
          </span>
          <span
            data-install-done-slot
            aria-hidden={!complete}
            inert={!complete}
            style={{ visibility: complete ? "visible" : "hidden" }}
            className="flex w-10 justify-end"
          >
            {doneButton}
          </span>
          <span className="flex items-center justify-end">
            <CopyStatusButton mode="icon" buildReport={copyStatus} />
            {onExpand === undefined ? null : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-micro"
                      aria-label={gt`Open Install status full view`}
                      data-install-expand
                      onClick={onExpand}
                    />
                  }
                >
                  <Maximize2Icon className="size-3" />
                </TooltipTrigger>
                <TooltipPopup>
                  <T>Expand install status</T>
                </TooltipPopup>
              </Tooltip>
            )}
            <Button
              variant="ghost-muted"
              size="icon-micro"
              aria-label={snapshot.collapsed ? "Expand Install status" : "Collapse Install status"}
              aria-expanded={!snapshot.collapsed}
              data-install-chevron
              onClick={collapse}
            >
              <ChevronDownIcon className={cn("size-3.5", snapshot.collapsed && "-rotate-90")} />
            </Button>
            <Button
              variant="ghost-muted"
              size="icon-micro"
              aria-label="Hide Install status"
              onClick={() => {
                cancelInlineInteractions();
                setDraft(null);
                setDetail(null);
                store.update({ open: false });
              }}
            >
              <XIcon className="size-3.5" />
            </Button>
          </span>
          {/* The summary gets its own line so the header controls never clip it. */}
          <p
            className="col-span-full -mt-0.5 pb-1.5 text-2xs leading-4 text-muted-foreground"
            data-install-summary
          >
            {summary}
          </p>
        </header>
      )}
      {page || !snapshot.collapsed ? (
        <div
          className={
            page
              ? "space-y-3"
              : "min-h-0 overflow-y-auto overscroll-contain px-1 pb-1 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          }
          data-install-body
        >
          {page && !editing ? (
            <HistoryNavigation
              store={store}
              snapshot={snapshot}
              binding={binding}
              preview={view.preview}
              displayedPlan={plan.planId}
              page
            />
          ) : null}
          {!editing ? (
            <nav
              aria-label="Install status views"
              className={cn("flex flex-wrap gap-0.5", page ? "pb-1" : "px-1 pb-1")}
            >
              <DeviceViewButton
                buttonRef={allDevicesButton}
                label="All"
                accessibleLabel="All devices"
                selected={overview}
                page={page}
                onClick={() => selectDetail(null)}
              />
              <DeviceViewButton
                label="Laptop"
                selected={focusedDevice === "laptop"}
                page={page}
                onClick={() => selectDetail("laptop")}
              />
              {choices.map(({ environmentId, label, fullLabel }) => (
                <DeviceViewButton
                  key={environmentId}
                  label={label}
                  title={fullLabel}
                  selected={focusedDevice === environmentId}
                  page={page}
                  onClick={() => selectDetail(environmentId)}
                />
              ))}
            </nav>
          ) : null}
          {!overview ? (
            <div className="px-1">
              <Button variant="ghost-muted" size="micro" onClick={returnToOverview}>
                <ChevronLeftIcon aria-hidden className="size-3" />
                Back to all devices
              </Button>
            </div>
          ) : null}
          {overview && !editing && !page ? (
            <HistoryNavigation
              store={store}
              snapshot={snapshot}
              binding={binding}
              preview={view.preview}
              displayedPlan={plan.planId}
            />
          ) : null}
          {page ? renderInlineConfirm("plan", actionSize) : null}
          {!editing && !view.preview ? (
            <ManualInstallClosure
              store={store}
              plan={plan}
              readOnly={view.readOnly}
              confirm={requestInlineConfirm("manual-closure")}
            >
              {renderInlineConfirm("manual-closure", page ? "sm" : "micro")}
            </ManualInstallClosure>
          ) : null}
          {overview && !view.readOnly && autoInstallCount > 0 ? (
            <div
              data-install-auto-bar=""
              className={cn(
                "flex min-h-7 items-center gap-2 px-2 pb-1 text-muted-foreground",
                page ? "text-xs" : "text-2xs",
              )}
            >
              <UnavailableAction label={allLabel} reason={laptopBusyReason}>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-foreground">
                  <Checkbox
                    aria-label={allLabel}
                    checked={autoInstallAllChecked}
                    indeterminate={autoInstallIndeterminate}
                    disabled={laptopBusy}
                    onCheckedChange={(checked) => {
                      const enable = checked === true;
                      const targets = autoInstallableChoices.map((c) => c.environmentId);
                      if (editing) {
                        const next = new Set(draft!.autoInstall);
                        for (const id of targets) {
                          if (enable) next.add(id);
                          else next.delete(id);
                        }
                        setDraft({
                          ...draft!,
                          autoInstall: next,
                          ...(canAutoInstallLaptop
                            ? { laptop: { ...laptopChanges, autoInstall: enable } }
                            : {}),
                        });
                      } else {
                        saveInstallOptions("auto-install-all", {
                          targets,
                          enabled: enable,
                          ...(canEnableLaptop || (automaticReview && !enable)
                            ? { laptop: { autoInstall: enable } }
                            : {}),
                        });
                      }
                    }}
                  />
                  <span>
                    {autoInstallIndeterminate ? (
                      <T>
                        Auto-install all when downloaded (<Var>{autoInstallEnabledCount}</Var> of{" "}
                        <Var>{autoInstallCount}</Var>)
                      </T>
                    ) : (
                      <T>Auto-install all when downloaded</T>
                    )}
                  </span>
                </label>
              </UnavailableAction>
            </div>
          ) : null}
          {overview ? (
            <div className={page ? CARD_CLASS : undefined} data-device-card="Laptop">
              <button
                type="button"
                className={rowClass}
                disabled={editing}
                onClick={() => selectDetail("laptop")}
                aria-expanded={false}
                aria-label="Laptop update details"
              >
                <span className="flex w-full min-w-0 items-center gap-2">
                  <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate font-medium">Laptop</span>
                  {laptopAuto ? <AutoInstallBadge /> : null}
                  <StatusBadge tone={laptopSummary.tone} className="ml-auto" data-row-status="">
                    {laptopSummary.headline}
                  </StatusBadge>
                  {!editing ? (
                    <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" />
                  ) : null}
                </span>
                <RowDetail
                  text={laptopSummary.detail}
                  headline={laptopSummary.headline}
                  timer={view.laptop?.progress?.active ? view.laptop.progress : undefined}
                />
              </button>
              {laptopControls}
              {laptopPlanActions("micro").length > 0 ? (
                <div className="flex flex-wrap gap-1 px-2 pb-2">{laptopPlanActions("micro")}</div>
              ) : null}
              {inlineConfirm?.scope === "laptop" || inlineRecovery?.scope === "laptop" ? (
                <div className="px-2 pb-2">
                  {renderInlineConfirm("laptop", page ? "sm" : "micro")}
                  {renderInlineRecovery("laptop", page ? "sm" : "micro")}
                </div>
              ) : null}
            </div>
          ) : focusedDevice === "laptop" ? (
            <div className={detailCardClass} data-device-card="Laptop" data-device-detail="">
              <div className="flex min-w-0 items-center gap-2" data-detail-heading>
                <LaptopIcon aria-hidden className={detailIconClass} />
                <button
                  type="button"
                  className={detailNameClass}
                  disabled={editing}
                  onClick={returnToOverview}
                  aria-expanded
                  aria-label={gt`Laptop update details`}
                >
                  <T>Laptop</T>
                </button>
                <TechnicalDetails
                  label={gt`Technical details for Laptop`}
                  details={laptopDetails}
                />
                {page ? copyDetailButton : null}
                {laptopAuto ? <AutoInstallBadge /> : null}
                <StatusBadge tone={laptopSummary.tone} className="ml-auto" data-row-status="">
                  {laptopSummary.headline}
                </StatusBadge>
              </div>
              <div aria-label="Laptop update status" className={detailBodyClass}>
                <RowDetail
                  primary
                  text={laptopSummary.detail}
                  headline={laptopSummary.headline}
                  timer={view.laptop?.progress?.active ? view.laptop.progress : undefined}
                />
                <DetailMeta page={page}>
                  {view.archived ? (
                    <RunningBuild
                      version={laptopRunning.version}
                      source={laptopRunning.source}
                      targetSource={plan.target.sourceSha}
                      fresh={snapshot.native.readOnly === undefined}
                    />
                  ) : null}
                </DetailMeta>
                {view.laptop?.progress ? (
                  <DetailSteps>
                    <ProgressSteps progress={view.laptop.progress} />
                  </DetailSteps>
                ) : null}
                <DetailCallout tone={calloutTone(laptopSummary.tone)}>
                  {/* A verified build supersedes an earlier attempt; its message stays in details. */}
                  {laptopOperation?.result?.message &&
                  laptopPhase !== "verified" &&
                  laptopOperation.result.message !== laptopSummary.detail ? (
                    <p>{laptopOperation.result.message}</p>
                  ) : null}
                  {!view.archived && gateIssue !== undefined ? <p>{gateIssue.reason}</p> : null}
                  {reopenToCheckInstall ? (
                    <p>{LAPTOP_REOPEN_TO_CHECK_INSTALL}</p>
                  ) : view.laptop?.phase === "held" ? (
                    <p>
                      {view.archived
                        ? "Check the Laptop outcome to update this history entry."
                        : plan.laptop.operations.at(-1)?.step === "install"
                          ? "Check the running Laptop build. If it matches the plan and passes verification, the other devices can continue."
                          : "Check whether the previous download has finished or stopped."}
                    </p>
                  ) : null}
                </DetailCallout>
                {laptopControls}
                <DetailActions>
                  {page ? null : copyDetailButton}
                  {laptopPlanActions(actionSize)}
                  {archivedLaptopStop && laptopOperationId !== undefined ? (
                    <Button
                      variant="outline"
                      size={actionSize}
                      disabled={!canRecoverHistory || pending.has("laptop:stop")}
                      onClick={() => stop("laptop", laptopId, laptopOperationId)}
                    >
                      Stop this download
                    </Button>
                  ) : null}
                  {availableLaptop?.abandon || archivedLaptopAbandon ? (
                    <Button
                      variant="outline"
                      size={actionSize}
                      disabled={
                        pending.has("laptop:abandon-stage") || (view.archived && !canRecoverHistory)
                      }
                      onClick={() => {
                        const creator = plan.laptop.operations.findLast(
                          (op) => op.step === "download",
                        );
                        const operationId = archivedLaptopAbandon
                          ? pendingLaptopAbandonment?.operationId
                          : creator?.operationId;
                        const stagedHandle = archivedLaptopAbandon
                          ? pendingLaptopAbandonment?.handle
                          : creator?.createdStagedHandle;
                        if (operationId === undefined || stagedHandle === undefined) return;
                        void perform("laptop:abandon-stage", () =>
                          performPanelAction(
                            "laptop",
                            "abandon-stage",
                            {
                              ...planTarget,
                              operationId,
                              stagedHandle,
                              laptopEnvironmentId: laptopId,
                            },
                            binding,
                            interactionOverridesFor("laptop"),
                          ),
                        );
                      }}
                    >
                      {archivedLaptopAbandon
                        ? "Resume staged update retirement"
                        : plan.laptop.stageAbandonment?.status === "pending"
                          ? "Abandoning staged update…"
                          : plan.laptop.stageAbandonment?.status === "unconfirmed"
                            ? "Retry abandoning staged update"
                            : "Abandon staged update"}
                    </Button>
                  ) : null}
                  {!view.readOnly &&
                  plan.laptop.stageAbandonment?.status === "retired" &&
                  availableLaptop?.download !== true &&
                  installPlanServices()?.services.bridge.checkForUpdate !== undefined ? (
                    <Button
                      variant="outline"
                      size={actionSize}
                      disabled={pending.has("laptop:check-build")}
                      onClick={() => action("laptop", "check-build")}
                    >
                      Check for builds
                    </Button>
                  ) : null}
                  {canCheckLaptop ? (
                    <Button
                      variant="outline"
                      size={actionSize}
                      disabled={pending.has("laptop:check")}
                      onClick={() => action("laptop", "check")}
                    >
                      {pending.has("laptop:check")
                        ? "Checking outcome…"
                        : view.laptop?.phase === "held" ||
                            reopenToCheckInstall ||
                            (view.archived && view.laptop?.hasRecoveryDuty)
                          ? "Check update outcome"
                          : "Refresh now"}
                    </Button>
                  ) : null}
                </DetailActions>
                {renderInlineConfirm("laptop", actionSize)}
                {renderInlineRecovery("laptop", actionSize)}
              </div>
            </div>
          ) : null}
          {overview ? (
            <div
              data-install-gate
              className={cn(
                "flex min-h-8 items-center gap-1.5 border-t border-dashed border-sidebar-border px-2 text-muted-foreground",
                page ? "text-xs" : "text-2xs",
              )}
            >
              <Clock3Icon className="size-3 shrink-0" />
              <span className={cn("min-w-0 flex-1", !page && "truncate")}>
                {view.archived
                  ? "Scheduling for this plan is closed"
                  : gatePaused
                    ? "Other devices paused · waiting for Laptop verification"
                    : gateIssue !== undefined
                      ? "Other devices won’t start"
                      : plan.laptop.gate !== undefined
                        ? INSTALL_PLAN_GO
                        : INSTALL_PLAN_WAIT}
              </span>
              {!view.readOnly ? (
                <span className="flex shrink-0 items-center">
                  {editing ? (
                    <>
                      <Button
                        variant="ghost-muted"
                        size="micro"
                        onClick={() =>
                          setDraft({
                            ...draft!,
                            selected: new Set(
                              choices
                                .filter((c) =>
                                  c.locked
                                    ? selected.has(c.environmentId)
                                    : c.selection !== undefined,
                                )
                                .map((c) => c.environmentId),
                            ),
                          })
                        }
                      >
                        All
                      </Button>
                      <Button
                        variant="ghost-muted"
                        size="micro"
                        onClick={() => {
                          const nextSelected = new Set(
                            choices
                              .filter((c) => c.locked && selected.has(c.environmentId))
                              .map((c) => c.environmentId),
                          );
                          setDraft({
                            ...draft!,
                            selected: nextSelected,
                            autoInstall: new Set(
                              [...draft!.autoInstall].filter((id) => nextSelected.has(id)),
                            ),
                          });
                        }}
                      >
                        None
                      </Button>
                      <Button
                        variant="ghost-muted"
                        size="micro"
                        disabled={pending.has("edit")}
                        onClick={editDone}
                      >
                        Done
                      </Button>
                      <Button
                        variant="ghost-muted"
                        size="micro"
                        disabled={pending.has("edit")}
                        onClick={() => setDraft(null)}
                      >
                        Cancel
                      </Button>
                    </>
                  ) : page ? null : (
                    <Button variant="ghost-muted" size="micro" onClick={startEdit}>
                      Edit
                    </Button>
                  )}
                </span>
              ) : null}
            </div>
          ) : null}
          <ul
            className={cn(
              "m-0 list-none p-0",
              page && overview && "grid grid-cols-1 gap-2 lg:grid-cols-2",
            )}
          >
            {choices.map((choice) => {
              const { environmentId, label, row, device, silent, lineText } = choice;
              if (!overview && focusedDevice !== environmentId) return null;
              const included = selected.has(environmentId) && !(editing && choice.recoveryHeld);
              const rowSummary: StatusSummary = editing
                ? included
                  ? { tone: "info", headline: gt`Included` }
                  : // The reason shows below the row, linked to the checkbox.
                    { tone: "neutral", headline: gt`Not in plan` }
                : summaries.get(environmentId)!;
              const timer =
                !editing && !silent && row?.attemptText === undefined && row?.progress?.active
                  ? row.progress
                  : undefined;
              const open = focusedDevice === environmentId;
              const held =
                row?.phase === "held" ||
                row?.phase === "unknown" ||
                (row?.launcherOutcomeUnconfirmed === true && !row.settled);
              const { member } = choice;
              const {
                enrollment,
                canInspect,
                recoveryReason,
                stopReason,
                cleanupReason,
                outstanding,
                operation,
                operationId,
                receipt,
                attemptCleanup,
                cleanupTarget,
                inspectKey,
                cleanup,
                stopAvailable,
                fenceArchived,
                fenceReason,
              } = recoveryFor(choice);
              const setupUnconfirmed =
                operation?.step === "directive" && operationOutstanding(operation);
              const launcherUnconfirmed =
                operation?.step === "install" && receipt?.code === "launcher-unconfirmed";
              const routeMessage =
                enrollment === "route-changed" &&
                member?.membership === "selected" &&
                receipt?.code !== "admission-route-changed"
                  ? operationAdmissionMessage("admission-route-changed", messages)
                  : undefined;
              const rowMatchesAttempt = row?.operationId === operationId;
              const receiptMessage =
                rowMatchesAttempt && row?.runsNewerBuild
                  ? undefined
                  : (operationAdmissionMessage(receipt?.code, messages) ?? receipt?.message);
              const attemptHeld = rowMatchesAttempt
                ? held
                : operation !== undefined &&
                  operationOutstanding(operation) &&
                  (receipt === undefined || receipt.phase === "held" || launcherUnconfirmed);
              const abandonTarget = deviceAbandonTarget(plan, environmentId, view.archived);
              const resumeArchived =
                archivedRecovery && outstanding.length === 0 && abandonTarget?.resume === true;
              const recoveryDescription = `${descriptionId}-recovery-${environmentId}`;
              const focusedAttempt =
                view.archived && open && !rowMatchesAttempt && operation !== undefined;
              const checkboxDisabled =
                choice.locked || (!included && choice.selection === undefined);
              const shownSummary: StatusSummary = focusedAttempt
                ? { tone: "warning", headline: gt`Needs review`, detail: gt`Recovery pending` }
                : rowSummary;
              const { lastJoinBlock } = choice;
              const deviceDetails: TechnicalDetail[] = [
                { label: gt`Device`, value: choice.fullLabel },
                { label: gt`Environment ID`, value: environmentId },
                ...(operationId === undefined
                  ? []
                  : [{ label: gt`Operation ID`, value: operationId }]),
                ...(receipt?.code === undefined
                  ? []
                  : [{ label: gt`Status code`, value: receipt.code }]),
                {
                  label: gt`Plan membership`,
                  value:
                    member === undefined
                      ? gt`Not in this plan`
                      : member.membership === "removed"
                        ? member.operations.length === 0
                          ? gt`Removed before starting`
                          : gt({ context: "plan membership" })`Removed`
                        : gt({ context: "plan membership" })`Selected`,
                  copy: false,
                },
                ...(row === undefined
                  ? []
                  : [{ label: gt`Plan step`, value: row.phase, copy: false }]),
                ...buildDetails(
                  {
                    version: device?.observation.state?.currentVersion,
                    source: device?.observation.state?.installedSource?.sha,
                  },
                  plan.target,
                  gt,
                ),
                ...(choice.heardAt === undefined
                  ? []
                  : [
                      {
                        label: gt`Last heard`,
                        value: formatHeard(choice.heardAt, gt),
                        copy: false,
                      },
                    ]),
                ...(lastJoinBlock === undefined
                  ? []
                  : [
                      {
                        label: gt`Last join check`,
                        value:
                          lastJoinBlock.clearedAt === undefined
                            ? gt`${{ code: lastJoinBlock.code }} · Active since ${{ time: joinCheckTime.format(new Date(lastJoinBlock.firstSeenAt)) }}`
                            : gt`${{ code: lastJoinBlock.code }} · Cleared at ${{ time: joinCheckTime.format(new Date(lastJoinBlock.clearedAt)) }}`,
                        copy: false,
                      },
                    ]),
              ];
              const includeCheckbox = editing ? (
                <UnavailableAction
                  reason={checkboxDisabled ? choice.reason : undefined}
                  label={gt`Include ${{ label }}`}
                  descriptionId={`${descriptionId}-${environmentId}`}
                >
                  <Checkbox
                    aria-label={gt`Include ${{ label }}`}
                    checked={included}
                    disabled={checkboxDisabled}
                    aria-describedby={
                      choice.reason === undefined ? undefined : `${descriptionId}-${environmentId}`
                    }
                    className={open ? undefined : "ml-2"}
                    onCheckedChange={(checked) => {
                      const next = new Set(selected);
                      const nextAuto = new Set(draft!.autoInstall);
                      if (checked) next.add(environmentId);
                      else {
                        next.delete(environmentId);
                        nextAuto.delete(environmentId);
                      }
                      setDraft({ ...draft!, selected: next, autoInstall: nextAuto });
                    }}
                  />
                </UnavailableAction>
              ) : null;
              const statusBadge = (
                <StatusBadge
                  tone={shownSummary.tone}
                  className="ml-auto"
                  data-row-status=""
                  data-liveness={choice.liveness.kind}
                  data-attention={choice.attention.kind}
                >
                  {shownSummary.headline}
                </StatusBadge>
              );
              const recoveryJump =
                !editing && choice.recoveryHeld ? (
                  choice.recoveryPlanId === undefined ? (
                    <p>
                      <T>Open Recovery history above to review the older update.</T>
                    </p>
                  ) : (
                    <Button
                      variant={open ? "outline" : "link"}
                      size={open ? actionSize : "micro"}
                      data-recovery-jump
                      onClick={() => {
                        store.update({ error: null });
                        store.open(true, choice.recoveryPlanId, environmentId);
                      }}
                    >
                      <T>
                        Review <Var>{label}</Var> in Recovery history
                      </T>
                    </Button>
                  )
                ) : null;
              const attentionLine =
                !editing &&
                (choice.attention.kind === "quiet" || choice.attention.kind === "stalled") ? (
                  <p
                    className={cn(
                      "flex items-center gap-1",
                      !open && "px-3 pb-1 text-2xs text-muted-foreground",
                    )}
                    role="status"
                    data-attention-line={choice.attention.kind}
                  >
                    {choice.attention.kind === "stalled" ? (
                      <TriangleAlertIcon className="size-3 shrink-0 text-warning/70" />
                    ) : null}
                    {choice.attention.text}
                  </p>
                ) : null;
              const editReason =
                editing && choice.reason !== undefined ? (
                  <p
                    id={`${descriptionId}-${environmentId}`}
                    className={open ? undefined : "px-2 pb-1 text-2xs text-muted-foreground"}
                  >
                    {choice.reason}
                  </p>
                ) : null;
              const autoInstallAllowed =
                !view.readOnly && canConfigureAutoInstall(choice, included);
              const autoInstallChecked = autoInstallSet.has(environmentId);
              const autoInstallHold = autoInstallHoldFor(choice);
              // Saves at once outside editing; while editing, Done saves it with the membership.
              const setAutoInstall = (checked: boolean) => {
                if (!editing) {
                  saveInstallOptions(`${environmentId}:auto-install`, {
                    targets: [environmentId],
                    enabled: checked,
                  });
                  return;
                }
                const next = new Set(draft!.autoInstall);
                if (checked) next.add(environmentId);
                else next.delete(environmentId);
                setDraft({ ...draft!, autoInstall: next });
              };
              const autoInstallBadge =
                autoInstallAllowed && autoInstallChecked && autoInstallHold === undefined ? (
                  <AutoInstallBadge />
                ) : null;
              const checkLabel = pending.has(`${environmentId}:check`)
                ? "Checking…"
                : setupUnconfirmed
                  ? "Check setup status"
                  : attemptHeld ||
                      launcherUnconfirmed ||
                      (view.archived && operationId !== undefined)
                    ? "Check update outcome"
                    : "Refresh now";
              const voidLabel = setupUnconfirmed ? gt`Void old setup` : gt`Void old request`;
              if (open)
                return (
                  <li
                    key={environmentId}
                    className={detailCardClass}
                    data-device-row={environmentId}
                    data-device-card={label}
                    data-device-detail=""
                  >
                    <div className="flex min-w-0 items-center gap-2" data-detail-heading>
                      {includeCheckbox}
                      <MonitorIcon aria-hidden className={detailIconClass} />
                      <button
                        type="button"
                        className={cn(detailNameClass, !included && "text-muted-foreground")}
                        disabled={pending.has("edit")}
                        aria-label={gt`${{ label }} update details`}
                        aria-expanded
                        data-held={(focusedAttempt ? attemptHeld : held) || undefined}
                        onClick={() => {
                          if (editing) setDraft(null);
                          returnToOverview();
                        }}
                      >
                        {label}
                      </button>
                      <TechnicalDetails
                        label={gt`Technical details for ${{ label }}`}
                        details={deviceDetails}
                      />
                      {page ? copyDetailButton : null}
                      {autoInstallBadge}
                      {statusBadge}
                    </div>
                    <div className={detailBodyClass} aria-label={`${label} update status`}>
                      <RowDetail
                        primary
                        text={shownSummary.detail}
                        headline={shownSummary.headline}
                        timer={focusedAttempt ? undefined : timer}
                      />
                      <DetailMeta page={page}>
                        {view.archived ? (
                          <RunningBuild
                            version={device?.observation.state?.currentVersion}
                            source={device?.observation.state?.installedSource?.sha}
                            targetSource={plan.target.sourceSha}
                            fresh={device?.observation.freshness === "fresh"}
                          />
                        ) : null}
                        {device === undefined ? null : <HeardAgo at={choice.heardAt} />}
                        {choice.checkLine === undefined ? null : <p>{choice.checkLine}</p>}
                        {attentionLine}
                      </DetailMeta>
                      {outstanding.length > 1 && operationId !== undefined ? (
                        <label className="block space-y-1">
                          <span className="font-medium text-foreground">
                            <T>Update attempt</T>
                          </span>
                          <select
                            value={operationId}
                            className="block w-full rounded-md border border-border bg-background px-2 py-1 text-foreground"
                            onChange={(event) => {
                              const id = event.currentTarget.value;
                              setAttemptChoices((choices) =>
                                new Map(choices).set(environmentId, id),
                              );
                            }}
                          >
                            {outstanding.map((item) => (
                              <option key={item.operationId} value={item.operationId}>
                                {messages(
                                  item.step === "directive"
                                    ? msg`Setup · ${{ operationId: item.operationId }}`
                                    : item.step === "download"
                                      ? msg`Download · ${{ operationId: item.operationId }}`
                                      : msg`Install · ${{ operationId: item.operationId }}`,
                                )}
                              </option>
                            ))}
                          </select>
                        </label>
                      ) : null}
                      {row !== undefined && stageTimelineHasData(row.stages) ? (
                        <DetailSteps>
                          <StageTimeline
                            timeline={row.stages}
                            page={page}
                            deviceLabel={label}
                            selectedOperationId={view.archived ? operationId : undefined}
                            onSelectOperation={
                              view.archived
                                ? (id) =>
                                    setAttemptChoices((choices) =>
                                      new Map(choices).set(environmentId, id),
                                    )
                                : undefined
                            }
                          />
                        </DetailSteps>
                      ) : null}
                      <DetailNotes>
                        {rowMatchesAttempt && row?.attemptText ? (
                          <p>{withoutStatusCode(row.attemptText, row.code)}</p>
                        ) : null}
                        {rowMatchesAttempt &&
                        row?.queueReason !== undefined &&
                        row.queueReason !== lineText &&
                        row.queueReason !== rowSummary.detail ? (
                          <p>{row.queueReason}</p>
                        ) : null}
                        {device?.observation.freshness !== "fresh" ? (
                          <p>{device?.observation.message ?? "Fresh status unavailable."}</p>
                        ) : null}
                        {!editing && row?.sourceText && shownSummary.tone !== "success" ? (
                          <p>{row.sourceText}</p>
                        ) : null}
                      </DetailNotes>
                      <DetailCallout tone={calloutTone(shownSummary.tone)}>
                        {attemptHeld || (view.archived && setupUnconfirmed) ? (
                          <p className="text-foreground">
                            {setupUnconfirmed
                              ? view.archived
                                ? gt`Check whether this old setup ever ran, or void it so a delayed copy can never apply later.`
                                : "The host has yet to confirm its update setup. The plan is still at setup for this device."
                              : receipt?.code === "cleanup-unconfirmed"
                                ? "Inspect cleanup to check whether the disk image from this attempt is still attached."
                                : "The host has yet to confirm the outcome of this attempt. Check the operation receipt. If the hold remains, open Connections for this host."}
                          </p>
                        ) : null}
                        {receiptMessage ? <p>{receiptMessage}</p> : null}
                        {routeMessage ? <p>{routeMessage}</p> : null}
                        {operation !== undefined && operationHasUnverifiedUnsupported(operation) ? (
                          <p>
                            <T>
                              Check the exact operation receipt to confirm what the host recorded.
                            </T>
                          </p>
                        ) : null}
                        {receipt?.stop?.result === "too-late" ? (
                          <p>The download completed before Stop. Review installation separately.</p>
                        ) : receipt?.stop?.result === "not-stoppable-phase" ? (
                          <p>This phase cannot be stopped. Read the operation outcome.</p>
                        ) : null}
                        {autoInstallHold !== undefined ? (
                          <p data-auto-install-hold="">
                            <T>
                              Auto-install paused: <Var>{autoInstallHold.reason}</Var> Click Install
                              to review manually.
                            </T>
                          </p>
                        ) : null}
                        {recoveryJump === null ? null : <p>{recoveryJump}</p>}
                        {editReason}
                        {recoveryReason !== undefined && resumeArchived ? (
                          <p id={recoveryDescription}>{recoveryReason}</p>
                        ) : null}
                        {cleanupTarget !== undefined &&
                        canInspect &&
                        cleanupReason !== undefined ? (
                          <p id={`${recoveryDescription}-cleanup`}>{cleanupReason}</p>
                        ) : null}
                        {stopAvailable && stopReason !== undefined ? (
                          <p id={`${recoveryDescription}-stop`}>{stopReason}</p>
                        ) : null}
                        {fenceArchived && fenceReason !== undefined ? (
                          <p id={`${recoveryDescription}-fence`}>{fenceReason}</p>
                        ) : null}
                      </DetailCallout>
                      <DetailCallout tone="neutral">
                        {operation?.directiveFence === undefined ? null : (
                          <p>
                            {operation.directiveFence.outcome === "fenced"
                              ? gt`The old setup is void. The device will never apply it.`
                              : gt`The host confirmed that a later setup replaced the old one.`}
                          </p>
                        )}
                        {cleanup !== null ? (
                          <p role="status">
                            {cleanup.recovery === "unproved"
                              ? "Cleanup release is unconfirmed. Check the update outcome before trying again."
                              : cleanup.recovery === "released"
                                ? "The host released the cleanup hold. The exact receipt is saved in this plan."
                                : cleanup.recovery === "released-plan-unconfirmed"
                                  ? "The host released the cleanup hold. Check the update outcome to refresh this plan."
                                  : cleanupInspectionMessage(cleanup.inspection, gt)}
                          </p>
                        ) : null}
                      </DetailCallout>
                      {autoInstallAllowed ? (
                        <div className="pt-0.5" data-device-auto-install={environmentId}>
                          <UnavailableAction
                            label={gt`Auto-install ${{ label }}`}
                            reason={laptopBusyReason}
                          >
                            <label className="inline-flex cursor-pointer items-center gap-1.5 text-foreground">
                              <Checkbox
                                aria-label={gt`Auto-install ${{ label }}`}
                                checked={autoInstallChecked}
                                disabled={laptopBusy}
                                onCheckedChange={(checked) => setAutoInstall(checked === true)}
                              />
                              <span>
                                <T>Auto-install when downloaded</T>
                              </span>
                            </label>
                          </UnavailableAction>
                        </div>
                      ) : null}
                      {!view.readOnly || view.archived || view.deskReadOnly ? (
                        <DetailActions>
                          {page ? null : copyDetailButton}
                          {inspectKey !== null && cleanupTarget !== undefined && canInspect ? (
                            <UnavailableAction
                              reason={cleanupReason}
                              label={gt`Inspect cleanup`}
                              descriptionId={`${recoveryDescription}-cleanup`}
                            >
                              <Button
                                variant="outline"
                                size={actionSize}
                                disabled={pending.has(inspectKey) || cleanupReason !== undefined}
                                aria-describedby={
                                  cleanupReason === undefined
                                    ? undefined
                                    : `${recoveryDescription}-cleanup`
                                }
                                onClick={() =>
                                  void perform(inspectKey, async () => {
                                    setCleanupInspection(null);
                                    const inspection = await inspectPanelCleanup(
                                      cleanupTarget,
                                      binding,
                                    );
                                    setCleanupInspection({ key: inspectKey, inspection });
                                  })
                                }
                              >
                                {pending.has(inspectKey)
                                  ? "Inspecting cleanup…"
                                  : "Inspect cleanup"}
                              </Button>
                            </UnavailableAction>
                          ) : null}
                          {inspectKey !== null &&
                          attemptCleanup !== undefined &&
                          cleanupTarget !== undefined &&
                          canInspect &&
                          cleanup?.inspection.recoveryToken !== undefined ? (
                            <UnavailableAction
                              reason={cleanupReason}
                              label={gt`Recover cleanup`}
                              descriptionId={`${recoveryDescription}-cleanup`}
                            >
                              <Button
                                variant="outline"
                                size={actionSize}
                                disabled={pending.has(inspectKey) || cleanupReason !== undefined}
                                aria-describedby={
                                  cleanupReason === undefined
                                    ? undefined
                                    : `${recoveryDescription}-cleanup`
                                }
                                onClick={() => {
                                  void perform(inspectKey, async () => {
                                    const recovery = await recoverPanelCleanup(
                                      cleanupTarget,
                                      attemptCleanup.receipt,
                                      cleanup.inspection,
                                      binding,
                                      interactionOverridesFor(environmentId),
                                    );
                                    if (recovery !== "cancelled") {
                                      setCleanupInspection({
                                        key: inspectKey,
                                        inspection: { status: "eligible" },
                                        recovery,
                                      });
                                      if (
                                        recovery !== "unproved" &&
                                        installPlanServices() === binding
                                      )
                                        store.update({
                                          error:
                                            recovery === "released"
                                              ? "The host released the cleanup hold. The exact receipt is saved in this plan."
                                              : "The host released the cleanup hold. Saving the exact receipt in this plan is unconfirmed.",
                                        });
                                    }
                                  });
                                }}
                              >
                                <T>Recover cleanup</T>
                              </Button>
                            </UnavailableAction>
                          ) : null}
                          {row?.actions.remove ? (
                            <Button
                              variant="outline"
                              size={actionSize}
                              disabled={pending.has(`${environmentId}:remove`)}
                              onClick={() => action(environmentId, "remove")}
                            >
                              {pending.has(`${environmentId}:remove`)
                                ? "Removing from queue…"
                                : "Remove from queue"}
                            </Button>
                          ) : null}
                          {row?.actions.download ? (
                            <Button
                              variant="outline"
                              size={actionSize}
                              disabled={pending.has(`${environmentId}:download`)}
                              onClick={() => action(environmentId, "download")}
                            >
                              {row.downloadLabel}
                            </Button>
                          ) : null}
                          {row?.actions.install ? (
                            <Button
                              variant="outline"
                              size={actionSize}
                              disabled={pending.has(`${environmentId}:install`)}
                              onClick={() => action(environmentId, "install")}
                            >
                              {row.installLabel}
                            </Button>
                          ) : null}
                          {stopAvailable && operationId !== undefined ? (
                            <UnavailableAction
                              reason={stopReason}
                              label={gt`Stop download on ${{ label }}`}
                              descriptionId={`${recoveryDescription}-stop`}
                            >
                              <Button
                                variant="outline"
                                size={actionSize}
                                disabled={
                                  pending.has(`${environmentId}:stop`) || stopReason !== undefined
                                }
                                aria-describedby={
                                  stopReason !== undefined
                                    ? `${recoveryDescription}-stop`
                                    : undefined
                                }
                                onClick={() => stop("device", environmentId, operationId)}
                              >
                                {pending.has(`${environmentId}:stop`)
                                  ? "Requesting stop…"
                                  : `Stop download on ${label}`}
                              </Button>
                            </UnavailableAction>
                          ) : null}
                          {fenceArchived && operationId !== undefined ? (
                            <UnavailableAction
                              reason={fenceReason}
                              label={voidLabel}
                              descriptionId={`${recoveryDescription}-fence`}
                            >
                              <Button
                                variant="outline"
                                size={actionSize}
                                disabled={
                                  fenceReason !== undefined || pending.has(`${environmentId}:fence`)
                                }
                                aria-describedby={
                                  fenceReason === undefined
                                    ? undefined
                                    : `${recoveryDescription}-fence`
                                }
                                onClick={() =>
                                  void perform(`${environmentId}:fence`, () =>
                                    fencePanelOperation(
                                      { ...planTarget, archived: true, environmentId, operationId },
                                      binding,
                                    ),
                                  )
                                }
                              >
                                {voidLabel}
                              </Button>
                            </UnavailableAction>
                          ) : null}
                          {((!view.archived && row?.actions.abandon) || resumeArchived) &&
                          abandonTarget !== undefined ? (
                            <UnavailableAction
                              reason={view.archived ? recoveryReason : undefined}
                              label={abandonTarget.resume ? "Resume abandonment" : "Abandon update"}
                              descriptionId={recoveryDescription}
                            >
                              <Button
                                variant="outline"
                                size={actionSize}
                                disabled={
                                  pending.has(`${environmentId}:abandon`) ||
                                  (view.archived && recoveryReason !== undefined)
                                }
                                aria-describedby={
                                  view.archived && recoveryReason !== undefined
                                    ? recoveryDescription
                                    : undefined
                                }
                                onClick={() =>
                                  void perform(`${environmentId}:abandon`, () =>
                                    abandonDevice(
                                      abandonTarget,
                                      binding,
                                      interactionOverridesFor(environmentId),
                                    ),
                                  )
                                }
                              >
                                {pending.has(`${environmentId}:abandon`)
                                  ? "Abandoning update…"
                                  : abandonTarget.resume
                                    ? gt`Resume abandonment`
                                    : gt`Abandon update`}
                              </Button>
                            </UnavailableAction>
                          ) : null}
                          {row?.actions.end ? (
                            <Button
                              variant="outline"
                              size={actionSize}
                              disabled={pending.has(`${environmentId}:end`)}
                              onClick={() => action(environmentId, "end")}
                            >
                              {pending.has(`${environmentId}:end`)
                                ? "Stopping update…"
                                : "Stop update"}
                            </Button>
                          ) : null}
                          <Button
                            variant="outline"
                            size={actionSize}
                            disabled={pending.has(`${environmentId}:check`)}
                            onClick={() =>
                              void perform(`${environmentId}:check`, () =>
                                performPanelAction(
                                  environmentId,
                                  "check",
                                  {
                                    ...targetFor(environmentId),
                                    operationId: operationId ?? null,
                                  },
                                  binding,
                                ),
                              )
                            }
                          >
                            {checkLabel}
                          </Button>
                        </DetailActions>
                      ) : page ? null : (
                        <DetailActions>{copyDetailButton}</DetailActions>
                      )}
                      {renderInlineConfirm(environmentId, actionSize)}
                      {renderInlineRecovery(environmentId, actionSize)}
                      <RecoveryHelp
                        page={page}
                        setupCheck={setupUnconfirmed}
                        outcomeCheck={
                          !setupUnconfirmed &&
                          (attemptHeld ||
                            launcherUnconfirmed ||
                            (view.archived && operationId !== undefined))
                        }
                        voidAction={
                          fenceArchived && operationId !== undefined
                            ? setupUnconfirmed
                              ? "setup"
                              : "request"
                            : undefined
                        }
                        cleanup={inspectKey !== null && cleanupTarget !== undefined && canInspect}
                      />
                    </div>
                  </li>
                );
              return (
                <li
                  key={environmentId}
                  className={page && overview ? CARD_CLASS : undefined}
                  data-device-row={environmentId}
                  data-device-card={label}
                >
                  <div className="flex min-w-0 items-center gap-1">
                    {includeCheckbox}
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            className={rowClass}
                            disabled={pending.has("edit")}
                          />
                        }
                        aria-label={gt`${{ label }} update details`}
                        aria-expanded={false}
                        data-held={(focusedAttempt ? attemptHeld : held) || undefined}
                        onClick={() => {
                          if (editing) setDraft(null);
                          selectDetail(environmentId);
                        }}
                      >
                        <span className="flex w-full min-w-0 items-center gap-2">
                          <span
                            className={cn(
                              "min-w-0 truncate font-medium",
                              !included && "text-muted-foreground",
                            )}
                          >
                            {label}
                          </span>
                          {autoInstallBadge}
                          {statusBadge}
                          <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" />
                        </span>
                        <RowDetail
                          text={
                            // The "Waiting on Laptop" badge already says this; the tooltip and
                            // the device's details keep the full line.
                            shownSummary.detail === waitingOnLaptopDetail
                              ? undefined
                              : shownSummary.detail
                          }
                          headline={shownSummary.headline}
                          timer={focusedAttempt ? undefined : timer}
                        />
                      </TooltipTrigger>
                      <TooltipPopup>
                        {choice.fullLabel} · {shownSummary.headline}
                        {shownSummary.detail === undefined ? null : ` · ${shownSummary.detail}`}
                      </TooltipPopup>
                    </Tooltip>
                  </div>
                  {recoveryJump === null ? null : (
                    <div className="px-2 pb-1 text-2xs text-muted-foreground">{recoveryJump}</div>
                  )}
                  {overview && timer !== undefined && timer.steps.length > 0 ? (
                    <div
                      role="progressbar"
                      aria-label={`${label} update steps`}
                      aria-valuemin={0}
                      aria-valuemax={timer.steps.length}
                      aria-valuenow={timer.steps.filter((step) => step.status === "done").length}
                      aria-valuetext={`Step ${timer.stepIndex} of ${timer.stepCount}: ${timer.stepLabel}`}
                      className="mx-3 mb-1 flex h-0.5 gap-0.5"
                    >
                      {timer.steps.map((step) => (
                        <span
                          key={step.key}
                          className={cn(
                            "flex-1 rounded-full bg-sidebar-border",
                            step.status === "done" && "bg-muted-foreground",
                            step.status === "current" && "bg-warning/80",
                          )}
                        />
                      ))}
                    </div>
                  ) : null}
                  {attentionLine}
                  {!editing && row?.sourceText && shownSummary.tone !== "success" ? (
                    <p className="px-3 pb-1 text-2xs text-muted-foreground">{row.sourceText}</p>
                  ) : null}
                  {(editing || supportsLaptopOptions) && autoInstallAllowed ? (
                    <UnavailableAction
                      label={gt`Auto-install ${{ label }}`}
                      reason={laptopBusyReason}
                    >
                      <label className="flex w-fit cursor-pointer items-center gap-1.5 px-2 pb-1.5 pl-8 text-2xs text-muted-foreground hover:text-foreground">
                        <Checkbox
                          aria-label={gt`Auto-install ${{ label }}`}
                          checked={autoInstallChecked}
                          disabled={laptopBusy}
                          onCheckedChange={(checked) => setAutoInstall(checked === true)}
                        />
                        <span>
                          <T>Auto-install</T>
                        </span>
                      </label>
                    </UnavailableAction>
                  ) : null}
                  {!editing && autoInstallHold !== undefined ? (
                    <p
                      className="px-3 pb-1 text-2xs text-warning"
                      data-auto-install-hold={environmentId}
                    >
                      <T>Auto-install paused · manual review needed</T>
                    </p>
                  ) : null}
                  {editReason}
                </li>
              );
            })}
          </ul>
          {canCancelPlan && !page && (overview || focusedDevice === "laptop") ? (
            <div className="space-y-1.5 border-t border-dashed border-sidebar-border px-2 py-1">
              {cancelButton}
              {renderInlineConfirm("plan", "micro")}
            </div>
          ) : null}
          {snapshot.error || snapshot.native.readOnly || snapshot.nativeRefusal ? (
            <p role="status" className="px-2 py-1 text-2xs text-warning">
              {snapshot.native.readOnly?.message ?? snapshot.nativeRefusal ?? snapshot.error}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function HistoryNavigation({
  store,
  snapshot,
  binding,
  displayedPlan,
  preview,
  page = false,
}: {
  readonly store: InstallStatusStore;
  readonly snapshot: InstallStatusSnapshot;
  readonly binding: InstallPlanBinding | undefined;
  readonly displayedPlan?: string;
  readonly preview: boolean;
  readonly page?: boolean;
}) {
  const gt = useGT();
  const [checking, setChecking] = useState<string | null>(null);
  const { native, desktop, showLast } = snapshot;
  if (native === null) return null;
  const last = native.last;
  const history = native.recoveryHistory ?? [];
  const orphans = native.orphanedCommands ?? [];
  const canPreview = native.current === null && desktopCanPreviewInstallPlan(desktop);
  const otherPlan =
    native.current !== null ? native.current.planId !== displayedPlan : canPreview && !preview;
  if (
    !page &&
    !otherPlan &&
    (last === null || last.planId === displayedPlan) &&
    history.length === 0 &&
    orphans.length === 0
  )
    return null;
  const select = (planId?: string) => {
    store.update({ error: null });
    store.open(planId !== undefined, planId);
  };
  const currentLabel = native.current !== null ? "Current update" : "Available update";
  const hasCurrent = native.current !== null || canPreview;
  const lastShown = last !== null && last.planId === displayedPlan;
  const recoveryShown = history.some((entry) => entry.planId === displayedPlan);
  return (
    <div
      className={cn("space-y-1 text-muted-foreground", page ? "text-xs" : "px-2 pb-1 text-2xs")}
      aria-label="Update plan history"
    >
      {page ? (
        <nav aria-label={gt`Update plans`} className="flex flex-wrap items-center gap-1">
          {hasCurrent ? (
            <ViewTab
              label={currentLabel}
              selected={!showLast && !lastShown && !recoveryShown}
              page
              onClick={() => select()}
            />
          ) : null}
          {last !== null ? (
            <ViewTab
              label={gt`Last update`}
              selected={lastShown && showLast}
              page
              badge={last.cancelled === true ? gt`Canceled` : undefined}
              onClick={() => select(last.planId)}
            />
          ) : null}
        </nav>
      ) : (
        <>
          {showLast && otherPlan ? (
            <Button variant="ghost-muted" size="micro" onClick={() => select()}>
              {native.current !== null ? "Back to current update" : "Back to available update"}
            </Button>
          ) : null}
          {last !== null && last.planId !== displayedPlan ? (
            <Button variant="ghost-muted" size="micro" onClick={() => select(last.planId)}>
              <T>Last update</T>
              {last.cancelled === true ? (
                <StatusBadge tone="warning" className="ml-1">
                  <T>Canceled</T>
                </StatusBadge>
              ) : null}
            </Button>
          ) : null}
        </>
      )}
      {history.length > 0 ? (
        <details className="space-y-1.5" open={page || recoveryShown || undefined}>
          <summary className="cursor-pointer rounded-sm px-1 font-medium focus-visible:outline-2 focus-visible:outline-ring">
            Recovery history
          </summary>
          {history.map((entry) => {
            const pending = [
              ...(entry.pendingLaptop ? ["Laptop"] : []),
              ...[
                ...installDeviceNames(
                  entry.pendingDevices.map((device) => ({
                    key: device.environmentId,
                    label: device.label,
                  })),
                ).values(),
              ].map((name) => name.short),
            ];
            const shown = displayedPlan === entry.planId;
            return (
              <button
                key={entry.planId}
                type="button"
                className={cn(
                  "flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-lg border text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  page ? "px-3 py-2" : "px-2.5 py-1.5",
                  shown
                    ? "border-border bg-accent/60 text-foreground"
                    : "border-border/70 bg-card/50 hover:bg-accent/40",
                )}
                aria-label={`Recovery for ${entry.targetVersion}`}
                aria-pressed={shown}
                data-recovery-entry={entry.planId}
                onClick={() => select(entry.planId)}
              >
                <span className="min-w-0 flex-1">
                  <span className="block font-medium text-foreground">
                    {lastUpdateLabel(entry.closedAt).replace(/^Last update/, "Update")}
                  </span>
                  <span className="block">
                    {pending.length === 0
                      ? gt`nothing pending`
                      : gt`needs review on ${{ devices: pending.join(", ") }}`}
                  </span>
                </span>
                <StatusBadge tone={pending.length === 0 ? "success" : "warning"}>
                  {pending.length === 0 ? gt`Settled` : gt`Needs review`}
                </StatusBadge>
              </button>
            );
          })}
        </details>
      ) : null}
      {orphans.length > 0 ? (
        <details className="space-y-1" open={page || undefined}>
          <summary className="cursor-pointer rounded-sm px-1 focus-visible:outline-2 focus-visible:outline-ring">
            Recovery for commands from missing plans
          </summary>
          {orphans.map((entry) => {
            const id = entry.command.commandId;
            const device = snapshot.devices.find(
              ({ environmentId }) => environmentId === entry.command.environmentId,
            );
            const label =
              device === undefined
                ? entry.command.environmentId
                : installDeviceNames([{ key: 0, label: device.label }]).get(0)!.short;
            const checkable =
              native.view.orphanRecovery === 1 && orphanReceiptCheck(entry) !== undefined;
            return (
              <div key={id} className="space-y-1 px-1">
                <p className="flex items-center gap-1">
                  <span>
                    <T>
                      <Var>{label}</Var> · <Var>{entry.command.action}</Var> request from a plan
                      that no longer exists
                    </T>
                  </span>
                  <TechnicalDetails
                    label={gt`Technical details for the ${{ label }} ${{ action: entry.command.action }} request`}
                    details={[
                      { label: gt`Operation ID`, value: entry.operationId ?? id },
                      { label: gt`Command ID`, value: id },
                      { label: gt`Environment ID`, value: entry.command.environmentId },
                      { label: gt`Target source`, value: entry.command.targetSource },
                      ...(entry.code === undefined
                        ? []
                        : [{ label: gt`Status code`, value: entry.code }]),
                    ]}
                  />
                </p>
                {checkable ? (
                  <Button
                    variant="ghost-muted"
                    size="micro"
                    disabled={
                      checking !== null || binding === undefined || native.readOnly !== undefined
                    }
                    onClick={() => {
                      if (binding === undefined) return;
                      setChecking(id);
                      store.update({ error: null });
                      void checkOrphanedPlanCommand(entry, binding)
                        .catch((cause: unknown) => {
                          if (installPlanServices() === binding)
                            store.update({
                              error:
                                cause instanceof Error
                                  ? cause.message
                                  : "The command remains on hold.",
                            });
                        })
                        .finally(() => setChecking(null));
                    }}
                  >
                    {checking === id ? "Checking…" : `Check retained receipt on ${label}`}
                  </Button>
                ) : (
                  <p>
                    Laptop no longer has this plan’s exact operation binding. Updates on this device
                    remain on hold.
                  </p>
                )}
              </div>
            );
          })}
        </details>
      ) : null}
    </div>
  );
}

/** The running build in plain words; exact versions and sources stay in technical details. */
function RunningBuild({
  version,
  source,
  targetSource,
  fresh,
}: {
  readonly version: string | undefined;
  readonly source: string | undefined;
  readonly targetSource: string;
  readonly fresh: boolean;
}) {
  if (version === undefined)
    return (
      <p data-running-build="unverified">
        <T>Running build unverified</T>
      </p>
    );
  const currency = buildCurrency(source, targetSource);
  return (
    <p data-running-build={currency}>
      {currency === "current" ? (
        fresh ? (
          <T>Running this update's build</T>
        ) : (
          <T>Last reported running this update's build</T>
        )
      ) : currency === "behind" ? (
        fresh ? (
          <T>Running a different build</T>
        ) : (
          <T>Last reported running a different build</T>
        )
      ) : fresh ? (
        <T>Running a build that couldn't be compared</T>
      ) : (
        <T>Last reported running a build that couldn't be compared</T>
      )}
    </p>
  );
}

const CARD_CLASS = "rounded-lg border border-border bg-card p-1";

function cleanupInspectionMessage(inspection: CleanupInspection, gt: ReturnType<typeof useGT>) {
  if (inspection.status !== "eligible")
    return gt`Inspection could not confirm cleanup. The update remains on hold.`;
  switch (inspection.attachmentState) {
    case "absent":
      return gt`Inspection confirmed the prior disk image is absent. Click Recover cleanup to release the hold.`;
    case "attached":
      return gt`The leftover disk image is still attached but unmounted. Click Recover cleanup to eject it and release the hold.`;
    case "mounted":
      return gt`The leftover disk image is still mounted at its private staging path. Click Recover cleanup to unmount and eject it and release the hold.`;
    case undefined:
      return gt`Inspection found that cleanup can proceed. Recover cleanup may eject an unmounted disk image before releasing the hold.`;
  }
}

/** Exact builds for technical details: what runs now and what the plan targets. */
function buildDetails(
  running: { readonly version?: string | undefined; readonly source?: string | undefined },
  target: JonesInstallPlan["target"],
  gt: ReturnType<typeof useGT>,
): TechnicalDetail[] {
  return [
    ...(running.version === undefined
      ? []
      : [{ label: gt`Running build`, value: running.version }]),
    ...(running.source === undefined ? [] : [{ label: gt`Running source`, value: running.source }]),
    { label: gt`Target build`, value: target.version },
    { label: gt`Target source`, value: target.sourceSha },
  ];
}

// Built once: constructing a formatter on every render dominated the panel's own render time.
const heardTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});
const joinCheckTime = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
});

function formatHeard(at: number, gt: ReturnType<typeof useGT>) {
  return Number.isFinite(at)
    ? heardTime.format(new Date(at))
    : gt({ context: "time last heard" })`Unknown`;
}

/** The second line of a row, or a detail card's primary status: plain context and its timer. */
function RowDetail({
  text,
  headline,
  timer,
  primary = false,
}: {
  readonly text: string | undefined;
  readonly headline: string;
  readonly timer: { readonly stepStartedAt: number; readonly skewMs: number } | undefined;
  /** The detail card's main status line, larger and brighter than a row's. */
  readonly primary?: boolean;
}) {
  // A detail that only repeats the status word adds nothing next to its badge.
  const shown =
    text !== undefined && text.replace(/[….]+$/, "").toLowerCase() !== headline.toLowerCase()
      ? text
      : undefined;
  if (shown === undefined && timer === undefined) return null;
  return (
    <span
      className={cn(
        "block w-full",
        primary ? "font-medium text-foreground" : "text-2xs text-muted-foreground",
      )}
      data-row-text
    >
      {shown}
      {shown !== undefined && timer !== undefined ? " · " : null}
      {timer === undefined ? null : <Elapsed since={timer.stepStartedAt} skewMs={timer.skewMs} />}
    </span>
  );
}

/** Small facts under a detail card's status, such as the running build and when it was heard. */
function DetailMeta({ page, children }: { readonly page: boolean; readonly children: ReactNode }) {
  const items = Children.toArray(children);
  if (items.length === 0) return null;
  return (
    <div
      data-detail-meta
      className={cn(
        "flex flex-wrap items-center gap-1.5 text-muted-foreground [&>*]:m-0 [&>*]:max-w-full [&>*]:rounded-full [&>*]:border [&>*]:border-border/60 [&>*]:bg-muted/40 [&>*]:px-2 [&>*]:py-0.5",
        page ? "text-xs" : "text-2xs",
      )}
    >
      {items}
    </div>
  );
}

/** Supporting lines for a detail card, such as the attempt's own result. */
function DetailNotes({ children }: { readonly children: ReactNode }) {
  const items = Children.toArray(children);
  if (items.length === 0) return null;
  return <div className="space-y-1">{items}</div>;
}

/** The host's step list, framed apart from the card's status. */
function DetailSteps({ children }: { readonly children: ReactNode }) {
  return (
    <div
      className="rounded-lg border border-border/60 bg-background/40 px-3 py-2.5"
      data-detail-steps
    >
      {children}
    </div>
  );
}

/** Why a device needs attention, in a tinted box; renders nothing when there is nothing to say. */
function DetailCallout({
  tone,
  children,
}: {
  readonly tone: CalloutTone;
  readonly children: ReactNode;
}) {
  const items = Children.toArray(children);
  if (items.length === 0) return null;
  return <Callout tone={tone}>{items}</Callout>;
}

function calloutTone(tone: StatusTone): CalloutTone {
  return tone === "destructive" || tone === "warning" ? tone : "neutral";
}

/** A detail card's buttons, in one wrapping row. */
function DetailActions({ children }: { readonly children: ReactNode }) {
  const items = Children.toArray(children);
  if (items.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2" data-detail-actions>
      {items}
    </div>
  );
}

/** What each recovery action does, in plain words, for the buttons shown above it. */
function RecoveryHelp({
  page,
  setupCheck,
  outcomeCheck,
  voidAction,
  cleanup,
}: {
  readonly page: boolean;
  readonly setupCheck: boolean;
  readonly outcomeCheck: boolean;
  /** Which original attempt Void old setup or Void old request would settle. */
  readonly voidAction: "setup" | "request" | undefined;
  readonly cleanup: boolean;
}) {
  const gt = useGT();
  const items = [
    ...(setupCheck
      ? [
          {
            title: gt`Check setup status`,
            text: gt`asks the device whether that old setup ever ran. It changes nothing.`,
          },
        ]
      : []),
    ...(outcomeCheck
      ? [
          {
            title: gt`Check update outcome`,
            text: gt`reads what the device recorded for this attempt. It changes nothing.`,
          },
        ]
      : []),
    ...(voidAction === "setup"
      ? [
          {
            title: gt`Void old setup`,
            text: gt`tells the device to reject that old, unconfirmed setup, or confirms it already moved past it. That settles this attempt so it no longer blocks new updates.`,
          },
        ]
      : voidAction === "request"
        ? [
            {
              title: gt`Void old request`,
              text: gt`tells the device never to start that old request, or returns what it already recorded. That settles this attempt so it no longer blocks new updates.`,
            },
          ]
        : []),
    ...(cleanup
      ? [
          {
            title: gt`Inspect cleanup`,
            text: gt`looks for a leftover disk image from this attempt. Recover cleanup releases the hold only after inspection proves it is safe.`,
          },
        ]
      : []),
  ];
  if (items.length === 0) return null;
  return (
    <div
      className={cn(
        "rounded-lg border border-border/60 bg-muted/30 text-muted-foreground",
        page ? "px-3.5 py-2.5 text-xs" : "px-3 py-2 text-2xs",
      )}
      data-recovery-help
    >
      <ul className="m-0 list-none space-y-1 p-0">
        {items.map((item) => (
          <li key={item.title}>
            <span className="font-semibold text-foreground">{item.title}</span> {item.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

function DeviceViewButton({
  buttonRef,
  label,
  accessibleLabel = label,
  title = accessibleLabel,
  selected,
  page,
  onClick,
}: {
  readonly buttonRef?: Ref<HTMLButtonElement>;
  readonly label: string;
  readonly accessibleLabel?: string;
  readonly title?: string;
  readonly selected: boolean;
  readonly page: boolean;
  readonly onClick: () => void;
}) {
  return (
    <ViewTab
      buttonRef={buttonRef}
      label={label}
      accessibleLabel={accessibleLabel}
      title={title}
      selected={selected}
      page={page}
      onClick={onClick}
    />
  );
}

/**
 * One view switch. Only the selected tab is filled; others change text color on hover, so two
 * tabs never look selected at once.
 */
function ViewTab({
  buttonRef,
  label,
  accessibleLabel = label,
  title = accessibleLabel,
  selected,
  page,
  badge,
  onClick,
}: {
  readonly buttonRef?: Ref<HTMLButtonElement> | undefined;
  readonly label: string;
  readonly accessibleLabel?: string;
  readonly title?: string;
  readonly selected: boolean;
  readonly page: boolean;
  readonly badge?: string | undefined;
  readonly onClick: () => void;
}) {
  const tab = (
    <button
      ref={buttonRef}
      type="button"
      aria-label={accessibleLabel}
      aria-pressed={selected}
      data-selected={selected || undefined}
      onClick={onClick}
      className={cn(
        "inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 whitespace-nowrap rounded-sm border font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        page ? "h-7 px-2.5 text-xs" : "h-5 px-1.5 text-2xs",
        selected
          ? "border-border bg-background text-foreground shadow-xs/5"
          : "border-transparent bg-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      <span className="min-w-0 truncate">{label}</span>
      {badge === undefined ? null : <StatusBadge tone="warning">{badge}</StatusBadge>}
    </button>
  );
  // A tooltip names the full device only when the tab shows a shorter name.
  if (title === label) return tab;
  return (
    <Tooltip>
      <TooltipTrigger render={tab} />
      <TooltipPopup>{title}</TooltipPopup>
    </Tooltip>
  );
}

/** Inline confirmation rendered inside the active Install status card or footer. */
function InlineConfirmationBox({
  message,
  size,
  onConfirm,
  onCancel,
}: {
  readonly message: string;
  readonly size: "micro" | "xs" | "sm";
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const boxRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Move focus into the inline confirmation so keyboard Escape and Tab stay inside the panel.
  useEffect(() => {
    boxRef.current?.focus();
  }, []);
  return (
    <div
      ref={boxRef}
      tabIndex={-1}
      role="alertdialog"
      aria-label={gt`Confirm action`}
      data-inline-confirm=""
      className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-foreground outline-none"
    >
      <p className="whitespace-pre-line text-xs leading-relaxed">{message}</p>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size={size} variant="default" onClick={onConfirm}>
          <T>Confirm</T>
        </Button>
        <Button size={size} variant="outline" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
      </div>
    </div>
  );
}

/** Inline recovery policy prompt rendered inside the active Install status card. */
function InlineRecoveryBox({
  preflight,
  size,
  onChoose,
}: {
  readonly preflight: JonesRecoveryPreflight;
  readonly size: "micro" | "xs" | "sm";
  readonly onChoose: (policy: JonesRecoveryPolicy | null) => void;
}) {
  const gt = useGT();
  const boxRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Move focus into the inline recovery prompt so keyboard Escape and Tab stay inside the panel.
  useEffect(() => {
    boxRef.current?.focus();
  }, []);
  const clone = preflight.clone.status === "proved" && preflight.policies.cloneRequired.admissible;
  const first = preflight.firstInstall === true;
  const policy = preflight.policies.cloneOrCopy.admissible
    ? ("clone-or-copy" as const)
    : clone
      ? ("clone-required" as const)
      : null;
  return (
    <div
      ref={boxRef}
      tabIndex={-1}
      role="alertdialog"
      aria-label={gt`Recovery review`}
      data-inline-recovery=""
      className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-foreground outline-none"
    >
      <p className="text-xs font-semibold">
        {first ? (
          <T>First install</T>
        ) : clone ? (
          <T>Not enough space for a full backup copy</T>
        ) : (
          <T>Installation cannot continue</T>
        )}
      </p>
      <p className="text-xs text-muted-foreground">
        {first ? (
          <T>There is no existing data to back up.</T>
        ) : clone ? (
          <T>
            A clone was proved for this target. Clone the database, WAL, SHM and required settings,
            or stop this installation. A failed clone never falls back to copying.
          </T>
        ) : (
          (preflight.policies.cloneOrCopy.reason ??
          preflight.clone.reason ??
          gt`Recovery could not be proved for this target.`)
        )}
      </p>
      <div className="space-y-0.5 text-2xs text-muted-foreground">
        {preflight.volumes.map((volume) => (
          <p key={volume.role}>
            <T>
              <Var>{volume.role}</Var>: <Var>{volume.availableBytes.toLocaleString()}</Var> bytes
              available · copy needs <Var>{volume.copyRequiredBytes.toLocaleString()}</Var> bytes ·
              clone needs <Var>{volume.cloneRequiredBytes.toLocaleString()}</Var> bytes
            </T>
          </p>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size={size} variant="outline" onClick={() => onChoose(null)}>
          <T>Stop</T>
        </Button>
        {first && policy !== null ? (
          <Button size={size} variant="default" onClick={() => onChoose(policy)}>
            <T>Continue</T>
          </Button>
        ) : clone ? (
          <Button size={size} variant="default" onClick={() => onChoose("clone-required")}>
            <T>Clone</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
