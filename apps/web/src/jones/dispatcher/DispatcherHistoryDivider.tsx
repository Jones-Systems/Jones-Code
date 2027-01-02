import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, useGT, useMessages, Var } from "gt-react";
import { HistoryIcon, RotateCwIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";

export function DispatcherLoadEarlierSessionButton({
  sessionTitle,
  onLoadEarlier,
}: {
  readonly sessionTitle: string | null;
  readonly onLoadEarlier: () => void;
}) {
  const gt = useGT();
  const label = sessionTitle
    ? gt`Load earlier session (${{ title: sessionTitle }})`
    : gt`Load earlier session`;

  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane pb-2">
        <button
          type="button"
          data-dispatcher-load-earlier-session="true"
          onClick={onLoadEarlier}
          className="flex w-full cursor-pointer items-center gap-3 py-1.5 text-muted-foreground text-xs hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span aria-hidden="true" className="h-px flex-1 bg-border/70" />
          <span className="shrink-0">{label}</span>
          <span aria-hidden="true" className="h-px flex-1 bg-border/70" />
        </button>
      </div>
    </div>
  );
}

export function DispatcherContextResetDivider({
  sessionTitle,
  timestamp,
  timestampFormat,
  onOpenThread,
}: {
  readonly sessionTitle: string | null;
  readonly timestamp: string | null;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const displayTitle = sessionTitle ?? gt`Earlier Dispatcher session`;
  const formattedTimestamp = timestamp
    ? formatDayAwareTimestamp(timestamp, timestampFormat, undefined, undefined, messages)
    : null;
  const timestampTooltip = timestamp
    ? formatChatTimestampTooltip(timestamp, timestampFormat, messages)
    : null;

  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane py-3">
        <div
          role="separator"
          aria-label={gt`New Dispatcher session context boundary`}
          data-dispatcher-history-divider="context-reset"
          data-dispatcher-history-session-title={sessionTitle ?? undefined}
          className="flex flex-col gap-2"
        >
          <div className="flex items-center gap-3">
            <span aria-hidden="true" className="h-px flex-1 bg-border/80" />
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <RotateCwIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span>
                <T>New Dispatcher session</T>
              </span>
            </span>
            <span aria-hidden="true" className="h-px flex-1 bg-border/80" />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/75 bg-card/70 px-3 py-2 text-xs">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                <span className="font-medium text-foreground">{displayTitle}</span>
                {formattedTimestamp && timestampTooltip ? (
                  <SharedTooltipTrigger
                    render={<span className="text-muted-foreground tabular-nums" />}
                    label={timestampTooltip}
                  >
                    {"· "}
                    {formattedTimestamp}
                  </SharedTooltipTrigger>
                ) : null}
              </div>
              <p className="text-muted-foreground">
                {sessionTitle ? (
                  <T>
                    Messages above are from <Var>{sessionTitle}</Var> and are not in active context
                    unless replied to or quoted.
                  </T>
                ) : (
                  <T>
                    Messages above are from the earlier Dispatcher session and are not in active
                    context unless replied to or quoted.
                  </T>
                )}
              </p>
            </div>
            <div className="shrink-0">
              <Button variant="outline" size="xs" onClick={onOpenThread}>
                <T>Open thread</T>
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function DispatcherSessionBoundaryDivider({
  sessionTitle,
  timestamp,
  timestampFormat,
  onOpenThread,
}: {
  readonly sessionTitle: string | null;
  readonly timestamp: string | null;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const displayTitle = sessionTitle ?? gt`Earlier Dispatcher session`;
  const formattedTimestamp = timestamp
    ? formatDayAwareTimestamp(timestamp, timestampFormat, undefined, undefined, messages)
    : null;
  const timestampTooltip = timestamp
    ? formatChatTimestampTooltip(timestamp, timestampFormat, messages)
    : null;

  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane py-2">
        <div
          role="separator"
          aria-label={gt`Earlier Dispatcher session boundary`}
          data-dispatcher-history-divider="session"
          data-dispatcher-history-session-title={sessionTitle ?? undefined}
          className="flex items-center gap-2.5 text-xs text-muted-foreground"
        >
          <span aria-hidden="true" className="h-px flex-1 bg-border/60" />
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <HistoryIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate font-medium text-foreground/85">{displayTitle}</span>
            {formattedTimestamp && timestampTooltip ? (
              <SharedTooltipTrigger
                render={<span className="shrink-0 tabular-nums" />}
                label={timestampTooltip}
              >
                {"· "}
                {formattedTimestamp}
              </SharedTooltipTrigger>
            ) : null}
          </span>
          <div className="shrink-0">
            <Button variant="ghost-muted" size="xs" onClick={onOpenThread}>
              <T>Open thread</T>
            </Button>
          </div>
          <span aria-hidden="true" className="h-px flex-1 bg-border/60" />
        </div>
      </div>
    </div>
  );
}
