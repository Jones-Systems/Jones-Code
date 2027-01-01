import "./runningAgentsPill.css";
import { useAtomValue } from "@effect/atom-react";
import {
  describeJarvisDeliveryReason,
  resolveJarvisDeliveryBadge,
  resolveJarvisDispatcherStage,
  resolveJarvisPillState,
  type JarvisControlRequest,
  type JarvisControlResult,
  type JarvisDispatcherTarget,
  type JarvisStatusSnapshot,
} from "@t3tools/contracts/jones/jarvisStatus";
import { BotIcon, MicIcon } from "lucide-react";
import { part, plural, useGT } from "gt-react";
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";

import { Menu, MenuItem, MenuPopup, MenuSeparator } from "../../components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { toastManager } from "../../components/ui/toast";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { MachineIcon } from "../remoteAgentLineage/MachineIcon";
import {
  resolveRunningAgentsPillAppearance,
  type ResolvedRunningAgentsPillAppearance,
} from "../sidebarAppearance/threadBoardAppearance";
import { useStoredThreadBoardAppearance } from "../sidebarAppearance/useThreadBoardAppearance";
import {
  dismissJarvisDelivery,
  hasDesktopJarvisControl,
  runDesktopJarvisControl,
  useDesktopJarvisStatus,
  useDismissedJarvisDeliveryId,
} from "./jarvisStatus";
import {
  runningTotal,
  summarizeRunningAgents,
  type MachineRunningAgentsInput,
  type RunningAgentsSummary,
} from "./model";
import { runningAgentsByEnvironmentAtom } from "./state";

const deliveryActionClassName =
  "rounded-sm px-1 whitespace-nowrap underline underline-offset-2 outline-hidden hover:no-underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

type DispatcherAction =
  | { readonly target: JarvisDispatcherTarget; readonly note?: undefined }
  | { readonly target: null; readonly note: string };

/**
 * Decides whether a held delivery offers its original Dispatcher. It never substitutes the
 * current Dispatcher: after a rotation or failover that would be a different thread.
 */
function resolveDispatcherAction(
  delivery: NonNullable<JarvisStatusSnapshot["lastDelivery"]>,
  summary: RunningAgentsSummary,
  gt: ReturnType<typeof useGT>,
): DispatcherAction | null {
  const stage = resolveJarvisDispatcherStage(delivery.code);
  if (stage === "none") return null;
  const target = delivery.dispatcherTarget;
  if (target === undefined) {
    // While routing, no Dispatcher thread may have been chosen, so there is nothing to miss.
    return stage === "dispatched"
      ? { target: null, note: gt`Original Dispatcher thread unavailable for this alert.` }
      : null;
  }
  // Saved machines include disconnected and disabled ones, whose thread view explains the
  // state. A machine this app does not know would open an empty route instead.
  if (!summary.machines.some((machine) => machine.environmentId === target.environmentId)) {
    return {
      target: null,
      note: gt`Original Dispatcher is on an environment this app does not know.`,
    };
  }
  return { target };
}

function describeJarvisStatus(
  status: JarvisStatusSnapshot | null,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (status === null || status.availability !== "connected") return null;
  switch (status.captureState) {
    case "recording":
      return gt`Jarvis: Recording`;
    case "ready":
      return gt`Jarvis: Ready`;
    case "busy":
      return gt`Jarvis: Processing`;
    case "muted":
      return gt`Jarvis: Muted`;
    case "starting":
      return gt`Jarvis: Starting`;
    case "held":
      return gt`Jarvis: Held`;
    case "off":
    case null:
      return null;
  }
}

