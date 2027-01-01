import { classifiedCheckFeedback } from "../../jones/installStatus/checkFeedback";
import {
  JonesInstallChoices,
  useJonesBulkReview,
} from "../../jones/installStatus/BulkInstallChoices";
import {
  canOpenInstallStatusPill,
  routeInstallStatusPill,
  targetForDesktop,
} from "../../jones/installStatus/entrypoints";
import { useInstallPlan } from "../../jones/installStatus/useInstallPlan";
import { CopyManualUpdateHelpButton } from "../../jones/updates/ManualUpdateHelp";
import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts/ipc";
import type {
  JonesUpdateBuildList,
  JonesUpdateProvenance,
} from "@t3tools/contracts/jones/jonesUpdates";
import { useAtomValue } from "@effect/atom-react";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import * as Schema from "effect/Schema";
import { ArrowUpCircleIcon, TriangleAlertIcon } from "lucide-react";
import { getMessages, msg, T, useGT, useMessages } from "gt-react";
import { type ComponentProps, type ReactNode, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  canCheckForUpdate,
  getArm64IntelBuildWarningDescription,
  getDesktopUpdateActionError,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDisabledReason,
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateIdleTooltip,
  getDesktopUpdateInstallConfirmationMessage,
  getJonesDesktopDownloadMessage,
  installDesktopUpdate,
  isDesktopUpdateButtonDisabled,
  manualUpdateGuidance,
  resolveDesktopUpdateButtonAction,
  shouldShowArm64IntelBuildWarning,
} from "../desktopUpdate.logic";
import {
  downloadLocalDesktopUpdate,
  installLocalDesktopUpdate,
} from "../../jones/updates/localDesktopUpdate";
import { showDesktopUpdateDownloadedToast } from "../desktopUpdate.toast";
import { providerUpdateCheckFailedAtom, useCheckProviderUpdates } from "../ProviderUpdatesAction";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Popover,
  PopoverCreateHandle,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../ui/popover";
import { SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  DesktopUpdateStatusIcon,
  type DesktopUpdateStatusIconState,
  shouldContinueDesktopUpdateCheckAnimation,
  shouldShowDesktopUpdateCheckIcon,
} from "./DesktopUpdateStatusIcon";
import { SidebarUpdateReleaseNotes } from "./SidebarUpdateReleaseNotes";
import { SidebarUpdateCapsule } from "./SidebarUpdateCapsule";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog";
import type { UpdateEverythingRun, UpdateRunLocalState } from "./updateEverything.logic";
import {
  clearSavedUpdateEverythingResult,
  saveUpdateEverythingResult,
  useUpdateEverythingRun,
} from "./updateEverythingRun";
import { type ReportLocalUpdateError, useUpdateEverything } from "./useUpdateEverything";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

type SidebarUpdatePopoverChangeDetails = Parameters<
  NonNullable<ComponentProps<typeof Popover>["onOpenChange"]>
>[1];
type SidebarUpdatePopoverHandle = ReturnType<typeof PopoverCreateHandle>;

export function resolveSidebarUpdateCheckFeedback(state: DesktopUpdateState): {
  type: "info" | "error";
  title: string;
  description?: string;
} | null {
  if (state.status !== "idle" && state.status !== "up-to-date" && state.status !== "error") {
    return null;
  }
  const classified = classifiedCheckFeedback(state);
  if (classified !== null) return classified;
  if (state.jones?.phase === "building") {
    return {
      type: "info",
      title: "Update still being qualified",
      description: state.jones.message ?? state.message ?? "The update is still being qualified.",
    };
  }
  if (state.jones?.phase === "blocked") {
    return {
      type: "error",
      title: "Update check blocked",
      description: state.jones.message ?? state.message ?? "The update check is blocked.",
    };
  }
  if (state.status === "error") {
    return {
      type: "error",
      title: "Could not check for updates",
      description: state.message ?? "Update check failed.",
    };
  }
  if (state.status === "up-to-date") {
    return { type: "info", title: "No new update available" };
  }
  return null;
}

