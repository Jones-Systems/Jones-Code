import "../sidebarAppearance/statusPill.css";
import type { CSSProperties } from "react";
import { T } from "gt-react";
import { ClockIcon, PinIcon } from "lucide-react";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import {
  resolveStatusPillAppearance,
  type ThreadBoardAppearance,
} from "../sidebarAppearance/threadBoardAppearance";
import { useStoredThreadBoardAppearance } from "../sidebarAppearance/useThreadBoardAppearance";
import { DOUBLE_CLICK_WINDOW_MS, useTimedClick } from "../useTimedClick";
import { nextThreadStatusFilter, type ThreadStatusCounts, type ThreadStatusFilter } from "./model";

const labels = {
  all: "all threads",
  working: "working",
  input: "needs input",
  done: "done",
  "hide-working": "Hide working",
  pinned: "pinned",
  recent: "recent",
};

const statuses = [
  {
    status: "working",
    dot: "bg-info-foreground",
    text: "text-info-foreground",
    selectedSegment: "bg-info-foreground/20",
    pillTone: "bg-info-foreground/15 ring-1 ring-inset ring-info-foreground/35",
  },
  {
    status: "input",
    dot: "bg-waiting",
    text: "text-waiting",
    selectedSegment: "bg-waiting/20",
    pillTone: "bg-waiting/15 ring-1 ring-inset ring-waiting/35",
  },
  {
    status: "done",
    dot: "bg-success-foreground",
    text: "text-success-foreground",
    selectedSegment: "bg-success-foreground/20",
    pillTone: "bg-success-foreground/15 ring-1 ring-inset ring-success-foreground/35",
  },
] as const;

const headerSpacing = "var(--sidebar-header-spacing, 1)";