/** Says what became of one Missed Me click. The heard phrases go to this toast and nowhere else. */
function showMissedReportToast(result: JarvisControlResult | null, gt: ReturnType<typeof useGT>) {
  const report = result?.missedReport;
  if (result?.ok && report) {
    const phrases = report.heard.map((text) => `“${text}”`).join(", ");
    toastManager.add({
      type: "success",
      title:
        report.seconds === 120
          ? gt`Saved the last 2 minutes`
          : gt`${plural(
              { count: report.seconds },
              {
                one: part`Saved the last ${{ count: report.seconds }} second`,
                other: part`Saved the last ${{ count: report.seconds }} seconds`,
              },
            )}`,
      description: phrases
        ? gt`Jarvis heard: ${{ phrases }}`
        : gt`Jarvis didn't hear anything close to a start phrase`,
    });
    return;
  }
  switch (result?.missedReason) {
    case "history_off":
      toastManager.add({
        type: "warning",
        title: gt`Nothing was saved`,
        description: gt`Jarvis debug history is turned off.`,
      });
      return;
    case "nothing_recorded":
      toastManager.add({
        type: "warning",
        title: gt`Nothing was saved`,
        description: gt`Jarvis has no recent audio to keep.`,
      });
      return;
    case "storage_full":
      toastManager.add({
        type: "warning",
        title: gt`Nothing was saved`,
        description: gt`Jarvis is out of storage space for reports.`,
      });
      return;
    case undefined:
      toastManager.add({
        type: "warning",
        title: gt`Could not confirm the report`,
        description: gt`Jarvis may or may not have saved it.`,
      });
  }
}

/** Agents running across every saved machine, with a per-machine breakdown on hover. */
export function SidebarRunningAgentsPill({
  onOpenDispatcher,
}: {
  onOpenDispatcher?: ((target: JarvisDispatcherTarget) => void) | undefined;
}) {
  const countsByEnvironment = useAtomValue(runningAgentsByEnvironmentAtom);
  const { environments } = useEnvironments();
  const jarvisStatus = useDesktopJarvisStatus();
  const storedBoard = useStoredThreadBoardAppearance();
  if (environments.length === 0) return null;
  const summary = summarizeRunningAgents(
    environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.displayLabel,
      machineKind: environment.serverConfig?.environment.platform.machine,
      enabled: environment.entry.enabled,
      counts: countsByEnvironment.get(environment.environmentId) ?? null,
    })),
  );
  return (
    <RunningAgentsPill
      summary={summary}
      jarvisStatus={jarvisStatus}
      appearance={resolveRunningAgentsPillAppearance(storedBoard)}
      enableJarvisControls
      onOpenDispatcher={onOpenDispatcher}
    />
  );
}

