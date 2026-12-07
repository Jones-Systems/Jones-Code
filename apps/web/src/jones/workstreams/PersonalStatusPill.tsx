import { T, useGT } from "gt-react";
import { useRef, type MouseEvent, type Ref } from "react";
import { PinIcon } from "lucide-react";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { DOUBLE_CLICK_WINDOW_MS } from "../useTimedClick";
import type { PersonalThreadSummary } from "./personalPresentation";
import type { PersonalStatusFilter } from "./personalStatusFilter";

const statuses = [
  {
    status: "working",
    name: "Working",
    count: "running",
    dot: "bg-info-foreground",
    activeText: "text-info-foreground",
    selectedSegment: "bg-info-foreground/15",
    pillTone: "bg-info-foreground/12 ring-info-foreground/35",
  },
  {
    status: "input",
    name: "Needs input",
    count: "attention",
    dot: "bg-waiting",
    activeText: "text-waiting",
    selectedSegment: "bg-waiting/15",
    pillTone: "bg-waiting/12 ring-waiting/35",
  },
  {
    status: "done",
    name: "Done",
    count: "done",
    dot: "bg-success-foreground",
    activeText: "text-success-foreground",
    selectedSegment: "bg-success-foreground/15",
    pillTone: "bg-success-foreground/12 ring-success-foreground/35",
  },
] as const;

const filterSpacing = "var(--jones-board-filter-spacing-factor, var(--personal-status-spacing, 1))";
const segmentPadding = `calc(5px * ${filterSpacing})`;
const dotGap = `calc(3px * ${filterSpacing})`;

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
 * working threads; triple-click anywhere filters to pinned threads only.
 */
export function PersonalStatusPill({
  summary,
  statusFilter = null,
  onStatusFilterChange,
  onInteract,
  surface = "group",
  ref,
}: {
  summary: Pick<PersonalThreadSummary, "running" | "attention" | "done">;
  statusFilter?: PersonalStatusFilter | null;
  onStatusFilterChange?: (filter: PersonalStatusFilter | null) => void;
  // Lets a host discard state that a counter click supersedes, such as a pending title-click undo.
  onInteract?: () => void;
  surface?: "header" | "group";
  ref?: Ref<HTMLSpanElement>;
}) {
  const gt = useGT();
  const pointerSequence = useRef<{ at: number; count: number } | null>(null);
  const effectiveFilter = statusFilter === "all" ? null : statusFilter;
  const isPinned = effectiveFilter === "pinned";
  const isExcludedMode =
    effectiveFilter === "hide-working" ||
    effectiveFilter === "hide-input" ||
    effectiveFilter === "hide-done";
  const positiveEntry = statuses.find((entry) => entry.status === effectiveFilter);
  const idleTone =
    surface === "header"
      ? "bg-muted/40 ring-sidebar-foreground/12 hover:bg-muted/60 hover:ring-sidebar-foreground/20"
      : "ring-sidebar-foreground/10 hover:ring-sidebar-foreground/20";
  const pillToneClass = isPinned
    ? "bg-warning/15 ring-warning/40"
    : isExcludedMode
      ? "bg-muted/60 ring-foreground/35"
      : positiveEntry
        ? positiveEntry.pillTone
        : idleTone;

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
    if (count === 1) onSingle();
    else if (count === 2) onStatusFilterChange("hide-working");
    else if (count === 3) onStatusFilterChange("pinned");
  };

  return (
    <span
      ref={ref}
      data-workstream-header-control
      data-personal-status-pill
      data-personal-status-surface={surface}
      style={{
        gap: `calc(var(--jones-board-filter-gap, 1px) * ${filterSpacing})`,
        ...(surface === "group" && effectiveFilter === null
          ? {
              backgroundColor:
                "color-mix(in oklab, var(--color-muted) var(--jones-pill-bg, 30%), transparent)",
            }
          : {}),
      }}
      className={cn(
        "pointer-events-auto relative inline-flex h-6 cursor-default shrink-0 items-center rounded-full px-1 text-xs font-medium tabular-nums ring-1 ring-inset [-webkit-app-region:no-drag]",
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
      {isPinned ? (
        onStatusFilterChange ? (
          <button
            type="button"
            aria-label={gt`Pinned threads only. Click to use global status filter; double-click within ${DOUBLE_CLICK_WINDOW_MS} ms to hide working threads; triple-click for pinned only.`}
            aria-pressed="true"
            className="inline-flex h-4.5 shrink-0 cursor-pointer items-center gap-1 rounded-full px-1.5 font-semibold text-warning-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={(event) => handleTimedAction(event, () => onStatusFilterChange(null))}
          >
            <PinIcon aria-hidden="true" className="size-3 shrink-0" />
            <span>
              <T>Pinned</T>
            </span>
          </button>
        ) : (
          <span className="inline-flex h-4.5 shrink-0 cursor-default items-center gap-1 rounded-full px-1.5 font-semibold text-warning-foreground">
            <PinIcon aria-hidden="true" className="size-3 shrink-0" />
            <span>
              <T>Pinned</T>
            </span>
          </span>
        )
      ) : (
        statuses.map(({ status, name: statusName, count, dot, activeText, selectedSegment }) => {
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
          const segmentLabel = gt`${statusName}: ${countValue}, ${state}. Click to ${actionText}; double-click within ${DOUBLE_CLICK_WINDOW_MS} ms to hide working threads; triple-click for pinned only.`;
          const content = (
            <>
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  dot,
                  countValue === 0 && !active && "opacity-45",
                  excluded && "opacity-40",
                )}
              />
              <span className={cn(excluded && "line-through decoration-2")}>{countValue}</span>
            </>
          );
          const segmentClass = cn(
            "inline-flex h-4.5 shrink-0 items-center rounded-full leading-none transition-colors",
            active
              ? cn(selectedSegment, activeText, "font-semibold")
              : countValue > 0
                ? "text-sidebar-foreground/90"
                : "text-sidebar-muted-foreground/50",
            dimmed && "opacity-45 hover:opacity-85",
            excluded && "opacity-60",
          );
          return onStatusFilterChange ? (
            <button
              key={status}
              type="button"
              aria-label={segmentLabel}
              aria-pressed={active || excluded}
              className={cn(
                segmentClass,
                "cursor-pointer outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                !active && "hover:bg-sidebar-foreground/[0.06]",
              )}
              style={{ paddingInline: segmentPadding, gap: dotGap }}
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
              className={cn(segmentClass, "cursor-default")}
              style={{ paddingInline: segmentPadding, gap: dotGap }}
            >
              {content}
            </span>
          );
        })
      )}
    </span>
  );
}
