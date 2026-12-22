import "../sidebarAppearance/statusPill.css";
import { T, useGT } from "gt-react";
import { useRef, type CSSProperties, type MouseEvent, type Ref } from "react";
import { PinIcon } from "lucide-react";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import {
  resolveStatusPillAppearance,
  type ThreadBoardAppearance,
} from "../sidebarAppearance/threadBoardAppearance";
import { useStoredThreadBoardAppearance } from "../sidebarAppearance/useThreadBoardAppearance";
import { DOUBLE_CLICK_WINDOW_MS } from "../useTimedClick";
import type { PersonalThreadSummary } from "./personalPresentation";
import type { PersonalRecentAction, PersonalStatusFilter } from "./personalStatusFilter";

const statuses = [
  {
    status: "working",
    name: "Working",
    count: "running",
    dot: "bg-info-foreground",
    text: "text-info-foreground",
    selectedSegment: "bg-info-foreground/20",
    pillTone: "bg-info-foreground/15 ring-1 ring-inset ring-info-foreground/35",
  },
  {
    status: "input",
    name: "Needs input",
    count: "attention",
    dot: "bg-waiting",
    text: "text-waiting",
    selectedSegment: "bg-waiting/20",
    pillTone: "bg-waiting/15 ring-1 ring-inset ring-waiting/35",
  },
  {
    status: "done",
    name: "Done",
    count: "done",
    dot: "bg-success-foreground",
    text: "text-success-foreground",
    selectedSegment: "bg-success-foreground/20",
    pillTone: "bg-success-foreground/15 ring-1 ring-inset ring-success-foreground/35",
  },
] as const;

const filterSpacing = "var(--jones-board-filter-spacing-factor, var(--personal-status-spacing, 1))";

export function observePersonalStatusSpacing(
  pill: HTMLElement,
  elements: readonly Element[],
  fit: () => void,
): () => void {
  const scope = pill.closest("[data-jones-board-filter-spacing]");
  let disposed = false;
  const update = () => {
    if (!disposed && scope?.getAttribute("data-jones-board-filter-spacing") !== "fixed") fit();
  };
  update();
  const stop = observeResize(elements, update);
  // Switching from Fixed to Adaptive can keep the same width until a fresh fit.
  const modeObserver = scope ? new MutationObserver(update) : null;
  if (scope) {
    modeObserver?.observe(scope, {
      attributes: true,
      attributeFilter: ["data-jones-board-filter-spacing"],
    });
  }
  document.fonts.addEventListener("loadingdone", update);
  void document.fonts.ready.then(update);
  return () => {
    disposed = true;
    stop();
    modeObserver?.disconnect();
    document.fonts.removeEventListener("loadingdone", update);
  };
}

/**
 * Status counters that double as filters, shared by the Workstreams header and
 * optional per-Workstream headers. Click selects or clears a status (or resets
 * from hide-working / pinned); double-click anywhere within 250 ms hides
 * working threads; triple-click anywhere restores the filter the sequence began
 * with and opens the sidebar's Recent view. A host without that view, such as a
 * pop-out gutter, filters to pinned threads instead.
 */
