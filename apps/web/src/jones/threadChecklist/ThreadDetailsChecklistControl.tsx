import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadChecklistSummary } from "@t3tools/contracts/jones/threadChecklist";
import { T, useGT } from "gt-react";
import { ListChecksIcon } from "lucide-react";

import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../../components/chat/threadDetailsPanelStyles";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useThreadChecklist } from "./atoms";

export function ThreadDetailsChecklistControlView(props: {
  /** Combined progress over every checklist on the thread. */
  readonly summary: ThreadChecklistSummary;
  /** Number of checklists on the thread; defaults to one. */
  readonly checklistCount?: number;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { total, done, needsYou, waiting, blocked } = props.summary;
  const checklistCount = props.checklistCount ?? 1;
  const hasItems = total > 0;
  const allDone = hasItems && done === total;
  const hasAttention = needsYou > 0 || blocked > 0 || waiting > 0;

  const tooltipParts: Array<string> = [];
  if (checklistCount > 1) {
    tooltipParts.push(gt`${{ checklistCount }} checklists`);
  }
  if (hasItems) {
    tooltipParts.push(gt`${{ done }} of ${{ total }} completed`);
    if (needsYou > 0) tooltipParts.push(gt`${{ needsYou }} need your input`);
    if (blocked > 0) tooltipParts.push(gt`${{ blocked }} blocked`);
    if (waiting > 0) tooltipParts.push(gt`${{ waiting }} waiting`);
    tooltipParts.push(gt`Open checklist in side panel.`);
  } else {
    tooltipParts.push(gt`Create or open a persistent checklist for this thread.`);
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ThreadDetailsControl
            data-testid="thread-details-checklist-button"
            onClick={props.onOpen}
          />
        }
      >
        <ListChecksIcon
          aria-hidden
          className={cn(THREAD_DETAILS_PANEL_ICON_CLASS, allDone && "text-success")}
        />
        <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
          {checklistCount > 1 ? <T>Checklists</T> : <T>Checklist</T>}
          {hasItems ? (
            <>
              <span aria-hidden className="text-muted-foreground/60">
                {" · "}
              </span>
              <span
                className={cn(
                  "tabular-nums",
                  allDone ? "text-success-foreground" : "text-muted-foreground",
                )}
              >
                {done}/{total}
              </span>
            </>
          ) : null}
        </span>
        {hasItems && hasAttention ? (
          <span
            aria-hidden
            className={cn(
              "ml-auto size-1.5 shrink-0 rounded-full",
              needsYou > 0 ? "bg-warning" : blocked > 0 ? "bg-destructive" : "bg-info",
            )}
          />
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="left">{tooltipParts.join(" · ")}</TooltipPopup>
    </Tooltip>
  );
}

export function ThreadDetailsChecklistControl(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpen: () => void;
}) {
  const state = useThreadChecklist(props.threadRef, true);
  if (!state.supported) return null;
  return (
    <ThreadDetailsChecklistControlView
      summary={state.summary}
      checklistCount={state.checklists.length}
      onOpen={props.onOpen}
    />
  );
}