export function RunningAgentsPill({
  summary,
  jarvisStatus = null,
  appearance,
  enableJarvisControls = false,
  onOpenDispatcher,
}: {
  summary: RunningAgentsSummary;
  jarvisStatus?: JarvisStatusSnapshot | null | undefined;
  appearance?: ResolvedRunningAgentsPillAppearance | undefined;
  enableJarvisControls?: boolean;
  /** Opens the original Dispatcher thread. Navigation only: the alert stays until dismissed. */
  onOpenDispatcher?: ((target: JarvisDispatcherTarget) => void) | undefined;
}) {
  const gt = useGT();
  const storedBoard = useStoredThreadBoardAppearance();
  const resolvedAppearance = appearance ?? resolveRunningAgentsPillAppearance(storedBoard);
  const jarvisPillState = resolveJarvisPillState(jarvisStatus);
  const jarvisDetail = describeJarvisStatus(jarvisStatus, gt);
  const useMicMorph =
    jarvisPillState === "recording" && resolvedAppearance.recordingStyle === "mic-morph";

  const dismissedCaptureId = useDismissedJarvisDeliveryId();
  const delivery = jarvisStatus?.lastDelivery;
  const activeDelivery = delivery?.captureId !== dismissedCaptureId ? delivery : null;
  const deliveryBadge = resolveJarvisDeliveryBadge(activeDelivery);
  const pillBadge = jarvisPillState === "recording" ? null : deliveryBadge;
  const deliveryLabel =
    deliveryBadge === "amber" ? gt`Last delivery held` : gt`Last delivery failed`;
  const dispatcherAction =
    onOpenDispatcher && activeDelivery
      ? resolveDispatcherAction(activeDelivery, summary, gt)
      : null;

  const hasJarvisControl =
    enableJarvisControls &&
    hasDesktopJarvisControl() &&
    jarvisStatus !== null &&
    jarvisStatus.availability !== "unsupported";
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [controlPending, setControlPending] = useState(false);
  const triggerId = useId();
  const dispatcherNoteId = useId();
  const pillRef = useRef<HTMLSpanElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  function cancelClose() {
    clearTimeout(closeTimer.current);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release the pending hover timer when the pill unmounts.
  useEffect(() => () => clearTimeout(closeTimer.current), []);

  function openPopover() {
    cancelClose();
    if (!menuOpen) setPopoverOpen(true);
  }

  function closePopover() {
    cancelClose();
    setPopoverOpen(false);
  }

  function scheduleClose() {
    cancelClose();
    closeTimer.current = setTimeout(() => {
      if (!popupRef.current?.contains(document.activeElement)) setPopoverOpen(false);
    }, 180);
  }

  function openMenu() {
    closePopover();
    setMenuOpen(true);
  }

  async function runControl(request: JarvisControlRequest) {
    if (controlPending) return;
    setControlPending(true);
    let result: JarvisControlResult | null = null;
    try {
      result = await runDesktopJarvisControl(request);
    } catch {
      result = null;
    }
    setControlPending(false);
    if (request.action === "report_missed") {
      showMissedReportToast(result, gt);
      return;
    }
    if (!result?.ok) toastManager.add({ type: "error", title: gt`Jarvis control failed` });
  }

  const known = summary.knownMachineCount > 0;
  const isIdle = !known || summary.total === 0;
  const headline = known
    ? gt`${plural(
        { count: summary.total },
        {
          one: part`${{ count: summary.total }} agent running`,
          other: part`${{ count: summary.total }} agents running`,
        },
      )}`
    : gt`Running agents unavailable: no machine is connected`;
  const unknownNote =
    known && summary.unknownMachineCount > 0
      ? gt`${plural(
          { count: summary.unknownMachineCount },
          {
            one: part`${{ count: summary.unknownMachineCount }} machine is not connected, so its agents are not counted`,
            other: part`${{ count: summary.unknownMachineCount }} machines are not connected, so their agents are not counted`,
          },
        )}`
      : null;

  const ariaLabelParts = [
    headline,
    unknownNote ? `${unknownNote}.` : null,
    jarvisDetail,
    pillBadge ? deliveryLabel : null,
  ].filter((segment): segment is string => segment !== null);
  const ariaLabel = ariaLabelParts.join(". ").replaceAll("..", ".");

  const pillStyle = {
    "--running-agents-dark-backing": (resolvedAppearance.darkBacking / 100).toFixed(2),
  } as CSSProperties;

  return (
    <>
      <Popover
        open={popoverOpen && !menuOpen}
        triggerId={triggerId}
        onOpenChange={(open) => (open ? openPopover() : closePopover())}
      >
        <PopoverTrigger
          id={triggerId}
          nativeButton={false}
          render={
            <span
              ref={pillRef}
              role="img"
              tabIndex={0}
              aria-label={ariaLabel}
              aria-keyshortcuts={hasJarvisControl ? "Shift+F10" : undefined}
              data-running-agents={known ? summary.total : "unknown"}
              data-running-agents-pill=""
              data-running-agents-idle={isIdle ? "true" : "false"}
              data-running-agents-default-style={resolvedAppearance.defaultStyle}
              data-jarvis-state={jarvisPillState}
              data-jarvis-recording-style={resolvedAppearance.recordingStyle}
              data-jarvis-delivery-alert={pillBadge ?? undefined}
              onPointerEnter={openPopover}
              onPointerLeave={scheduleClose}
              onFocus={openPopover}
              onContextMenu={(event) => {
                if (!hasJarvisControl) return;
                event.preventDefault();
                openMenu();
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") closePopover();
                if (
                  hasJarvisControl &&
                  (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
                ) {
                  event.preventDefault();
                  openMenu();
                }
              }}
              style={pillStyle}
              className="relative z-10 inline-flex h-6 shrink-0 cursor-default items-center gap-1 rounded-full px-2 text-xs leading-none font-medium tabular-nums outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset [-webkit-app-region:no-drag]"
            />
          }
        >
          {useMicMorph ? (
            <>
              <span aria-hidden="true" data-jarvis-rec-dot="" />
              <MicIcon aria-hidden="true" className="size-3.5 shrink-0" />
            </>
          ) : (
            <BotIcon aria-hidden="true" className="size-3.5 shrink-0 -translate-y-[0.5px]" />
          )}
          <span aria-hidden="true" className="inline-flex items-center leading-none">
            {unknownNote ? <span className="opacity-85">~</span> : null}
            {known ? summary.total : "–"}
          </span>
          {pillBadge ? (
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full"
              data-jarvis-delivery-indicator={pillBadge}
            />
          ) : null}
        </PopoverTrigger>
        <PopoverPopup
          ref={popupRef}
          side="bottom"
          tooltipStyle
          initialFocus={false}
          finalFocus={false}
          onPointerEnter={cancelClose}
          onPointerLeave={scheduleClose}
          onFocus={cancelClose}
          aria-label={headline}
        >
          <div className="flex min-w-48 flex-col gap-1.5 py-0.5">
            <span className="font-medium">{headline}</span>
            <ul className="flex flex-col gap-1">
              {summary.machines.map((machine) => (
                <li key={machine.environmentId} className="flex items-center gap-2">
                  <MachineIcon
                    label={machine.label}
                    kind={machine.machineKind}
                    className="size-3.5 shrink-0"
                  />
                  <span className="min-w-0 flex-1 truncate">{machine.label}</span>
                  <MachineDetail machine={machine} />
                </li>
              ))}
            </ul>
            {unknownNote ? <span className="text-muted-foreground">{unknownNote}</span> : null}
            {jarvisDetail ? (
              <span
                data-jarvis-tooltip-status=""
                className={cn(
                  "border-t border-border/60 pt-1 text-xs font-medium",
                  jarvisPillState === "recording"
                    ? "text-destructive"
                    : jarvisPillState === "ready"
                      ? "text-success-foreground"
                      : "text-muted-foreground",
                )}
              >
                {jarvisDetail}
              </span>
            ) : null}
            {activeDelivery && deliveryBadge ? (
              <div
                data-jarvis-delivery-card=""
                className={cn(
                  "flex max-w-72 flex-col gap-0.5 rounded-md border px-2 py-1.5",
                  deliveryBadge === "amber"
                    ? "border-warning/25 bg-warning-surface text-warning-foreground"
                    : "border-destructive/25 bg-destructive/10 text-destructive-foreground",
                )}
              >
                <div className="flex flex-wrap items-start gap-x-2 gap-y-0.5">
                  <span className="min-w-0 flex-1 font-medium">{deliveryLabel}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    {dispatcherAction ? (
                      <button
                        type="button"
                        data-jarvis-open-dispatcher=""
                        aria-disabled={dispatcherAction.target === null ? "true" : undefined}
                        aria-describedby={
                          dispatcherAction.target === null ? dispatcherNoteId : undefined
                        }
                        className={cn(
                          deliveryActionClassName,
                          dispatcherAction.target === null &&
                            "cursor-not-allowed no-underline opacity-60",
                        )}
                        onClick={() => {
                          const target = dispatcherAction.target;
                          if (target === null || onOpenDispatcher === undefined) return;
                          // Navigation only: the alert stays until the owner dismisses it.
                          closePopover();
                          onOpenDispatcher(target);
                        }}
                      >
                        {gt`Open Dispatcher`}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={deliveryActionClassName}
                      onClick={() => {
                        pillRef.current?.focus();
                        dismissJarvisDelivery(activeDelivery.captureId);
                      }}
                    >
                      {gt`Dismiss`}
                    </button>
                  </div>
                </div>
                <span className="text-popover-foreground">
                  {describeJarvisDeliveryReason(activeDelivery.code)}
                </span>
                {dispatcherAction?.target === null ? (
                  <span
                    id={dispatcherNoteId}
                    data-jarvis-dispatcher-unavailable=""
                    className="text-muted-foreground"
                  >
                    {dispatcherAction.note}
                  </span>
                ) : null}
              </div>
            ) : null}
            {hasJarvisControl ? (
              <span className="text-muted-foreground">{gt`Right-click for Jarvis controls`}</span>
            ) : null}
          </div>
        </PopoverPopup>
      </Popover>
      {hasJarvisControl ? (
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuPopup
            ref={focusJarvisMenu}
            anchor={pillRef}
            side="bottom"
            align="start"
            aria-label={gt`Jarvis controls`}
          >
            {jarvisStatus.availability === "offline" ? (
              <MenuItem
                disabled={controlPending}
                onClick={() => void runControl({ action: "start" })}
              >
                {gt`Start Jarvis`}
              </MenuItem>
            ) : (
              <ConnectedJarvisMenuItems
                status={jarvisStatus}
                pending={controlPending}
                onControl={runControl}
              />
            )}
          </MenuPopup>
        </Menu>
      ) : null}
    </>
  );
}

function focusJarvisMenu(menu: HTMLDivElement | null) {
  // Let Base UI record the return target, then catch arrow keys before its next-frame focus.
  if (menu) queueMicrotask(() => menu.focus({ preventScroll: true }));
}

function ConnectedJarvisMenuItems({
  status,
  pending,
  onControl,
}: {
  status: JarvisStatusSnapshot;
  pending: boolean;
  onControl: (request: JarvisControlRequest) => Promise<void>;
}) {
  const gt = useGT();
  const { captureState, activeCaptureId, missedReportAvailable } = status;
  const canPause =
    captureState === "ready" ||
    captureState === "busy" ||
    captureState === "recording" ||
    captureState === "starting";
  const canResume = captureState === "muted" || captureState === "held" || captureState === "off";
  return (
    <>
      {missedReportAvailable !== undefined ? (
        <MenuItem
          disabled={pending || !missedReportAvailable}
          onClick={() => void onControl({ action: "report_missed" })}
        >
          {gt`Missed Me`}
        </MenuItem>
      ) : null}
      {canPause ? (
        <MenuItem disabled={pending} onClick={() => void onControl({ action: "pause" })}>
          {gt`Pause Jarvis`}
        </MenuItem>
      ) : null}
      {canResume ? (
        <MenuItem disabled={pending} onClick={() => void onControl({ action: "resume" })}>
          {gt`Resume Jarvis`}
        </MenuItem>
      ) : null}
      {captureState === "recording" && activeCaptureId ? (
        <MenuItem
          disabled={pending}
          onClick={() => void onControl({ action: "cancel", captureId: activeCaptureId })}
        >
          {gt`Cancel Recording`}
        </MenuItem>
      ) : null}
      {captureState !== "off" ? (
        <>
          {canPause || canResume ? <MenuSeparator /> : null}
          <MenuItem
            variant="destructive"
            disabled={pending}
            onClick={() => void onControl({ action: "off" })}
          >
            {gt`Turn Off Jarvis`}
          </MenuItem>
        </>
      ) : null}
    </>
  );
}

function MachineDetail({ machine }: { machine: MachineRunningAgentsInput }) {
  const gt = useGT();
  const counts = machine.counts;
  if (counts === null) {
    return (
      <span className="shrink-0 text-muted-foreground">
        {machine.enabled ? gt`Not connected` : gt`Connection disabled`}
      </span>
    );
  }
  const segments = [
    counts.agents > 0
      ? gt`${plural(
          { count: counts.agents },
          {
            one: part`${{ count: counts.agents }} agent`,
            other: part`${{ count: counts.agents }} agents`,
          },
        )}`
      : null,
    counts.subagents > 0
      ? gt`${plural(
          { count: counts.subagents },
          {
            one: part`${{ count: counts.subagents }} subagent`,
            other: part`${{ count: counts.subagents }} subagents`,
          },
        )}`
      : null,
    counts.needsInput > 0
      ? gt`${plural(
          { count: counts.needsInput },
          {
            one: part`${{ count: counts.needsInput }} needs you`,
            other: part`${{ count: counts.needsInput }} need you`,
          },
        )}`
      : null,
    counts.queued > 0
      ? gt`${plural(
          { count: counts.queued },
          {
            one: part`${{ count: counts.queued }} queued`,
            other: part`${{ count: counts.queued }} queued`,
          },
        )}`
      : null,
  ].filter((segment) => segment !== null);
  return (
    <span
      className={cn(
        "shrink-0 tabular-nums",
        runningTotal(counts) > 0 ? "text-foreground" : "text-muted-foreground",
      )}
    >
      {segments.length === 0 ? gt({ context: "no agents running" })`Idle` : segments.join(" · ")}
    </span>
  );
}