export function checkForSidebarUpdate(
  bridge: Pick<DesktopBridge, "checkForUpdate">,
): Promise<void> {
  return bridge
    .checkForUpdate()
    .then((result) => {
      if (result.checked) {
        const feedback = resolveSidebarUpdateCheckFeedback(result.state);
        if (feedback) toastManager.add(stackedThreadToast(feedback));
        return;
      }
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not check for updates",
          description: result.state.message ?? "Automatic updates are not available in this build.",
        }),
      );
    })
    .catch((error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not check for updates",
          description: error instanceof Error ? error.message : "Update check failed.",
        }),
      );
    });
}

function shouldUseSidebarUpdateReleaseNotesPopover(
  showUpdateDetails: boolean,
  state: DesktopUpdateState | null,
): boolean {
  return showUpdateDetails && (state?.releaseNotes.length ?? 0) > 0;
}

function handleSidebarUpdateReleaseNotesPopoverOpenChange(
  _open: boolean,
  details: Pick<SidebarUpdatePopoverChangeDetails, "reason" | "cancel">,
): void {
  if (details.reason === "trigger-press") details.cancel();
}

function openSidebarUpdateReleaseNotesPopoverOnForwardTab(
  event: { readonly key: string; readonly shiftKey: boolean },
  handle: Pick<SidebarUpdatePopoverHandle, "open">,
  triggerId: string,
): void {
  if (event.key !== "Tab" || event.shiftKey) return;
  // Hover-open popovers do not manage focus. Promote this one before native Tab runs.
  flushSync(() => handle.open(triggerId));
}

function resolveSidebarUpdatePresentation({
  action,
  showsEverything,
  run,
  isDownloading,
  showCheckIcon,
}: {
  readonly action: ReturnType<typeof resolveDesktopUpdateButtonAction>;
  readonly showsEverything: boolean;
  readonly run: UpdateEverythingRun | null;
  readonly isDownloading: boolean;
  readonly showCheckIcon: boolean;
}) {
  const showUpdateDetails = action !== "none" || showsEverything || run !== null || isDownloading;
  const iconStatus: DesktopUpdateStatusIconState = showCheckIcon
    ? "checking"
    : isDownloading
      ? "downloading"
      : run !== null
        ? run.localVersion !== null && action === "install"
          ? "downloaded"
          : "everything"
        : showsEverything
          ? "everything"
          : action === "install"
            ? "downloaded"
            : action === "download"
              ? "available"
              : "idle";

  return {
    iconStatus,
    showUpdateDetails,
    showUpdateIconState: showUpdateDetails && !showCheckIcon,
  } as const;
}

export function SidebarUpdateArchitectureWarning() {
  return isElectron ? <SidebarUpdateArchitectureWarningContent /> : null;
}

function SidebarUpdateArchitectureWarningContent() {
  const state = useDesktopUpdateState();
  const messages = useMessages();
  const visible = shouldShowArm64IntelBuildWarning(state);
  const description =
    state && visible ? getArm64IntelBuildWarningDescription(state, messages) : null;

  if (!visible || !description) return null;

  return (
    <Alert variant="warning">
      <TriangleAlertIcon />
      <AlertTitle>
        <T>Intel build on Apple Silicon</T>
      </AlertTitle>
      <AlertDescription>{description}</AlertDescription>
    </Alert>
  );
}

const toastUpdateError: ReportLocalUpdateError = (title, description) => {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
};

export async function downloadLocalUpdate(
  bridge: DesktopBridge,
  state: DesktopUpdateState | null,
  {
    notifyDownloaded,
    reportError = toastUpdateError,
  }: { readonly notifyDownloaded: boolean; readonly reportError?: ReportLocalUpdateError },
): Promise<string | null> {
  try {
    const result = await downloadLocalDesktopUpdate(bridge, state);
    if (result.completed && notifyDownloaded) {
      showDesktopUpdateDownloadedToast(bridge, result.state, await getMessages());
    }
    const actionError = getDesktopUpdateActionError(result);
    if (actionError)
      reportError((await getMessages())(msg("Could not download update")), actionError);
    return result.completed ? getDesktopUpdateDownloadedVersion(result.state) : null;
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not start update download")),
      thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
    );
    return null;
  }
}

