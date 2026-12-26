import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { BanIcon, PinIcon } from "lucide-react";
import { useGT } from "gt-react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import { useSidebarAppearancePresentation } from "../sidebarAppearance/SidebarAppearanceContext";
import { observePersonalStatusSpacing, PersonalStatusPill } from "./PersonalStatusPill";
import { formatPersonalThreadCount, type PersonalThreadSummary } from "./personalPresentation";
import type { PersonalRecentAction, PersonalStatusFilter } from "./personalStatusFilter";

const nameIconClassName = "me-[0.4em] inline-block size-[1em] align-[-0.125em] [&>*]:size-full";
const TITLE_DOUBLE_CLICK_MS = 500;

type ActivePersonalStatusFilter = Exclude<PersonalStatusFilter, "all">;

export const personalStatusFilterLabels: Record<ActivePersonalStatusFilter, string> = {
  working: "Working",
  "hide-working": "Not working",
  input: "Needs input",
  "hide-input": "Doesn’t need input",
  done: "Done",
  "hide-done": "Not done",
  pinned: "Pinned",
};

export const personalStatusFilterColors: Record<ActivePersonalStatusFilter, string> = {
  working: "text-info-foreground",
  "hide-working": "text-info-foreground",
  input: "text-waiting",
  "hide-input": "text-waiting",
  done: "text-success-foreground",
  "hide-done": "text-success-foreground",
  pinned: "text-warning-foreground",
};

export function PersonalStatusFilterIcon({ filter }: { filter: ActivePersonalStatusFilter }) {
  const color = personalStatusFilterColors[filter];
  if (filter === "pinned") {
    return <PinIcon aria-hidden="true" className={`size-3 shrink-0 ${color}`} />;
  }
  return filter.startsWith("hide-") ? (
    <BanIcon aria-hidden="true" className={`size-3 shrink-0 ${color}`} />
  ) : (
    <span aria-hidden="true" className={`size-2 shrink-0 rounded-full bg-current ${color}`} />
  );
}

export function WorkstreamRailToggle({
  name,
  collapsed,
  onToggle,
}: {
  name: string;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <button
      type="button"
      data-workstream-rail-toggle
      aria-label={gt`Toggle ${{ name }} from the color bar`}
      aria-expanded={!collapsed}
      onClick={onToggle}
      className="absolute inset-y-0 -left-0.5 z-2 w-2 cursor-pointer rounded-l-lg hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    />
  );
}

