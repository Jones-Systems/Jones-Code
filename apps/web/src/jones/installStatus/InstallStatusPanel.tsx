import { msg, T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import type {
  JonesInstallPlan,
  JonesInstallPlanHostOperation,
  JonesInstallPlanSelection,
} from "@t3tools/contracts/jones/installPlan";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Clock3Icon,
  LaptopIcon,
  Maximize2Icon,
  RefreshCwIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import {
  allowsOperationRecovery,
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
import { Elapsed, HeardAgo } from "./Elapsed";
import { ProgressSteps } from "./ProgressSteps";
import {
  desktopCanPreviewInstallPlan,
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
  type BuildCurrency,
  type StatusSummary,
} from "./statusSummary";
import {
  StatusBadge,
  TechnicalDetails,
  UnavailableAction,
  type TechnicalDetail,
} from "./StatusParts";

interface EditDraft {
  readonly planId: string;
  readonly revision: number;
  readonly selected: ReadonlySet<EnvironmentId>;
}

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
  const page = layout === "page";
  // The full page shows the same plan whether or not the sidebar panel is open.
  const visible = page || snapshot.open;
  const view = panelPresentation(snapshot, snapshot.updatedAt);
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
  const descriptionId = useId();
  if (view.plan === null || snapshot.native === null) return null;
  const plan = view.plan;
  const native = snapshot.native;
  const editing = draft !== null && draft.planId === plan.planId && !view.readOnly;
  const selected = editing
    ? draft!.selected
    : new Set(plan.devices.filter((d) => d.membership === "selected").map((d) => d.environmentId));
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
    const selection = device === undefined || recoveryHeld ? undefined : selectionFor(device);
    const reason = locked
      ? "Open device details for recovery options."
      : recoveryHeld
        ? messages(msg("Review this device in Recovery history first."))
        : selection === undefined
          ? (device?.observation.message ??
            (device?.canOperate === false
              ? "This session cannot change updates."
              : "Fresh operations and enrollment capability are required."))
          : undefined;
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
          : (row?.text ?? (reason === undefined ? "Not in plan" : `Can't join · ${reason}`));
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
        ...(row === undefined && choice.reason !== undefined && !choice.recoveryHeld
          ? { joinReason: choice.reason }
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
      performPanelAction(environmentId, value, targetFor(environmentId), binding),
    );
  const stop = (kind: "laptop" | "device", environmentId: EnvironmentId, operationId: string) =>
    void perform(`${kind === "laptop" ? "laptop" : environmentId}:stop`, () =>
      stopPanelDownload({ ...planTarget, kind, environmentId, operationId }, binding),
    );
  const editDone = () =>
    void perform("edit", async () => {
      if (!editing) return;
      const select: JonesInstallPlanSelection[] = choices.flatMap((c) =>
        selected.has(c.environmentId) && c.selection !== undefined ? [c.selection] : [],
      );
      if (view.preview) {
        if (binding === undefined) throw new Error("Install status is not connected.");
        const read = await requestInstallPlan({ type: "read" }, binding);
        requireWritablePlan(binding, read);
        const desktopTarget = targetForDesktop(store.get().desktop);
        if (
          read.state.current !== null ||
          desktopTarget === undefined ||
          desktopTarget.sourceSha !== plan.target.sourceSha ||
          desktopTarget.sourceTree !== plan.target.sourceTree ||
          read.state.laptop.environmentId !== laptopId
        )
          throw new Error("The available update changed. Review the devices again.");
        store.update({ previewSelection: select });
      } else {
        if (binding === undefined) throw new Error("Install status is not connected.");
        await readWritableTarget(binding, { ...planTarget, expectedRevision: draft!.revision });
        const result = await requestInstallPlan(
          {
            type: "edit",
            planId: plan.planId,
            expectedRevision: draft!.revision,
            select,
            deselect: plan.devices
              .filter((d) => d.membership === "selected" && !selected.has(d.environmentId))
              .map((d) => d.environmentId),
          },
          binding,
        );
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
    setDraft(null);
    setDetail(null);
    store.collapse(!snapshot.collapsed);
  };
  const rowClass = cn(
    "flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-sidebar-row-hover focus-visible:outline-2 focus-visible:outline-ring",
    page ? "text-sm" : "text-xs",
  );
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
  const laptopSummary = laptopStatusSummary(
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
      ...(laptopOperation?.result?.code === undefined ? {} : { code: laptopOperation.result.code }),
    },
    messages,
  );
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
  const laptopRunning = {
    version: snapshot.native.laptop.activeVersion ?? snapshot.desktop?.currentVersion,
    source: snapshot.native.laptop.activeSource ?? snapshot.desktop?.jones?.installedSource?.sha,
  };
  const laptopDetails: TechnicalDetail[] = [
    { label: gt("Environment ID"), value: laptopId },
    ...(laptopOperation === undefined
      ? []
      : [{ label: gt("Operation ID"), value: laptopOperation.operationId }]),
    ...(laptopOperation?.result?.code === undefined
      ? []
      : [{ label: gt("Status code"), value: laptopOperation.result.code }]),
    ...buildDetails(laptopRunning, plan.target, gt),
    {
      label: gt("Last heard"),
      value: formatHeard(Date.parse(snapshot.native.laptop.observedAt), gt),
      copy: false,
    },
  ];
  const canCancelPlan =
    !editing && !view.archived && !view.preview && snapshot.native.view.cancelPlan === 1;
  const cancelPlan = () =>
    void perform("cancel-plan", async () => {
      if (binding === undefined) throw new Error("Install status is not connected.");
      const selection = store.historySelection();
      await readWritableTarget(binding, planTarget);
      if (
        !(await binding.services.confirm(
          "Stop scheduling this plan? Already-issued work may finish. You can check its outcomes and recovery in Install status.",
        ))
      )
        return;
      await readWritableTarget(binding, planTarget);
      const result = await requestInstallPlan(
        {
          type: "cancel-plan",
          planId: plan.planId,
          expectedRevision: plan.revision,
        },
        binding,
      ).catch(() => undefined);
      await confirmClosedPlan(
        binding,
        plan.planId,
        (closed) =>
          closed.cancelled === true &&
          (closed.cancelledFromRevision === undefined ||
            closed.cancelledFromRevision === plan.revision),
        result,
      );
      if (store.historySelection() === selection) {
        store.update({ previewSelection: [], error: null });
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
  const startEdit = () =>
    setDraft({
      planId: plan.planId,
      revision: plan.revision,
      selected: new Set(selected),
    });
  const doneButton = (
    <Button
      variant={page ? "default" : "ghost"}
      size={page ? "sm" : "micro"}
      aria-label={gt("Done with update plan")}
      disabled={pending.has("dismiss")}
      onClick={() => void perform("dismiss", () => finishPlan(plan.planId, plan.revision, binding))}
    >
      <T>Done</T>
    </Button>
  );
  const returnToOverview = () => {
    setDetail(null);
    allDevicesButton.current?.focus();
  };
  return (
    <section
      aria-label={gt("Install status")}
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
              {!view.readOnly && !editing ? (
                <Button variant="outline" size="sm" onClick={startEdit}>
                  <T>Edit devices</T>
                </Button>
              ) : null}
              {canCancelPlan ? cancelButton : null}
              {complete ? doneButton : null}
            </>
          }
        >
          <div className="space-y-1 text-sm text-muted-foreground">
            <p data-install-summary>{summary}</p>
            <p className="flex flex-wrap items-center gap-1">
              <span>
                {view.preview ? <T>Available build</T> : <T>Target build</T>} ·{" "}
                <span className="text-foreground">{plan.target.version}</span>
              </span>
              <TechnicalDetails
                label={gt("Technical details for the target build")}
                details={buildDetails({}, plan.target, gt)}
              />
            </p>
          </div>
        </PageHeader>
      ) : (
        <header
          className="grid min-h-9 shrink-0 grid-cols-[auto_minmax(0,1fr)_2.5rem_auto] items-center gap-1 px-2"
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
            <Tooltip>
              <TooltipTrigger
                render={
                  <span tabIndex={0} className="min-w-0 truncate text-2xs text-muted-foreground" />
                }
              >
                {summary}
              </TooltipTrigger>
              <TooltipPopup>{summary}</TooltipPopup>
            </Tooltip>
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
            {onExpand === undefined ? null : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-micro"
                      aria-label={gt("Open Install status full view")}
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
                setDraft(null);
                setDetail(null);
                store.update({ open: false });
              }}
            >
              <XIcon className="size-3.5" />
            </Button>
          </span>
        </header>
      )}
      {page || !snapshot.collapsed ? (
        <div
          className={page ? "space-y-3" : "min-h-0 overflow-y-auto overscroll-contain px-1 pb-1"}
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
                onClick={() => setDetail(null)}
              />
              <DeviceViewButton
                label="Laptop"
                selected={focusedDevice === "laptop"}
                page={page}
                onClick={() => setDetail("laptop")}
              />
              {choices.map(({ environmentId, label, fullLabel }) => (
                <DeviceViewButton
                  key={environmentId}
                  label={label}
                  title={fullLabel}
                  selected={focusedDevice === environmentId}
                  page={page}
                  onClick={() => setDetail(environmentId)}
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
          {!editing && !view.preview ? (
            <ManualInstallClosure store={store} plan={plan} readOnly={view.readOnly} />
          ) : null}
          {overview || focusedDevice === "laptop" ? (
            <div className={page ? CARD_CLASS : undefined}>
              <button
                type="button"
                className={rowClass}
                disabled={editing}
                onClick={() => (overview ? setDetail("laptop") : returnToOverview())}
                aria-expanded={focusedDevice === "laptop"}
                aria-label="Laptop update details"
              >
                <span className="flex w-full min-w-0 items-center gap-2">
                  <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate font-medium">Laptop</span>
                  <StatusBadge tone={laptopSummary.tone} className="ml-auto" data-row-status="">
                    {laptopSummary.headline}
                  </StatusBadge>
                  {overview && !editing ? (
                    <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" />
                  ) : null}
                </span>
                <RowDetail
                  text={laptopSummary.detail}
                  headline={laptopSummary.headline}
                  timer={view.laptop?.progress?.active ? view.laptop.progress : undefined}
                />
              </button>
              {!view.readOnly &&
              !editing &&
              (availableLaptop?.download || availableLaptop?.install || availableLaptop?.stop) ? (
                <div className="flex flex-wrap gap-1 px-2 pb-2">
                  {availableLaptop?.download ? (
                    <Button
                      size="micro"
                      variant="outline"
                      disabled={pending.has("laptop:download")}
                      onClick={() => action("laptop", "download")}
                    >
                      {view.laptop?.downloadLabel}
                    </Button>
                  ) : null}
                  {availableLaptop?.install ? (
                    <Button
                      size="micro"
                      variant="outline"
                      disabled={pending.has("laptop:install")}
                      onClick={() => action("laptop", "install")}
                    >
                      Install on Laptop
                    </Button>
                  ) : null}
                  {availableLaptop?.stop && laptopOperationId !== undefined ? (
                    <Button
                      size="micro"
                      variant="outline"
                      disabled={pending.has("laptop:stop")}
                      onClick={() => stop("laptop", laptopId, laptopOperationId)}
                    >
                      {pending.has("laptop:stop") ? "Requesting stop…" : "Stop download"}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {focusedDevice === "laptop" ? (
                <div
                  aria-label="Laptop update status"
                  className={cn(
                    "space-y-1 px-2 pb-2 text-muted-foreground",
                    page ? "text-xs" : "text-2xs",
                  )}
                >
                  <DetailHeading
                    name="Laptop"
                    details={laptopDetails}
                    detailsLabel={gt("Technical details for Laptop")}
                  />
                  {view.laptop?.progress ? <ProgressSteps progress={view.laptop.progress} /> : null}
                  {/* A verified build supersedes an earlier attempt; its message stays in details. */}
                  {laptopOperation?.result?.message && laptopPhase !== "verified" ? (
                    <p>{laptopOperation.result.message}</p>
                  ) : null}
                  {view.archived ? (
                    <RunningBuild
                      version={laptopRunning.version}
                      source={laptopRunning.source}
                      targetSource={plan.target.sourceSha}
                      fresh={snapshot.native.readOnly === undefined}
                    />
                  ) : gateIssue !== undefined ? (
                    <p>{gateIssue.reason}</p>
                  ) : null}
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
                  {archivedLaptopStop && laptopOperationId !== undefined ? (
                    <Button
                      variant="outline"
                      size="micro"
                      disabled={!canRecoverHistory || pending.has("laptop:stop")}
                      onClick={() => stop("laptop", laptopId, laptopOperationId)}
                    >
                      Stop this download
                    </Button>
                  ) : null}
                  {availableLaptop?.abandon || archivedLaptopAbandon ? (
                    <Button
                      variant="outline"
                      size="micro"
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
                      variant="ghost-muted"
                      size="micro"
                      disabled={pending.has("laptop:check-build")}
                      onClick={() => action("laptop", "check-build")}
                    >
                      Check for builds
                    </Button>
                  ) : null}
                  {canCheckLaptop ? (
                    <Button
                      variant="ghost-muted"
                      size="micro"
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
                </div>
              ) : null}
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
                        onClick={() =>
                          setDraft({
                            ...draft!,
                            selected: new Set(
                              choices
                                .filter((c) => c.locked && selected.has(c.environmentId))
                                .map((c) => c.environmentId),
                            ),
                          })
                        }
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
                  ? { tone: "info", headline: gt("Included") }
                  : // The reason shows below the row, linked to the checkbox.
                    { tone: "neutral", headline: gt("Not in plan") }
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
              const member = plan.devices.find((d) => d.environmentId === environmentId);
              const operations = member?.operations;
              const enrollment =
                member === undefined ? "unknown" : planEnrollmentFor(member, device);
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
              const routeUnconfirmed =
                "The original device route is unconfirmed. Refresh this device.";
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
                      msg("The host and Laptop must support fencing this original setup request."),
                    );
                } else if (
                  attempt.request.input.admission !== undefined &&
                  device?.observation.state?.capability.boundAdmission !== 1
                )
                  return operationAdmissionMessage("admission-binding-required", messages);
                return undefined;
              };
              const outstanding = view.archived
                ? (operations?.filter(operationOutstanding) ?? [])
                : [];
              const operation = view.archived
                ? (outstanding.find(
                    (item) => item.operationId === attemptChoices.get(environmentId),
                  ) ??
                  outstanding.find(
                    (item) =>
                      (canStopArchived(item) && stopReason === undefined) ||
                      (canFenceArchived(item) && fenceReasonFor(item) === undefined) ||
                      (canInspect &&
                        cleanupReason === undefined &&
                        heldCleanupReceipt(item) !== undefined),
                  ) ??
                  outstanding[0] ??
                  operations?.at(-1))
                : operations?.find((item) => item.operationId === row?.operationId);
              const operationId = operation?.operationId;
              const receipt = operation?.receipt;
              const setupUnconfirmed =
                operation?.step === "directive" && operationOutstanding(operation);
              const launcherUnconfirmed =
                operation?.step === "install" && receipt?.code === "launcher-unconfirmed";
              const receiptMessage =
                operationAdmissionMessage(receipt?.code, messages) ?? receipt?.message;
              const routeMessage =
                enrollment === "route-changed" &&
                member?.membership === "selected" &&
                receipt?.code !== "admission-route-changed"
                  ? operationAdmissionMessage("admission-route-changed", messages)
                  : undefined;
              const rowMatchesAttempt = row?.operationId === operationId;
              const attemptHeld = rowMatchesAttempt
                ? held
                : operation !== undefined &&
                  operationOutstanding(operation) &&
                  (receipt === undefined || receipt.phase === "held" || launcherUnconfirmed);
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
              const abandonTarget = deviceAbandonTarget(plan, environmentId, view.archived);
              const resumeArchived =
                archivedRecovery && outstanding.length === 0 && abandonTarget?.resume === true;
              const recoveryDescription = `${descriptionId}-recovery-${environmentId}`;
              const focusedAttempt =
                view.archived && open && !rowMatchesAttempt && operation !== undefined;
              const checkboxDisabled =
                choice.locked || (!included && choice.selection === undefined);
              const shownSummary: StatusSummary = focusedAttempt
                ? { tone: "warning", headline: gt("Needs review"), detail: gt("Recovery pending") }
                : rowSummary;
              const deviceDetails: TechnicalDetail[] = [
                { label: gt("Device"), value: choice.fullLabel },
                { label: gt("Environment ID"), value: environmentId },
                ...(operationId === undefined
                  ? []
                  : [{ label: gt("Operation ID"), value: operationId }]),
                ...(receipt?.code === undefined
                  ? []
                  : [{ label: gt("Status code"), value: receipt.code }]),
                {
                  label: gt("Plan membership"),
                  value:
                    member === undefined
                      ? gt("Not in this plan")
                      : member.membership === "removed"
                        ? member.operations.length === 0
                          ? gt("Removed before starting")
                          : gt("Removed", { $context: "plan membership" })
                        : gt("Selected", { $context: "plan membership" }),
                  copy: false,
                },
                ...(row === undefined
                  ? []
                  : [{ label: gt("Plan step"), value: row.phase, copy: false }]),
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
                        label: gt("Last heard"),
                        value: formatHeard(choice.heardAt, gt),
                        copy: false,
                      },
                    ]),
              ];
              return (
                <li
                  key={environmentId}
                  className={page && overview ? CARD_CLASS : undefined}
                  data-device-row={environmentId}
                >
                  <div className="flex min-w-0 items-center gap-1">
                    {editing ? (
                      <UnavailableAction
                        reason={checkboxDisabled ? choice.reason : undefined}
                        label={gt("Include {label}", { label })}
                        descriptionId={`${descriptionId}-${environmentId}`}
                      >
                        <Checkbox
                          aria-label={gt("Include {label}", { label })}
                          checked={included}
                          disabled={checkboxDisabled}
                          aria-describedby={
                            choice.reason === undefined
                              ? undefined
                              : `${descriptionId}-${environmentId}`
                          }
                          className="ml-2"
                          onCheckedChange={(checked) => {
                            const next = new Set(selected);
                            if (checked) next.add(environmentId);
                            else next.delete(environmentId);
                            setDraft({ ...draft!, selected: next });
                          }}
                        />
                      </UnavailableAction>
                    ) : null}
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            className={rowClass}
                            disabled={pending.has("edit")}
                          />
                        }
                        aria-label={`${label} update details`}
                        aria-expanded={open}
                        data-held={(focusedAttempt ? attemptHeld : held) || undefined}
                        onClick={() => {
                          if (editing) setDraft(null);
                          if (open) returnToOverview();
                          else setDetail(environmentId);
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
                          <StatusBadge
                            tone={shownSummary.tone}
                            className="ml-auto"
                            data-row-status=""
                            data-liveness={choice.liveness.kind}
                            data-attention={choice.attention.kind}
                          >
                            {shownSummary.headline}
                          </StatusBadge>
                          {!open ? (
                            <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" />
                          ) : null}
                        </span>
                        <RowDetail
                          text={shownSummary.detail}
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
                  {!editing && choice.recoveryHeld ? (
                    <div className="px-2 pb-1 text-2xs text-muted-foreground">
                      {choice.recoveryPlanId === undefined ? (
                        <p>
                          <T>Open Recovery history above to review the older update.</T>
                        </p>
                      ) : (
                        <Button
                          variant="link"
                          size="micro"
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
                      )}
                    </div>
                  ) : null}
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
                  {!editing &&
                  (choice.attention.kind === "quiet" || choice.attention.kind === "stalled") ? (
                    <p
                      className="flex items-center gap-1 px-3 pb-1 text-2xs text-muted-foreground"
                      role="status"
                      data-attention-line={choice.attention.kind}
                    >
                      {choice.attention.kind === "stalled" ? (
                        <TriangleAlertIcon className="size-3 shrink-0 text-warning/70" />
                      ) : null}
                      {choice.attention.text}
                    </p>
                  ) : null}
                  {!editing && row?.sourceText && shownSummary.tone !== "success" ? (
                    <p className="px-3 pb-1 text-2xs text-muted-foreground">{row.sourceText}</p>
                  ) : null}
                  {editing && choice.reason !== undefined ? (
                    <p
                      id={`${descriptionId}-${environmentId}`}
                      className="px-2 pb-1 text-2xs text-muted-foreground"
                    >
                      {choice.reason}
                    </p>
                  ) : null}
                  {open ? (
                    <div
                      className={cn(
                        "space-y-1 px-3 pb-2 text-muted-foreground",
                        page ? "text-xs" : "text-2xs",
                      )}
                      aria-label={`${label} update status`}
                    >
                      <DetailHeading
                        name={choice.fullLabel}
                        details={deviceDetails}
                        detailsLabel={gt("Technical details for {label}", { label })}
                      />
                      {outstanding.length > 1 && operationId !== undefined ? (
                        <label className="block">
                          <T>Update attempt</T>
                          <select
                            value={operationId}
                            className="block w-full rounded border border-sidebar-border bg-sidebar px-1 py-0.5 text-sidebar-foreground"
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
                                    ? msg("Setup · {operationId}")
                                    : item.step === "download"
                                      ? msg("Download · {operationId}")
                                      : msg("Install · {operationId}"),
                                  { operationId: item.operationId },
                                )}
                              </option>
                            ))}
                          </select>
                        </label>
                      ) : null}
                      {rowMatchesAttempt && row?.progress ? (
                        <ProgressSteps progress={row.progress} />
                      ) : null}
                      {rowMatchesAttempt && row?.attemptText ? (
                        <p>{withoutStatusCode(row.attemptText, row.code)}</p>
                      ) : null}
                      {view.archived ? (
                        <RunningBuild
                          version={device?.observation.state?.currentVersion}
                          source={device?.observation.state?.installedSource?.sha}
                          targetSource={plan.target.sourceSha}
                          fresh={device?.observation.freshness === "fresh"}
                        />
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
                      {choice.checkLine === undefined ? null : <p>{choice.checkLine}</p>}
                      {device === undefined ? null : <HeardAgo at={choice.heardAt} />}
                      {receiptMessage ? <p>{receiptMessage}</p> : null}
                      {routeMessage ? <p>{routeMessage}</p> : null}
                      {operation !== undefined && operationHasUnverifiedUnsupported(operation) ? (
                        <p>
                          <T>
                            Check the exact operation receipt to confirm what the host recorded.
                          </T>
                        </p>
                      ) : null}
                      {operation?.directiveFence === undefined ? null : (
                        <p>
                          {operation.directiveFence.outcome === "fenced"
                            ? "The original setup request is fenced."
                            : "The host confirmed that later setup replaced the original directive."}
                        </p>
                      )}
                      {receipt?.stop?.result === "too-late" ? (
                        <p>The download completed before Stop. Review installation separately.</p>
                      ) : receipt?.stop?.result === "not-stoppable-phase" ? (
                        <p>This phase cannot be stopped. Read the operation outcome.</p>
                      ) : null}
                      {attemptHeld || (view.archived && setupUnconfirmed) ? (
                        <p>
                          {setupUnconfirmed
                            ? view.archived
                              ? "Check the original setup or fence the request to prevent a delayed send."
                              : "The host has yet to confirm its update setup. The plan is still at setup for this device."
                            : receipt?.code === "cleanup-unconfirmed"
                              ? "Inspect cleanup to check whether the disk image from this attempt is still attached."
                              : "The host has yet to confirm the outcome of this attempt. Check the operation receipt. If the hold remains, open Connections for this host."}
                        </p>
                      ) : null}
                      {cleanup !== null ? (
                        <p role="status">
                          {cleanup.recovery === "unproved"
                            ? "Cleanup release is unconfirmed. Check the update outcome before trying again."
                            : cleanup.recovery === "released"
                              ? "The host released the cleanup hold. The exact receipt is saved in this plan."
                              : cleanup.recovery === "released-plan-unconfirmed"
                                ? "The host released the cleanup hold. Check the update outcome to refresh this plan."
                                : cleanup.inspection.status === "eligible"
                                  ? "Inspection confirmed the prior disk image is absent. The update remains on hold."
                                  : "Inspection could not confirm cleanup. The update remains on hold."}
                        </p>
                      ) : null}
                      {recoveryReason !== undefined && resumeArchived ? (
                        <p id={recoveryDescription}>{recoveryReason}</p>
                      ) : null}
                      {cleanupTarget !== undefined && canInspect && cleanupReason !== undefined ? (
                        <p id={`${recoveryDescription}-cleanup`}>{cleanupReason}</p>
                      ) : null}
                      {stopAvailable && stopReason !== undefined ? (
                        <p id={`${recoveryDescription}-stop`}>{stopReason}</p>
                      ) : null}
                      {fenceArchived && fenceReason !== undefined ? (
                        <p id={`${recoveryDescription}-fence`}>{fenceReason}</p>
                      ) : null}
                      {!view.readOnly || view.archived || view.deskReadOnly ? (
                        <div className="flex flex-wrap gap-1">
                          {inspectKey !== null && cleanupTarget !== undefined && canInspect ? (
                            <UnavailableAction
                              reason={cleanupReason}
                              label={gt("Inspect cleanup")}
                              descriptionId={`${recoveryDescription}-cleanup`}
                            >
                              <Button
                                variant="outline"
                                size="micro"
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
                              label={gt("Recover cleanup")}
                              descriptionId={`${recoveryDescription}-cleanup`}
                            >
                              <Button
                                variant="outline"
                                size="micro"
                                disabled={pending.has(inspectKey) || cleanupReason !== undefined}
                                aria-describedby={
                                  cleanupReason === undefined
                                    ? undefined
                                    : `${recoveryDescription}-cleanup`
                                }
                                onClick={() => {
                                  const token = cleanup.inspection.recoveryToken;
                                  if (token === undefined) return;
                                  void perform(inspectKey, async () => {
                                    const recovery = await recoverPanelCleanup(
                                      cleanupTarget,
                                      attemptCleanup.receipt,
                                      token,
                                      binding,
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
                              size="micro"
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
                              size="micro"
                              disabled={pending.has(`${environmentId}:download`)}
                              onClick={() => action(environmentId, "download")}
                            >
                              {row.downloadLabel}
                            </Button>
                          ) : null}
                          {row?.actions.install ? (
                            <Button
                              variant="outline"
                              size="micro"
                              disabled={pending.has(`${environmentId}:install`)}
                              onClick={() => action(environmentId, "install")}
                            >
                              {row.installLabel}
                            </Button>
                          ) : null}
                          {stopAvailable && operationId !== undefined ? (
                            <UnavailableAction
                              reason={stopReason}
                              label={gt("Stop download on {label}", { label })}
                              descriptionId={`${recoveryDescription}-stop`}
                            >
                              <Button
                                variant="outline"
                                size="micro"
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
                              label={
                                setupUnconfirmed ? "Fence original setup" : "Fence original request"
                              }
                              descriptionId={`${recoveryDescription}-fence`}
                            >
                              <Button
                                variant="outline"
                                size="micro"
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
                                {setupUnconfirmed
                                  ? gt("Fence original setup")
                                  : gt("Fence original request")}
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
                                size="micro"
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
                                    abandonDevice(abandonTarget, binding),
                                  )
                                }
                              >
                                {pending.has(`${environmentId}:abandon`)
                                  ? "Abandoning update…"
                                  : abandonTarget.resume
                                    ? gt("Resume abandonment")
                                    : gt("Abandon update")}
                              </Button>
                            </UnavailableAction>
                          ) : null}
                          {row?.actions.end ? (
                            <Button
                              variant="ghost-muted"
                              size="micro"
                              disabled={pending.has(`${environmentId}:end`)}
                              onClick={() => action(environmentId, "end")}
                            >
                              {pending.has(`${environmentId}:end`)
                                ? "Stopping update…"
                                : "Stop update"}
                            </Button>
                          ) : null}
                          <Button
                            variant="ghost-muted"
                            size="micro"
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
                            {pending.has(`${environmentId}:check`)
                              ? "Checking…"
                              : setupUnconfirmed
                                ? "Check setup status"
                                : attemptHeld ||
                                    launcherUnconfirmed ||
                                    (view.archived && operationId !== undefined)
                                  ? "Check update outcome"
                                  : "Refresh now"}
                          </Button>
                        </div>
                      ) : null}
                      <RecoveryHelp
                        setupCheck={setupUnconfirmed}
                        outcomeCheck={
                          !setupUnconfirmed &&
                          (attemptHeld ||
                            launcherUnconfirmed ||
                            (view.archived && operationId !== undefined))
                        }
                        fence={fenceArchived && operationId !== undefined}
                        cleanup={inspectKey !== null && cleanupTarget !== undefined && canInspect}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {canCancelPlan && !page && (overview || focusedDevice === "laptop") ? (
            <div className="border-t border-dashed border-sidebar-border px-2 py-1">
              {cancelButton}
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
        <nav aria-label={gt("Update plans")} className="flex flex-wrap items-center gap-1">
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
              label={gt("Last update")}
              selected={lastShown && showLast}
              page
              badge={last.cancelled === true ? gt("Canceled") : undefined}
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
        <details className="space-y-1" open={page || recoveryShown || undefined}>
          <summary className="cursor-pointer rounded-sm px-1 focus-visible:outline-2 focus-visible:outline-ring">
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
            return (
              <Button
                key={entry.planId}
                variant={displayedPlan === entry.planId ? "secondary" : "ghost-muted"}
                size="micro"
                className="h-auto w-full justify-start whitespace-normal text-left"
                aria-label={`Recovery for ${entry.targetVersion}`}
                aria-pressed={displayedPlan === entry.planId}
                data-recovery-entry={entry.planId}
                onClick={() => select(entry.planId)}
              >
                <span>
                  {lastUpdateLabel(entry.closedAt).replace(/^Last update/, "Update")} ·{" "}
                  {pending.length === 0
                    ? gt("nothing pending")
                    : gt("needs review on {devices}", { devices: pending.join(", ") })}
                </span>
              </Button>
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
                    label={gt("Technical details for the {label} {action} request", {
                      label,
                      action: entry.command.action,
                    })}
                    details={[
                      { label: gt("Operation ID"), value: entry.operationId ?? id },
                      { label: gt("Command ID"), value: id },
                      { label: gt("Environment ID"), value: entry.command.environmentId },
                      { label: gt("Target source"), value: entry.command.targetSource },
                      ...(entry.code === undefined
                        ? []
                        : [{ label: gt("Status code"), value: entry.code }]),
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

/** Exact builds for technical details: what runs now and what the plan targets. */
function buildDetails(
  running: { readonly version?: string | undefined; readonly source?: string | undefined },
  target: JonesInstallPlan["target"],
  gt: ReturnType<typeof useGT>,
): TechnicalDetail[] {
  return [
    ...(running.version === undefined
      ? []
      : [{ label: gt("Running build"), value: running.version }]),
    ...(running.source === undefined
      ? []
      : [{ label: gt("Running source"), value: running.source }]),
    { label: gt("Target build"), value: target.version },
    { label: gt("Target source"), value: target.sourceSha },
  ];
}

function formatHeard(at: number, gt: ReturnType<typeof useGT>) {
  return Number.isFinite(at)
    ? new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
      }).format(new Date(at))
    : gt("Unknown", { $context: "time last heard" });
}

/** The second line of a row: plain context and, while a step runs, its timer. */
function RowDetail({
  text,
  headline,
  timer,
}: {
  readonly text: string | undefined;
  readonly headline: string;
  readonly timer: { readonly stepStartedAt: number; readonly skewMs: number } | undefined;
}) {
  // A detail that only repeats the status word adds nothing next to its badge.
  const shown =
    text !== undefined && text.replace(/[….]+$/, "").toLowerCase() !== headline.toLowerCase()
      ? text
      : undefined;
  if (shown === undefined && timer === undefined) return null;
  return (
    <span className="block w-full text-2xs text-muted-foreground" data-row-text>
      {shown}
      {shown !== undefined && timer !== undefined ? " · " : null}
      {timer === undefined ? null : <Elapsed since={timer.stepStartedAt} skewMs={timer.skewMs} />}
    </span>
  );
}

/** The device's full name with its technical details beside it. */
function DetailHeading({
  name,
  details,
  detailsLabel,
}: {
  readonly name: string;
  readonly details: readonly TechnicalDetail[];
  readonly detailsLabel: string;
}) {
  return (
    <p className="flex items-center gap-1" data-detail-heading>
      <span className="min-w-0 text-foreground wrap-anywhere">{name}</span>
      <TechnicalDetails label={detailsLabel} details={details} />
    </p>
  );
}

/** What each recovery check does, in plain words, for the actions shown above it. */
function RecoveryHelp({
  setupCheck,
  outcomeCheck,
  fence,
  cleanup,
}: {
  readonly setupCheck: boolean;
  readonly outcomeCheck: boolean;
  readonly fence: boolean;
  readonly cleanup: boolean;
}) {
  const gt = useGT();
  const lines = [
    ...(setupCheck
      ? [
          gt(
            "Check setup status asks the device whether it received this update setup. It changes nothing.",
          ),
        ]
      : []),
    ...(outcomeCheck
      ? [
          gt(
            "Check update outcome reads what the device recorded for this attempt. It changes nothing.",
          ),
        ]
      : []),
    ...(fence
      ? [
          gt(
            "Fencing blocks the original request on the device, so a delayed copy can never start this update later.",
          ),
        ]
      : []),
    ...(cleanup
      ? [
          gt(
            "Inspect cleanup looks for a leftover disk image from this attempt. Recover cleanup releases the hold only after inspection proves it is safe.",
          ),
        ]
      : []),
  ];
  if (lines.length === 0) return null;
  return (
    <ul className="m-0 list-none space-y-0.5 p-0 text-muted-foreground/90" data-recovery-help>
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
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