export function PersonalStatusPill({
  summary,
  statusFilter = null,
  onStatusFilterChange,
  recent,
  onInteract,
  surface = "group",
  boardAppearance,
  ref,
}: {
  summary: Pick<PersonalThreadSummary, "running" | "attention" | "done">;
  statusFilter?: PersonalStatusFilter | null;
  onStatusFilterChange?: (filter: PersonalStatusFilter | null) => void;
  recent?: PersonalRecentAction | undefined;
  // Lets a host discard state that a counter click supersedes, such as a pending title-click undo.
  onInteract?: () => void;
  surface?: "header" | "group";
  boardAppearance?: ThreadBoardAppearance | undefined;
  ref?: Ref<HTMLSpanElement>;
}) {
  const gt = useGT();
  const storedBoard = useStoredThreadBoardAppearance();
  const resolved = resolveStatusPillAppearance(boardAppearance ?? storedBoard);
  const pointerSequence = useRef<{ at: number; count: number } | null>(null);
  const restoreFilter = useRef<(() => void) | null>(null);
  const tripleClickResult = recent ? "recent threads" : "pinned only";
  const effectiveFilter = statusFilter === "all" ? null : statusFilter;
  const isIdle = effectiveFilter === null;
  const isPinned = effectiveFilter === "pinned";
  const isPinnedBadge = isPinned && resolved.pinnedStyle === "badge";
  const isPinnedCounts = isPinned && resolved.pinnedStyle === "counts";
  const isExcludedMode =
    effectiveFilter === "hide-working" ||
    effectiveFilter === "hide-input" ||
    effectiveFilter === "hide-done";
  const positiveEntry = statuses.find((entry) => entry.status === effectiveFilter);
  const pillToneClass = isPinnedBadge
    ? "bg-warning/15 ring-1 ring-inset ring-warning/40"
    : isPinnedCounts
      ? "bg-warning/12 ring-1 ring-inset ring-warning/40"
      : isExcludedMode
        ? "bg-sidebar-foreground/14 ring-1 ring-inset ring-sidebar-foreground/30"
        : positiveEntry
          ? positiveEntry.pillTone
          : "";

  const handleTimedAction = (event: MouseEvent<HTMLElement>, onSingle: () => void) => {
    event.stopPropagation();
    onInteract?.();
    if (!onStatusFilterChange) return;
    if (event.detail === 0) {
      pointerSequence.current = null;
      onSingle();
      return;
    }
    const previous = pointerSequence.current;
    const rapid =
      previous !== null &&
      event.timeStamp >= previous.at &&
      event.timeStamp - previous.at <= DOUBLE_CLICK_WINDOW_MS;
    const count = rapid ? previous.count + 1 : 1;
    pointerSequence.current = { at: event.timeStamp, count };
    if (count === 1) {
      restoreFilter.current = recent?.capture() ?? null;
      onSingle();
    } else if (count === 2) onStatusFilterChange("hide-working");
    else if (count === 3) {
      if (recent) {
        restoreFilter.current?.();
        recent.show();
      } else onStatusFilterChange("pinned");
    }
  };

  const segmentPadding = `calc(${resolved.itemPadding}px * ${filterSpacing})`;
  const dotGap = `calc(${resolved.dotGap}px * ${filterSpacing})`;
  const useLegacyGroupBg = surface === "group" && !resolved.hasExplicitBgOpacity;

  const pillStyle = {
    height: `${resolved.height}px`,
    fontSize: `${resolved.fontSize}px`,
    paddingInline: `calc(${resolved.outerPadding}px * ${filterSpacing})`,
    gap: `calc(${resolved.itemGap}px * ${filterSpacing})`,
    ...(isIdle
      ? useLegacyGroupBg
        ? {
            "--status-pill-idle-bg":
              "color-mix(in oklab, var(--color-muted) var(--jones-pill-bg, 30%), transparent)",
            "--status-pill-idle-bg-hover":
              "color-mix(in oklab, var(--color-muted) calc(var(--jones-pill-bg, 30%) + 12%), transparent)",
          }
        : {
            "--status-pill-idle-bg": `color-mix(in oklab, var(--sidebar-foreground) ${resolved.bgOpacity}%, transparent)`,
            "--status-pill-idle-bg-hover": `color-mix(in oklab, var(--sidebar-foreground) ${Math.min(100, resolved.bgOpacity + 5)}%, transparent)`,
          }
      : {}),
  } as CSSProperties;

  const pinnedAriaLabel = gt`Pinned threads only. Click to use global status filter; double-click within ${DOUBLE_CLICK_WINDOW_MS} ms to hide working threads; triple-click for ${tripleClickResult}.`;

  return (
    <span
      ref={ref}
      data-workstream-header-control
      data-personal-status-pill
      data-personal-status-surface={surface}
      data-status-pill="option-c"
      data-status-pill-idle={String(isIdle)}
      data-status-pill-pinned-style={resolved.pinnedStyle}
      style={pillStyle}
      className={cn(
        "pointer-events-auto relative inline-flex cursor-default shrink-0 items-center rounded-full leading-none font-medium tabular-nums [-webkit-app-region:no-drag]",
        pillToneClass,
      )}
      draggable={false}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onDragStart={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {isPinnedBadge ? (
        onStatusFilterChange ? (
          <button
            type="button"
            data-status-pill-pinned-badge
            aria-label={pinnedAriaLabel}
            aria-pressed="true"
            style={{
              height: `${resolved.innerHeight}px`,
              paddingInline: segmentPadding,
              gap: dotGap,
            }}
            className="inline-flex shrink-0 cursor-pointer items-center rounded-full font-semibold text-warning-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={(event) => handleTimedAction(event, () => onStatusFilterChange(null))}
          >
            {resolved.pinIconSize > 0 ? (
              <PinIcon
                aria-hidden="true"
                style={{ width: `${resolved.pinIconSize}px`, height: `${resolved.pinIconSize}px` }}
                className="shrink-0"
              />
            ) : null}
            <span>
              <T>Pinned</T>
            </span>
          </button>
        ) : (
          <span
            data-status-pill-pinned-badge
            style={{
              height: `${resolved.innerHeight}px`,
              paddingInline: segmentPadding,
              gap: dotGap,
            }}
            className="inline-flex shrink-0 cursor-default items-center rounded-full font-semibold text-warning-foreground"
          >
            {resolved.pinIconSize > 0 ? (
              <PinIcon
                aria-hidden="true"
                style={{ width: `${resolved.pinIconSize}px`, height: `${resolved.pinIconSize}px` }}
                className="shrink-0"
              />
            ) : null}
            <span>
              <T>Pinned</T>
            </span>
          </span>
        )
      ) : (
        <>
          {isPinnedCounts ? (
            onStatusFilterChange ? (
              <button
                type="button"
                data-status-pill-pinned-prefix
                aria-label={pinnedAriaLabel}
                aria-pressed="true"
                style={{
                  height: `${resolved.innerHeight}px`,
                  paddingInlineStart: `calc(${resolved.itemPadding > 0 ? 2 : 0}px * ${filterSpacing})`,
                  paddingInlineEnd: dotGap,
                  marginInlineEnd: `calc(1px * ${filterSpacing})`,
                }}
                className="inline-flex shrink-0 cursor-pointer items-center border-r border-warning/30 text-warning-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={(event) => handleTimedAction(event, () => onStatusFilterChange(null))}
              >
                {resolved.pinIconSize > 0 ? (
                  <PinIcon
                    aria-hidden="true"
                    style={{
                      width: `${resolved.pinIconSize}px`,
                      height: `${resolved.pinIconSize}px`,
                    }}
                    className="shrink-0"
                  />
                ) : null}
              </button>
            ) : (
              <span
                data-status-pill-pinned-prefix
                style={{
                  height: `${resolved.innerHeight}px`,
                  paddingInlineStart: `calc(${resolved.itemPadding > 0 ? 2 : 0}px * ${filterSpacing})`,
                  paddingInlineEnd: dotGap,
                  marginInlineEnd: `calc(1px * ${filterSpacing})`,
                }}
                className="inline-flex shrink-0 cursor-default items-center border-r border-warning/30 text-warning-foreground"
              >
                {resolved.pinIconSize > 0 ? (
                  <PinIcon
                    aria-hidden="true"
                    style={{
                      width: `${resolved.pinIconSize}px`,
                      height: `${resolved.pinIconSize}px`,
                    }}
                    className="shrink-0"
                  />
                ) : null}
              </span>
            )
          ) : null}
          {statuses.map(({ status, name: statusName, count, dot, text, selectedSegment }) => {
            const countValue = summary[count];
            const excluded = effectiveFilter === `hide-${status}`;
            const active = effectiveFilter === status;
            const dimmed = Boolean(positiveEntry && !active);
            const state = active
              ? "selected"
              : excluded
                ? "excluded"
                : effectiveFilter === null
                  ? "using global status filter"
                  : "not selected";
            const actionText =
              active || isExcludedMode
                ? "use global status filter"
                : `show only ${statusName.toLowerCase()}`;
            const segmentLabel = gt`${statusName}: ${countValue}, ${state}. Click to ${actionText}; double-click within ${DOUBLE_CLICK_WINDOW_MS} ms to hide working threads; triple-click for ${tripleClickResult}.`;
            const content = (
              <>
                {resolved.dotSize > 0 ? (
                  <span
                    aria-hidden="true"
                    data-status-pill-dot={status}
                    style={{
                      width: `${resolved.dotSize}px`,
                      height: `${resolved.dotSize}px`,
                    }}
                    className={cn(
                      "shrink-0 rounded-full",
                      dot,
                      countValue === 0 && !active && "opacity-45",
                      excluded && "opacity-50",
                    )}
                  />
                ) : null}
                <span
                  data-status-pill-count={status}
                  className={cn(excluded && "line-through decoration-2")}
                >
                  {countValue}
                </span>
              </>
            );
            const segmentClass = cn(
              "inline-flex shrink-0 items-center rounded-full leading-none transition-colors",
              active && cn(selectedSegment, "font-semibold"),
              countValue > 0 || active ? text : "text-sidebar-muted-foreground/50",
              dimmed && "opacity-40 hover:opacity-85",
              excluded && "opacity-50",
            );
            const segmentStyle: CSSProperties = {
              height: `${resolved.innerHeight}px`,
              paddingInline: segmentPadding,
              gap: dotGap,
            };
            return onStatusFilterChange ? (
              <button
                key={status}
                type="button"
                data-status-pill-segment={status}
                aria-label={segmentLabel}
                aria-pressed={active || excluded}
                className={cn(
                  segmentClass,
                  "cursor-pointer outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  !active && "hover:bg-sidebar-foreground/[0.06]",
                )}
                style={segmentStyle}
                onClick={(event) =>
                  handleTimedAction(event, () =>
                    onStatusFilterChange(active || isExcludedMode ? null : status),
                  )
                }
              >
                {content}
              </button>
            ) : (
              <span
                key={status}
                data-status-pill-segment={status}
                className={cn(segmentClass, "cursor-default")}
                style={segmentStyle}
              >
                {content}
              </span>
            );
          })}
        </>
      )}
    </span>
  );
}