export function PersonalSidebarGroupHeader({
  name,
  collapsed,
  onToggle,
  deferTitleToggle = false,
  summary,
  rosterTotal,
  nameIcon,
  onRenameRequested,
  nameEditor,
  hasContextMenu,
  statusFilter = null,
  onStatusFilterChange,
  recent,
  snoozeControl,
  newThreadControl,
  filterButtonsElsewhere = false,
}: {
  name: string;
  collapsed: boolean;
  // Return a reversal when title double-click rename is enabled.
  onToggle: () => void | (() => void);
  deferTitleToggle?: boolean;
  summary: PersonalThreadSummary;
  rosterTotal?: number;
  nameIcon?: ReactNode;
  onRenameRequested?: () => void;
  nameEditor?: ReactNode;
  hasContextMenu?: boolean;
  statusFilter?: PersonalStatusFilter | null;
  onStatusFilterChange?: (filter: PersonalStatusFilter | null) => void;
  recent?: PersonalRecentAction | undefined;
  snoozeControl?: ReactNode;
  newThreadControl?: ReactNode;
  /** Keeps the one-row header whatever the appearance says, for a host that draws the status pill. */
  filterButtonsElsewhere?: boolean;
}) {
  const appearance = useSidebarAppearancePresentation();
  const showFilterButtons =
    !filterButtonsElsewhere && appearance?.workstreamFilterButtons === "visible";
  const total = rosterTotal ?? summary.total;
  const numericCount = appearance?.countStyle === "numeric-right";
  const descriptionId = useId();
  const headerRef = useRef<HTMLDivElement>(null);
  const titleLaneRef = useRef<HTMLDivElement>(null);
  const titleBoxRef = useRef<HTMLDivElement>(null);
  const wrapProbeRef = useRef<HTMLSpanElement>(null);
  const titleProbeRef = useRef<HTMLSpanElement>(null);
  const titleProbeTextRef = useRef<HTMLSpanElement>(null);
  const titleProbeIconRef = useRef<HTMLSpanElement>(null);
  const countersRef = useRef<HTMLSpanElement>(null);
  const undoTitleClickRef = useRef<(() => void) | null>(null);
  const titleToggleTimer = useRef<number | undefined>(undefined);
  const commitTitleToggle = useStableCallback(() => {
    if (!collapsed) onToggle();
  });
  const cancelTitleToggle = () => {
    window.clearTimeout(titleToggleTimer.current);
    titleToggleTimer.current = undefined;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A pending title gesture belongs to the mounted header.
  useEffect(() => () => window.clearTimeout(titleToggleTimer.current), []);
  const description = `${formatPersonalThreadCount(total)}, ${summary.running} working, ${summary.attention} need attention, ${summary.done} done, ${summary.failed} failed.`;
  const hasNameIcon = Boolean(nameIcon);
  // Measure whether the title would wrap at its base unwrapped font size so
  // applying a smaller wrapped font size never oscillates back to one line.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize DOM wrapped attribute from layout measurement without React re-renders.
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    if (showFilterButtons || nameEditor) {
      delete header.dataset.personalGroupWrapped;
      return;
    }
    const box = titleBoxRef.current;
    const probe = wrapProbeRef.current;
    if (!box || !probe) return;
    const measure = () => {
      const boxWidth = box.getBoundingClientRect().width;
      probe.textContent = name;
      const probeWidth = probe.getBoundingClientRect().width;
      probe.textContent = "Mw0123456789";
      if (boxWidth > 0 && probeWidth > boxWidth + 0.5) {
        header.dataset.personalGroupWrapped = "true";
      } else {
        delete header.dataset.personalGroupWrapped;
      }
    };
    measure();
    return observeResize([box, probe], measure);
  }, [name, nameEditor, showFilterButtons]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fit the DOM counter pill to measured title lines and keep resize/font subscriptions mounted.
  useLayoutEffect(() => {
    if (!showFilterButtons) return;
    const lane = titleLaneRef.current;
    const probe = titleProbeRef.current;
    const probeText = titleProbeTextRef.current;
    const probeIcon = hasNameIcon ? titleProbeIconRef.current : null;
    const counters = countersRef.current;
    if (!lane || !probe || !probeText || !counters) return;
    const fit = () => {
      const setSpacing = (factor: number) =>
        counters.style.setProperty("--personal-status-spacing", String(factor));
      setSpacing(1);
      const standardWidth = counters.getBoundingClientRect().width;
      setSpacing(0.25);
      const minimumWidth = counters.getBoundingClientRect().width;
      const titleWidth = Math.max(
        0,
        lane.getBoundingClientRect().width -
          parseFloat(getComputedStyle(lane).columnGap) -
          minimumWidth,
      );
      if (nameEditor || titleWidth === 0 || standardWidth <= minimumWidth) return;

      // Measure real wrapped lines at minimum spacing. Spare space on either
      // visible line can return to the pill without changing its visible words.
      probeText.textContent = name;
      probe.style.width = `${titleWidth}px`;
      const range = document.createRange();
      range.selectNodeContents(probeText);
      const lines = Array.from(range.getClientRects()).filter((rect) => rect.width > 0);
      const visibleTop = lines[0]?.top;
      const secondTop = lines.find((rect) => rect.top !== visibleTop)?.top;
      const visibleLines = lines.filter(
        (rect) => rect.top === visibleTop || rect.top === secondTop,
      );
      const probeRect = probe.getBoundingClientRect();
      const rtl = getComputedStyle(probe).direction === "rtl";
      const usedWidth = (rect: DOMRect) =>
        rtl ? probeRect.right - rect.left : rect.right - probeRect.left;
      const widestLine = Math.max(
        0,
        probeIcon ? usedWidth(probeIcon.getBoundingClientRect()) : 0,
        ...visibleLines.map(usedWidth),
      );
      probe.style.width = "max-content";
      probeText.textContent = "Mw0123456789";
      const spare = Math.max(0, titleWidth - widestLine - 0.5);
      const factor = Math.min(1, 0.25 + (0.75 * spare) / (standardWidth - minimumWidth));
      setSpacing(Math.floor(factor * 1000) / 1000);
    };
    // The unwrapped probe observes typography independently of the fitted title;
    // all temporary measurements finish synchronously, without a frame loop.
    return observePersonalStatusSpacing(counters, [lane, probe, counters], fit);
  }, [name, nameEditor, hasNameIcon, showFilterButtons]);
  return (
    <div
      ref={headerRef}
      data-personal-group-header
      data-personal-group-layout={showFilterButtons ? "filters" : "compact"}
      data-personal-group-has-icon={
        !showFilterButtons && hasNameIcon && !nameEditor ? "" : undefined
      }
      className={`group/ws-header relative flex-1 rounded-md px-2 py-1 text-left hover:bg-sidebar-row-hover ${
        showFilterButtons
          ? "grid min-w-0 grid-cols-[minmax(0,1fr)] items-start gap-x-0.75"
          : "flex min-w-0 items-center justify-between gap-x-1.5"
      }`}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={`${collapsed ? "Expand" : "Collapse"} ${name}`}
              aria-describedby={descriptionId}
              aria-expanded={!collapsed}
              aria-keyshortcuts={hasContextMenu ? "Shift+F10" : undefined}
              onClick={() => {
                cancelTitleToggle();
                undoTitleClickRef.current = null;
                onToggle();
              }}
              className="absolute inset-0 cursor-pointer rounded-md focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        />
        <TooltipPopup side="right">
          <span className="block">{name}</span>
          <span className="block">{description}</span>
        </TooltipPopup>
      </Tooltip>
      <div
        ref={titleLaneRef}
        data-personal-group-title-lane
        className={`pointer-events-none relative flex min-w-0 gap-x-0.75 ${
          showFilterButtons ? "col-start-1 row-start-1 items-start" : "flex-1 items-center"
        }`}
      >
        {showFilterButtons ? (
          <span
            aria-hidden="true"
            className="pointer-events-none invisible absolute inset-0 overflow-hidden"
          >
            <span
              data-personal-group-title
              ref={titleProbeRef}
              className="block w-max break-words text-sm font-semibold leading-5"
            >
              {hasNameIcon ? <span ref={titleProbeIconRef} className={nameIconClassName} /> : null}
              <span ref={titleProbeTextRef}>Mw0123456789</span>
            </span>
          </span>
        ) : null}
        {!showFilterButtons && hasNameIcon && !nameEditor ? (
          <span
            aria-hidden="true"
            data-personal-group-icon
            className="inline-flex shrink-0 items-center justify-center overflow-hidden [&>*]:size-full"
          >
            {nameIcon}
          </span>
        ) : null}
        <div
          ref={titleBoxRef}
          data-personal-group-title-body
          className="relative min-w-0 flex-auto [&_input]:pointer-events-auto"
        >
          {!showFilterButtons && !nameEditor ? (
            <span
              aria-hidden="true"
              data-personal-group-wrap-probe
              ref={wrapProbeRef}
              className="pointer-events-none invisible absolute top-0 left-0 whitespace-nowrap text-sm font-semibold leading-5"
            />
          ) : null}
          {nameEditor ?? (
            <span
              data-personal-group-title
              data-testid="personal-workstream-title"
              onClick={(event) => {
                event.stopPropagation();
                if (onRenameRequested && event.detail !== 0) {
                  if (event.detail === 1) {
                    cancelTitleToggle();
                    if (deferTitleToggle) {
                      // Dismissing a routed arrival cannot be undone by a second click.
                      undoTitleClickRef.current = null;
                      titleToggleTimer.current = window.setTimeout(() => {
                        titleToggleTimer.current = undefined;
                        commitTitleToggle();
                      }, TITLE_DOUBLE_CLICK_MS);
                    } else {
                      // Reversible toggles can follow the native double-click interval.
                      undoTitleClickRef.current = onToggle() ?? null;
                    }
                  }
                } else {
                  cancelTitleToggle();
                  undoTitleClickRef.current = null;
                  onToggle();
                }
              }}
              onDoubleClick={
                onRenameRequested
                  ? (event) => {
                      event.stopPropagation();
                      cancelTitleToggle();
                      undoTitleClickRef.current?.();
                      undoTitleClickRef.current = null;
                      onRenameRequested();
                    }
                  : undefined
              }
              className={`pointer-events-auto w-fit min-w-0 max-w-full cursor-pointer [[data-workstream-header][draggable=true]_&]:cursor-grab [[data-workstream-header][draggable=true]_&]:active:cursor-grabbing text-sm font-semibold leading-5 ${
                showFilterButtons ? "line-clamp-2 break-words" : "block truncate"
              }`}
            >
              {showFilterButtons && hasNameIcon ? (
                <span aria-hidden="true" className={nameIconClassName}>
                  {nameIcon}
                </span>
              ) : null}
              {name}
            </span>
          )}
        </div>
        {showFilterButtons ? (
          <PersonalStatusPill
            ref={countersRef}
            summary={summary}
            statusFilter={statusFilter}
            {...(onStatusFilterChange ? { onStatusFilterChange } : {})}
            recent={recent}
            onInteract={() => {
              cancelTitleToggle();
              undoTitleClickRef.current = null;
            }}
          />
        ) : null}
      </div>
      {!showFilterButtons ? (
        <div
          data-personal-group-trailing
          className="pointer-events-none relative flex shrink-0 items-center gap-1.5"
        >
          <div className="grid items-center justify-items-end [&:has([data-snooze-open])>[data-personal-group-count]]:opacity-0">
            <span
              data-personal-group-count="inline"
              data-jones-board-count
              aria-hidden="true"
              className={`col-start-1 row-start-1 whitespace-nowrap text-xs font-medium tabular-nums ${
                snoozeControl || newThreadControl
                  ? "group-hover/ws-header:opacity-0 group-focus-within/ws-header:opacity-0"
                  : ""
              }`}
            >
              {summary.failed > 0 ? (
                <>
                  <span className="text-thread-failed">{summary.failed}</span>
                  <span
                    data-jones-board-count-separator
                    className="mx-[0.3em] text-muted-foreground/60"
                  >
                    ·
                  </span>
                </>
              ) : null}
              <span className="text-muted-foreground">{total}</span>
            </span>
            {snoozeControl || newThreadControl ? (
              <div className="col-start-1 row-start-1 flex items-center gap-0.5">
                {snoozeControl}
                {newThreadControl}
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="pointer-events-none relative col-start-1 row-start-2 flex min-w-0 items-center gap-1.5">
          {numericCount ? (
            <span
              data-personal-group-count="footer"
              data-jones-board-count
              aria-hidden="true"
              className="mt-0.5 flex min-w-0 flex-1 items-baseline justify-end whitespace-nowrap font-medium tabular-nums"
            >
              {summary.failed > 0 ? (
                <>
                  <span className="text-thread-failed">{summary.failed} failed</span>
                  <span
                    data-jones-board-count-separator
                    className="mx-[0.4em] text-muted-foreground/60"
                  >
                    ·
                  </span>
                </>
              ) : null}
              <span className="text-muted-foreground">{total}</span>
            </span>
          ) : (
            <span
              data-jones-board-count
              className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-2 text-xs leading-4 text-sidebar-muted-foreground"
            >
              <span className="tabular-nums">{formatPersonalThreadCount(total)}</span>
              {summary.failed > 0 ? (
                <span className="ml-auto text-right text-thread-failed tabular-nums">
                  {summary.failed} failed
                </span>
              ) : null}
            </span>
          )}
          {snoozeControl || newThreadControl ? (
            <div className="flex shrink-0 items-center gap-0.5">
              {snoozeControl}
              {newThreadControl}
            </div>
          ) : null}
        </div>
      )}
      <span id={descriptionId} className="sr-only">
        {description}
      </span>
    </div>
  );
}