export async function installLocalUpdate(
  bridge: Pick<DesktopBridge, "getUpdateState" | "installUpdate" | "fleetUpdates" | "installPlan"> &
    Partial<Pick<DesktopBridge, "onUpdateState">>,
  expectedVersion: string | undefined,
  reportError: ReportLocalUpdateError = toastUpdateError,
): Promise<boolean> {
  try {
    // Update everything installs after its own download finishes, so the rendered
    // state can predate the staged selection that the installer requires.
    const current = await bridge.getUpdateState();
    const jonesInstall = current.jones !== undefined;
    const result = jonesInstall
      ? await installLocalDesktopUpdate(bridge, current)
      : await installDesktopUpdate(bridge, expectedVersion);
    if (result.completed && result.accepted) return true;
    const m = await getMessages();
    // A Jones install selects its staged handle, not the upstream downloaded version.
    const actionError = getDesktopUpdateActionError(
      result,
      jonesInstall ? undefined : expectedVersion,
      m,
    );
    if (actionError) {
      reportError(m(msg("Could not install update")), actionError);
      return false;
    }
    return result.accepted;
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not install update")),
      thrownErrorMessage(error, m) ?? m(msg("Install failed.")),
    );
    return false;
  }
}

export async function confirmAndInstallLocalUpdate(
  bridge: DesktopBridge,
  state: DesktopUpdateState,
) {
  const version = state.downloadedVersion;
  // A Jones install selects its staged build, so it does not need an upstream downloaded version.
  if (!version && state.jones === undefined) return;
  const m = await getMessages();
  try {
    const confirmed = await requestConfirmDialog(
      getDesktopUpdateInstallConfirmationMessage(state, m),
      {
        initialFocus: "confirm",
        details:
          state.releaseNotes.length > 0 ? (
            <section aria-label={m(msg("Update release notes"))} className="border-t pt-3">
              <SidebarUpdateReleaseNotes embedded shell={bridge} state={state} />
            </section>
          ) : null,
      },
    );
    if (!confirmed) return;
  } catch (error) {
    toastUpdateError(
      m(msg("Could not confirm update")),
      thrownErrorMessage(error, m) ?? m(msg("Update confirmation failed.")),
    );
    return;
  }
  await installLocalUpdate(bridge, version ?? undefined);
}

