import {
  MAIN_ACTION_LABELS,
  mainRowDetail,
  mainsBadge,
  mainsCheckedLabel,
  mainsHeading,
  mainsSummary,
  type MainAction,
  type MainRow,
} from "@t3tools/client-runtime/jones/mains";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useMessages } from "gt-react";
import {
  CheckCheckIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  CircleXIcon,
  GitBranchIcon,
  SearchIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type RefObject } from "react";

import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../../components/ui/popover";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useMains } from "./useMains";

const stateIcons = {
  red: { icon: CircleXIcon, className: "text-destructive-foreground" },
  unknown: { icon: CircleHelpIcon, className: "text-muted-foreground" },
  green: { icon: CircleCheckIcon, className: "text-success-foreground" },
} satisfies Record<MainRow["state"], { icon: LucideIcon; className: string }>;

const actionIcons = {
  needs_you: { icon: TriangleAlertIcon, className: "text-warning-foreground" },
  diagnosing: { icon: SearchIcon, className: "text-foreground" },
  fix_open: { icon: PullRequestGlyph.pullRequest, className: "text-info-foreground" },
  reported: { icon: CheckCheckIcon, className: "text-muted-foreground" },
} satisfies Record<MainAction, { icon: LucideIcon; className: string }>;

/** One icon for every watched repository's main. Its size never depends on how many there are. */
export function MainsIndicator({
  anchor,
  onOpenThread,
}: {
  readonly anchor: RefObject<HTMLElement | null>;
  readonly onOpenThread: (thread: ScopedThreadRef) => void | Promise<void>;
}) {
  const messages = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const mains = useMains(nowMs);
  const [open, setOpen] = useState(false);
  if (mains === null) return null;
  const summary = mainsSummary(mains, messages, nowMs);
  const badge = mainsBadge(mains);

  const rows = (items: ReadonlyArray<MainRow>) =>
    items.length > 0 && (
      <ul className="border-t border-border/60 py-1">
        {items.map((row) => (
          <li key={row.key}>
            <MainRowLink
              row={row}
              nowMs={nowMs}
              onOpenThread={(thread) => {
                setOpen(false);
                void onOpenThread(thread);
              }}
            />
          </li>
        ))}
      </ul>
    );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={<Button variant="ghost-muted" size="icon-sm-pill" aria-label={summary} />}
          />
        }
        label={summary}
      >
        <span
          data-mains={mains.tone}
          className={cn(
            "relative grid size-4 place-items-center",
            stateIcons[mains.tone].className,
          )}
        >
          <GitBranchIcon className={cn("size-4", badge && "-translate-x-0.5 -translate-y-0.5")} />
          {badge && (
            <span
              aria-hidden="true"
              className={cn(
                "absolute -right-1.5 -bottom-1.5 grid h-3.5 min-w-3.5 place-items-center rounded-full px-0.5 text-3xs leading-none font-bold text-background tabular-nums",
                mains.tone === "red" ? "bg-destructive-foreground" : "bg-muted-foreground",
              )}
            >
              {badge}
            </span>
          )}
        </span>
      </SharedTooltipTrigger>
      <PopoverPopup anchor={anchor} align="start" width="md" padding="compact">
        <div className="flex items-baseline justify-between gap-2 pb-2">
          <PopoverTitle>{mainsHeading(mains, messages)}</PopoverTitle>
          <span className="shrink-0 text-2xs text-muted-foreground">
            {mainsCheckedLabel(mains, messages, nowMs)}
          </span>
        </div>
        <div className="-mx-1.5 max-h-80 overflow-y-auto">
          {rows(mains.red)}
          {rows(mains.unknown)}
          {rows(mains.green)}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function MainRowLink({
  row,
  nowMs,
  onOpenThread,
}: {
  readonly row: MainRow;
  readonly nowMs: number;
  readonly onOpenThread: (thread: ScopedThreadRef) => void;
}) {
  const messages = useMessages();
  const { icon: StateIcon, className: stateColor } = stateIcons[row.state];
  const action = row.action && actionIcons[row.action];
  const content = (
    <>
      <StateIcon aria-hidden="true" className={cn("mt-0.5 size-3.5 shrink-0", stateColor)} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center justify-between gap-2">
          <span className="truncate font-medium text-foreground">{row.name}</span>
          {row.action && action && (
            <span className={cn("flex shrink-0 items-center gap-1 text-2xs", action.className)}>
              <action.icon aria-hidden="true" className="size-3" />
              {messages(MAIN_ACTION_LABELS[row.action])}
            </span>
          )}
        </span>
        <span className="block wrap-anywhere text-2xs text-muted-foreground">
          {mainRowDetail(row, messages, nowMs)}
        </span>
      </span>
    </>
  );
  const className = "flex w-full min-w-0 gap-2 rounded-md px-1.5 py-1 text-left text-xs";
  const interactive =
    "outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  const { threadRef } = row;
  if (threadRef) {
    return (
      <button
        type="button"
        className={cn(className, interactive)}
        onClick={() => onOpenThread(threadRef)}
      >
        {content}
        <span className="sr-only">
          <T>Open thread</T>
        </span>
      </button>
    );
  }
  if (row.runUrl) {
    return (
      <a href={row.runUrl} target="_blank" rel="noreferrer" className={cn(className, interactive)}>
        {content}
        <span className="sr-only">
          <T>Open the run on GitHub</T>
        </span>
      </a>
    );
  }
  return <div className={className}>{content}</div>;
}