export function ThreadStatusFilterPill({
  counts,
  total,
  filter,
  onCycle,
  onHideWorking,
  onRecent,
  boardAppearance,
}: {
  counts: ThreadStatusCounts;
  /** Every unsettled thread, whatever the activity window. */
  total?: number | undefined;
  filter: ThreadStatusFilter;
  onCycle: () => void;
  onHideWorking?: (() => void) | undefined;
  onRecent?: (() => void) | undefined;
  boardAppearance?: ThreadBoardAppearance | undefined;
}) {
  const storedBoard = useStoredThreadBoardAppearance();
  const resolved = resolveStatusPillAppearance(boardAppearance ?? storedBoard);
  const enabled = useClientSettings((settings) => settings.threadActivityWindowEnabled);
  const amount = useClientSettings((settings) => settings.threadActivityWindowAmount);
  const unit = useClientSettings((settings) => settings.threadActivityWindowUnit);
  const windowLabel = enabled
    ? ` Activity in the past ${amount} ${unit}; Done includes read completions. All shows every thread.`
    : "";
  const timedClick = useTimedClick();
  const totalLabel =
    total === undefined ? "" : `${total} unsettled ${total === 1 ? "thread" : "threads"}. `;
  const label = `${totalLabel}${counts.working} working, ${counts.input} needs input, ${counts.done} done. Showing ${labels[filter]}. Next: ${labels[nextThreadStatusFilter(filter)]}. Double-click within ${DOUBLE_CLICK_WINDOW_MS} ms to hide working threads; triple-click for recent threads.${windowLabel}`;

  const isIdle = filter === "all";
  const isPinned = filter === "pinned";
  const isPinnedBadge = isPinned && resolved.pinnedStyle === "badge";
  const isPinnedCounts = isPinned && resolved.pinnedStyle === "counts";
  const isRecent = filter === "recent";
  const isBadge = isPinnedBadge || isRecent;
  const BadgeIcon = isRecent ? ClockIcon : PinIcon;
  const positiveEntry = statuses.find((entry) => entry.status === filter);
  const pillToneClass = isPinnedBadge
    ? "bg-warning/15 ring-1 ring-inset ring-warning/40"
    : isPinnedCounts
      ? "bg-warning/12 ring-1 ring-inset ring-warning/40"
      : filter === "hide-working" || isRecent
        ? "bg-sidebar-foreground/14 ring-1 ring-inset ring-sidebar-foreground/30"
        : positiveEntry
          ? positiveEntry.pillTone
          : "";

  const pillStyle = {
    height: `${resolved.height}px`,
    fontSize: `${resolved.fontSize}px`,
    paddingInline: `calc(${isBadge ? (resolved.itemPadding > 0 ? resolved.itemPadding + 3 : 0) : resolved.outerPadding}px * ${headerSpacing})`,
    gap: `calc(${isBadge ? resolved.dotGap : resolved.itemGap}px * ${headerSpacing})`,
    ...(isIdle
      ? {
          "--status-pill-idle-bg": `color-mix(in oklab, var(--sidebar-foreground) ${resolved.bgOpacity}%, transparent)`,
          "--status-pill-idle-bg-hover": `color-mix(in oklab, var(--sidebar-foreground) ${Math.min(100, resolved.bgOpacity + 5)}%, transparent)`,
        }
      : {}),
  } as CSSProperties;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            data-status-pill="option-c"
            data-status-pill-idle={String(isIdle)}
            data-status-pill-pinned-style={resolved.pinnedStyle}
            onClick={(event) => timedClick(event, onCycle, onHideWorking, onRecent)}
            style={pillStyle}
            className={cn(
              "relative z-10 inline-flex shrink-0 cursor-pointer items-center rounded-full leading-none font-medium tabular-nums outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset [-webkit-app-region:no-drag]",
              pillToneClass,
            )}
          >
            {isBadge ? (
              <span
                aria-hidden="true"
                data-status-pill-pinned-badge={isPinnedBadge ? "" : undefined}
                data-status-pill-recent-badge={isRecent ? "" : undefined}
                style={{ gap: `calc(${resolved.dotGap}px * ${headerSpacing})` }}
                className={cn(
                  "inline-flex shrink-0 items-center font-semibold",
                  isRecent ? "text-sidebar-foreground" : "text-warning-foreground",
                )}
              >
                {resolved.pinIconSize > 0 ? (
                  <BadgeIcon
                    style={{
                      width: `${resolved.pinIconSize}px`,
                      height: `${resolved.pinIconSize}px`,
                    }}
                    className="shrink-0"
                  />
                ) : null}
                <span>{isRecent ? <T>Recent</T> : <T>Pinned</T>}</span>
              </span>
            ) : (
              <>
                {isPinnedCounts ? (
                  <span
                    aria-hidden="true"
                    data-status-pill-pinned-prefix
                    style={{
                      height: `${resolved.innerHeight}px`,
                      paddingInlineStart: `calc(${resolved.itemPadding > 0 ? 2 : 0}px * ${headerSpacing})`,
                      paddingInlineEnd: `calc(${resolved.dotGap}px * ${headerSpacing})`,
                      marginInlineEnd: `calc(1px * ${headerSpacing})`,
                    }}
                    className="inline-flex shrink-0 items-center border-r border-warning/30 text-warning-foreground"
                  >
                    {resolved.pinIconSize > 0 ? (
                      <PinIcon
                        style={{
                          width: `${resolved.pinIconSize}px`,
                          height: `${resolved.pinIconSize}px`,
                        }}
                        className="shrink-0"
                      />
                    ) : null}
                  </span>
                ) : null}
                {total === undefined ? null : (
                  <span
                    aria-hidden="true"
                    data-status-pill-total
                    style={{
                      height: `${resolved.innerHeight}px`,
                      paddingInline: `calc(${resolved.itemPadding}px * ${headerSpacing})`,
                    }}
                    className="inline-flex shrink-0 items-center border-r border-sidebar-foreground/20 text-sidebar-foreground"
                  >
                    {total}
                  </span>
                )}
                {statuses.map(({ status, dot, text, selectedSegment }) => {
                  const countValue = counts[status];
                  const active = filter === status;
                  const dimmed = Boolean(positiveEntry && !active);
                  const excluded = filter === "hide-working" && status === "working";
                  return (
                    <span
                      key={status}
                      aria-hidden="true"
                      data-status-pill-segment={status}
                      style={{
                        height: `${resolved.innerHeight}px`,
                        paddingInline: `calc(${resolved.itemPadding}px * ${headerSpacing})`,
                        gap: `calc(${resolved.dotGap}px * ${headerSpacing})`,
                      }}
                      className={cn(
                        "inline-flex shrink-0 items-center rounded-full leading-none",
                        active && cn(selectedSegment, "font-semibold"),
                        countValue > 0 || active ? text : "text-sidebar-muted-foreground/50",
                        dimmed && "opacity-40",
                        excluded && "opacity-50",
                      )}
                    >
                      {resolved.dotSize > 0 ? (
                        <span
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
                    </span>
                  );
                })}
              </>
            )}
          </button>
        }
      />
      <TooltipPopup side="bottom">{label}</TooltipPopup>
    </Tooltip>
  );
}