function ManualUpdateNotice({
  version,
  currentVersion,
}: {
  version: string;
  currentVersion: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [dismissed, dismiss] = useLocalStorage("t3code:dismissed-manual-update", "", Schema.String);
  if (dismissed === version) return null;
  const title = gt`Update ${{ version }} available`;
  return (
    <SidebarMenuItem data-sidebar-update="" className="ms-auto shrink-0">
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant="warning-outline"
              size="icon-sm-pill"
              aria-label={gt`Manual update required`}
            />
          }
        >
          <ArrowUpCircleIcon />
        </PopoverTrigger>
        <PopoverPopup side="top" align="end" width="md">
          <PopoverTitle>{title}</PopoverTitle>
          <p className="mt-2 text-sm text-muted-foreground">{messages(manualUpdateGuidance)}</p>
          <div className="mt-3 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => dismiss(version)}>
              <T>Dismiss</T>
            </Button>
            {/* Jones: no public download page; copy Jones update help instead of upstream's. */}
            <CopyManualUpdateHelpButton
              size="sm"
              appVersion={currentVersion}
              availableVersion={version}
            />
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

export function SidebarUpdatePill() {
  return <SidebarUpdateControl />;
}

export function JonesBuildReview({
  build,
  list,
  onSelect,
  review,
}: {
  readonly build: JonesUpdateProvenance;
  readonly list: JonesUpdateBuildList | undefined;
  readonly onSelect: (build: JonesUpdateProvenance) => void;
  readonly review?: ReturnType<typeof useJonesBulkReview>;
}) {
  const selectId = useId();
  const available = list?.builds ?? [];
  const choices = available.some((item) => item.artifactId === build.artifactId)
    ? available.map((item) => (item.artifactId === build.artifactId ? build : item))
    : [build, ...available];
  return (
    <div className="flex flex-col gap-1.5 rounded-md border p-3">
      <label className="text-sm font-medium" htmlFor={selectId}>
        Jones Code build
      </label>
      <select
        id={selectId}
        className="min-w-0 rounded-md border bg-background px-2 py-1.5 text-sm"
        value={build.artifactId}
        onChange={(event) => {
          const choice = choices.find((item) => item.artifactId === Number(event.target.value));
          if (choice !== undefined) onSelect(choice);
        }}
      >
        {choices.map((item) => (
          <option key={item.artifactId} value={item.artifactId}>
            {item.version ?? item.sourceSha} · {item.sourceSha.slice(0, 8)}
            {choices.some(
              (other) =>
                other.artifactId !== item.artifactId &&
                other.version === item.version &&
                other.sourceSha === item.sourceSha,
            )
              ? ` · #${item.artifactId}`
              : ""}
          </option>
        ))}
      </select>
      <p className="text-muted-foreground text-xs">
        {list === undefined
          ? "Checking for other qualified builds…"
          : list.unavailable
            ? "The build list could not be fully checked."
            : choices.length === 1
              ? "No other qualified builds found."
              : "Recent qualified builds."}
        {!review && <T> Download prepares the Laptop. Installation is reviewed separately.</T>}
      </p>
      {review && <JonesInstallChoices review={review} />}
    </div>
  );
}

function SidebarUpdateControl() {
  const messages = useMessages();
  const gt = useGT();
  const state = useDesktopUpdateState();
  const installPlan = useInstallPlan();
  // The desktop updates this machine, whose policy the primary environment reports.
  const updatesDenial = managedUpdatesDenial(usePrimaryManagedPolicy(), messages);
  const [isActionPending, setIsActionPending] = useState(false);
  const [providerCheck, setProviderCheck] = useState<"button" | "dialog" | null>(null);
  const isCheckingProviders = providerCheck === "button";
  const [isConfirmingEverything, setIsConfirmingEverything] = useState(false);
  const [reviewedBuild, setReviewedBuild] = useState<JonesUpdateProvenance>();
  const [buildList, setBuildList] = useState<JonesUpdateBuildList>();
  const reviewGeneration = useRef(0);
  const confirmationInFlight = useRef(false);
  const [checkAnimationKey, setCheckAnimationKey] = useState(0);
  const [releaseNotesPopoverHandle] = useState(() => PopoverCreateHandle());
  const suppressReleaseNotesFocusOpen = useRef(false);
  const releaseNotesPopupRef = useRef<HTMLDivElement>(null);
  const releaseNotesTriggerId = useId();
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  const updateStatus = state?.enabled ? state.status : undefined;
  const [isCheckAnimationLatched, setIsCheckAnimationLatched] = useState(
    () => !prefersReducedMotion && updateStatus === "checking",
  );
  const [latchInputs, setLatchInputs] = useState({ prefersReducedMotion, updateStatus });
  if (
    latchInputs.prefersReducedMotion !== prefersReducedMotion ||
    latchInputs.updateStatus !== updateStatus
  ) {
    setLatchInputs({ prefersReducedMotion, updateStatus });
    if (prefersReducedMotion) {
      setIsCheckAnimationLatched(false);
    } else if (updateStatus === "checking") {
      setIsCheckAnimationLatched(true);
    }
  }

  const action = state ? resolveDesktopUpdateButtonAction(state) : "none";
  const isDownloading = state?.status === "downloading";
  const localUpdateVersion =
    state && action !== "none" ? getDesktopUpdateDownloadedVersion(state) : null;
  const desktopJonesTarget =
    state !== null && action !== "none" && !isDesktopUpdateButtonDisabled(state)
      ? targetForDesktop(state)
      : undefined;
  // A ready installer stays on the version the user confirmed. Only a download refreshes the feed.
  const everything = useUpdateEverything(
    localUpdateVersion,
    undefined,
    (isConfirmingEverything ? reviewedBuild?.sourceSha : undefined) ??
      desktopJonesTarget?.sourceSha,
    isConfirmingEverything && action === "download",
  );
  const review = useJonesBulkReview(
    isConfirmingEverything ? reviewedBuild : undefined,
    installPlan,
    everything.rows,
  );
  const checkProviderUpdates = useCheckProviderUpdates();
  const providerCheckFailed = useAtomValue(providerUpdateCheckFailedAtom);
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const offeredBuild =
    action === "download" &&
    state?.jones?.provenance?.version !== undefined &&
    bridge?.installPlan !== undefined &&
    bridge.listJonesUpdateBuilds !== undefined &&
    bridge.selectJonesUpdateBuild !== undefined
      ? state.jones.provenance
      : undefined;
  const hasUpdates = everything.hasUpdates || offeredBuild !== undefined;
  // With nothing else to update, the button still opens the dialog that says why a server is behind.
  const showsRefusalOnly = everything.hasRefusedServer && !hasUpdates && action === "none";
  const runsEverything = (hasUpdates || showsRefusalOnly) && !isDownloading;
  // A local update alone still confirms through the dialog when it would leave servers behind.
  const confirmsEverything =
    runsEverything ||
    (localUpdateVersion !== null &&
      !isDownloading &&
      everything.rows.some((row) => row.skipped !== null));
  const run = useUpdateEverythingRun();
  const isRunningEverything = run !== null;
  const showCheckIcon = shouldShowDesktopUpdateCheckIcon({
    isAnimationLatched: isCheckAnimationLatched,
    isChecking: updateStatus === "checking" || isCheckingProviders,
    prefersReducedMotion,
  });
  const { iconStatus, showUpdateDetails, showUpdateIconState } = resolveSidebarUpdatePresentation({
    action,
    showsEverything: runsEverything,
    run,
    isDownloading,
    showCheckIcon,
  });
  const idleTooltip =
    !showUpdateDetails && !showCheckIcon
      ? getDesktopUpdateIdleTooltip(state, updatesDenial, messages)
      : null;
  const opensInstallStatus = canOpenInstallStatusPill(installPlan.native, state, hasUpdates);
  const downloadMessage =
    state?.status === "downloading" ? getJonesDesktopDownloadMessage(state, messages) : undefined;
  const tooltip = opensInstallStatus
    ? "Open Install status"
    : runsEverything
      ? offeredBuild !== undefined && everything.jonesMachineCount <= 1
        ? `Review Jones Code ${offeredBuild.version} · ${offeredBuild.sourceSha.slice(0, 8)}`
        : showsRefusalOnly
          ? gt`Update available`
          : everything.summary
      : showUpdateDetails
        ? state
          ? getDesktopUpdateButtonTooltip(state, messages)
          : gt`Update available`
        : showCheckIcon
          ? gt`Checking for updates…`
          : (idleTooltip?.title ?? gt`Check for updates`);
  const disabled = showCheckIcon
    ? true
    : runsEverything
      ? false
      : showUpdateDetails
        ? isDesktopUpdateButtonDisabled(state)
        : !canCheckForUpdate(state);
  const isInteractionDisabled =
    !opensInstallStatus && (disabled || isActionPending || isRunningEverything);
  const showReleaseNotesPopover =
    !isRunningEverything && shouldUseSidebarUpdateReleaseNotesPopover(showUpdateDetails, state);

  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [releaseNotesTriggerFocusVisible, setReleaseNotesTriggerFocusVisible] = useState(false);
  // Release notes close when they stop applying, and open when they start
  // applying while the trigger already holds keyboard focus.
  const [releaseNotesShownBefore, setReleaseNotesShownBefore] = useState(showReleaseNotesPopover);
  if (releaseNotesShownBefore !== showReleaseNotesPopover) {
    setReleaseNotesShownBefore(showReleaseNotesPopover);
    setReleaseNotesOpen(showReleaseNotesPopover && releaseNotesTriggerFocusVisible);
  }

  const handleAction = async () => {
    const bridge = window.desktopBridge;
    if (bridge?.installPlan) {
      const route = await routeInstallStatusPill(bridge, state, hasUpdates).catch(() => {
        toastUpdateError(
          "Install status unavailable",
          "The native plan could not be read. No update was started.",
        );
        return "opened" as const;
      });
      if (route === "opened") return;
      if (route === "last-and-check") {
        void checkForSidebarUpdate(bridge);
        return;
      }
    }
    if (isInteractionDisabled) return;

    if (confirmsEverything) {
      // A screen reader's press can move focus to the dialog without Base UI closing the popover.
      setReleaseNotesOpen(false);
      const generation = ++reviewGeneration.current;
      setReviewedBuild(offeredBuild);
      setBuildList(undefined);
      setIsConfirmingEverything(true);
      if (offeredBuild !== undefined && bridge?.listJonesUpdateBuilds !== undefined) {
        void bridge
          .listJonesUpdateBuilds()
          .catch(() => ({ builds: [], unavailable: true }))
          .then((list) => {
            if (reviewGeneration.current === generation) setBuildList(list);
          });
      }
      // Machines that still cache an older latest version add their rows while the dialog is open.
      setProviderCheck("dialog");
      // With no app update on offer, a newer build found now adds this app's row too.
      const appCheck =
        bridge && action === "none" && canCheckForUpdate(state)
          ? bridge.checkForUpdate()
          : undefined;
      void Promise.allSettled([appCheck, checkProviderUpdates({ quiet: true })]).then(() =>
        setProviderCheck(null),
      );
      return;
    }

    if (!bridge || !state) return;
    setIsActionPending(true);

    if (action === "download") {
      void downloadLocalUpdate(bridge, state, { notifyDownloaded: true }).finally(() =>
        setIsActionPending(false),
      );
      return;
    }

    if (action === "install") {
      setReleaseNotesOpen(false);
      void confirmAndInstallLocalUpdate(bridge, state).finally(() => setIsActionPending(false));
      return;
    }

    if (!prefersReducedMotion) {
      setIsCheckAnimationLatched(true);
      setCheckAnimationKey((key) => key + 1);
    }
    const appCheck = checkForSidebarUpdate(bridge);
    setProviderCheck("button");
    const providersChecked = checkProviderUpdates().finally(() => setProviderCheck(null));
    void Promise.allSettled([appCheck, providersChecked]).then(() => setIsActionPending(false));
  };

  const runEverything = async (providersOnly: boolean) => {
    if (confirmationInFlight.current) return;
    if (!everything.hasUpdates && localUpdateVersion === null) return;
    const bridge = window.desktopBridge;
    const runCombined = async () => {
      if (reviewedBuild !== undefined) {
        if ((await bridge?.selectJonesUpdateBuild?.(reviewedBuild)) !== true)
          throw new Error(
            "The reviewed build could not be reverified. Open Updates and review again.",
          );
        await everything.run({ reviewedBuild, ...(review && { installOptions: review.options }) });
        return;
      }
      await everything.run({
        ...(bridge && action === "download"
          ? {
              downloadLocal: (reportError) =>
                downloadLocalUpdate(bridge, state, { notifyDownloaded: false, reportError }),
            }
          : {}),
        ...(bridge && action !== "none"
          ? {
              installLocal: (reportError, version) =>
                installLocalUpdate(bridge, version, reportError),
            }
          : {}),
      });
    };
    const update = providersOnly ? everything.updateProvidersOnly : runCombined;
    if (update === undefined) return;
    confirmationInFlight.current = true;
    setIsConfirmingEverything(false);
    setIsActionPending(true);
    const result = await settlePromise(async () => {
      await update();
    });
    confirmationInFlight.current = false;
    setIsActionPending(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastUpdateError(
        providersOnly ? gt`Could not update providers` : gt`Could not update everything`,
        thrownErrorMessage(error, messages) ?? gt`An unexpected error occurred.`,
      );
    }
  };

  const handleCheckAnimationIteration = () => {
    setIsCheckAnimationLatched(
      shouldContinueDesktopUpdateCheckAnimation({
        isChecking: updateStatus === "checking" || isCheckingProviders,
        prefersReducedMotion,
      }),
    );
  };

  const manualVersion =
    state?.status === "manual" && !updatesDenial ? state.availableVersion : null;
  const confirmDialog = (
    <UpdateEverythingDialog
      open={isConfirmingEverything}
      onOpenChange={(open) => {
        if (!open) reviewGeneration.current++;
        setIsConfirmingEverything(open);
      }}
      version={everything.version}
      serversOnly={localUpdateVersion === null}
      providerCount={everything.providerCount}
      rows={review?.remainingRows ?? everything.rows}
      notes={[
        ...(manualVersion
          ? [gt`Update T3 Code to ${{ version: manualVersion }} manually on this machine.`]
          : []),
        ...(everything.uncheckedProvidersNote === null ? [] : [everything.uncheckedProvidersNote]),
      ]}
      releaseNotes={
        localUpdateVersion !== null && state && state.releaseNotes.length > 0 ? (
          <SidebarUpdateReleaseNotes embedded shell={window.desktopBridge} state={state} />
        ) : null
      }
      restarts={everything.restarts}
      checking={providerCheck === "dialog"}
      onConfirm={() => void runEverything(false)}
      {...(reviewedBuild === undefined
        ? {}
        : {
            title: gt`Review updates`,
            confirmLabel: review?.options.autoInstall.size
              ? gt`Download and auto-install`
              : gt`Download selected build`,
            buildReview: (
              <JonesBuildReview
                build={reviewedBuild}
                list={buildList}
                onSelect={setReviewedBuild}
                review={review}
              />
            ),
          })}
      {...(everything.updateProvidersOnly === undefined
        ? {}
        : { onProvidersOnly: () => void runEverything(true) })}
    />
  );

  const canRetryUpdateCheck =
    isElectron &&
    state?.enabled === true &&
    (state.status === "error" || providerCheckFailed) &&
    getDesktopUpdateDisabledReason(state, updatesDenial, messages) === null;

  let control: ReactNode = null;
  // Jones: an open, held or completed install plan keeps its Install status entrypoint.
  if (canRetryUpdateCheck || opensInstallStatus || showUpdateDetails || showCheckIcon) {
    const statusIcon = (
      <DesktopUpdateStatusIcon
        key={showCheckIcon ? checkAnimationKey : iconStatus}
        downloadPercent={state?.downloadPercent ?? null}
        isCheckAnimating={showCheckIcon && !prefersReducedMotion}
        onCheckAnimationIteration={handleCheckAnimationIteration}
        status={iconStatus}
      />
    );

    if (run !== null && !opensInstallStatus) {
      const local: UpdateRunLocalState =
        run.localVersion === null
          ? null
          : state?.status === "downloading"
            ? { status: "downloading", percent: state.downloadPercent }
            : { status: "waiting" };
      control = (
        <SidebarMenuItem
          data-sidebar-update=""
          className="@container/sidebar-update ms-auto flex min-w-8 flex-1"
        >
          <SidebarUpdateCapsule
            run={run}
            current={everything.machines}
            local={local}
            downloadMessage={downloadMessage}
            icon={statusIcon}
            {...(run.localVersion === null &&
            action === "install" &&
            localUpdateVersion !== null &&
            window.desktopBridge
              ? {
                  onRestart: async () => {
                    saveUpdateEverythingResult({
                      localVersion: localUpdateVersion,
                      updatedServers: 0,
                      updatedProviders: 0,
                      failures: [],
                      restarting: [],
                    });
                    if (!(await installLocalUpdate(window.desktopBridge!, localUpdateVersion))) {
                      clearSavedUpdateEverythingResult();
                    }
                  },
                }
              : {})}
          />
        </SidebarMenuItem>
      );
    } else {
      const updateButton = (
        <button
          type="button"
          aria-label={
            idleTooltip?.detail ? gt`${{ tooltip }}: ${{ detail: idleTooltip.detail }}` : tooltip
          }
          aria-disabled={isInteractionDisabled || undefined}
          className={cn(
            "inline-flex size-8 items-center justify-center rounded-full outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
            isInteractionDisabled ? "cursor-not-allowed" : "cursor-pointer",
            showUpdateIconState
              ? cn(
                  "bg-sidebar-control-surface text-sidebar-foreground",
                  !isInteractionDisabled && "hover:bg-sidebar-row-hover",
                )
              : cn(
                  "text-(--sidebar-icon-color)",
                  !isInteractionDisabled &&
                    "hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                ),
            disabled && !showUpdateIconState && "opacity-60",
          )}
          onClick={handleAction}
          onBlur={() => {
            suppressReleaseNotesFocusOpen.current = false;
            setReleaseNotesTriggerFocusVisible(false);
          }}
          onFocus={(event) => {
            const focusVisible = event.currentTarget.matches(":focus-visible");
            setReleaseNotesTriggerFocusVisible(focusVisible);
            if (!showReleaseNotesPopover || !focusVisible) return;
            if (suppressReleaseNotesFocusOpen.current) {
              suppressReleaseNotesFocusOpen.current = false;
              return;
            }
            flushSync(() => releaseNotesPopoverHandle.open(releaseNotesTriggerId));
          }}
          onKeyDown={(event) => {
            if (!showReleaseNotesPopover) return;
            openSidebarUpdateReleaseNotesPopoverOnForwardTab(
              event,
              releaseNotesPopoverHandle,
              releaseNotesTriggerId,
            );
          }}
        >
          {statusIcon}
        </button>
      );

      control = (
        <SidebarMenuItem
          data-sidebar-update=""
          className="ms-auto shrink-0 [[data-sidebar-update]+&]:ms-0"
        >
          <Popover
            handle={releaseNotesPopoverHandle}
            open={releaseNotesOpen && showReleaseNotesPopover}
            triggerId={releaseNotesTriggerId}
            onOpenChange={(open, details) => {
              if (open && !showReleaseNotesPopover) {
                details.cancel();
                return;
              }
              handleSidebarUpdateReleaseNotesPopoverOpenChange(open, details);
              if (!details.isCanceled) setReleaseNotesOpen(open);
            }}
          >
            <Tooltip disabled={showReleaseNotesPopover}>
              <TooltipTrigger
                id={releaseNotesTriggerId}
                render={
                  <PopoverTrigger
                    {...(!showReleaseNotesPopover
                      ? {
                          "aria-controls": undefined,
                          "aria-expanded": undefined,
                          "aria-haspopup": undefined,
                        }
                      : {})}
                    closeDelay={150}
                    handle={releaseNotesPopoverHandle}
                    id={releaseNotesTriggerId}
                    openOnHover={showReleaseNotesPopover}
                    render={updateButton}
                  />
                }
              />
              {!showReleaseNotesPopover ? (
                <TooltipPopup
                  align="center"
                  side="top"
                  variant={showUpdateDetails ? "glass" : "default"}
                >
                  {idleTooltip?.detail ? (
                    <div className="text-left">
                      <div className="font-medium">{idleTooltip.title}</div>
                      <div className="text-muted-foreground">{idleTooltip.detail}</div>
                    </div>
                  ) : (
                    <span className="whitespace-pre-line">
                      {tooltip}
                      {opensInstallStatus && downloadMessage ? `\n${downloadMessage}` : null}
                    </span>
                  )}
                </TooltipPopup>
              ) : null}
            </Tooltip>
            {showReleaseNotesPopover && state ? (
              <PopoverPopup
                align="center"
                aria-label={gt`Update release notes`}
                initialFocus={false}
                onKeyDownCapture={(event) => {
                  if (
                    event.key === "Escape" &&
                    releaseNotesPopupRef.current?.contains(document.activeElement)
                  ) {
                    suppressReleaseNotesFocusOpen.current = true;
                  }
                }}
                ref={releaseNotesPopupRef}
                side="top"
                tooltipStyle
              >
                <SidebarUpdateReleaseNotes shell={window.desktopBridge} state={state} />
              </PopoverPopup>
            ) : null}
          </Popover>
        </SidebarMenuItem>
      );
    }
  }

  return (
    <>
      {manualVersion && state && !run ? (
        <ManualUpdateNotice version={manualVersion} currentVersion={state.currentVersion} />
      ) : null}
      {control}
      {confirmDialog}
    </>
  );
}
