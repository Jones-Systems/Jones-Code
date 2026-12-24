import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { use } from "react";

import { TimelineRowCtx, type TimelineRow } from "../../components/chat/timelineRowContext";
import ThreadChecklistChatCard from "./ThreadChecklistChatCard";

/** A live checklist card an agent showed with `showInChat`, synced with the side panel. */
export function ThreadChecklistTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "thread-checklist" }>;
}) {
  const ctx = use(TimelineRowCtx);
  // Checklist tools only reach threads hosted by the conversation's own environment.
  const threadRef = scopeThreadRef(
    ctx.activeThreadEnvironmentId,
    ThreadId.make(row.checklistCard.threadId),
  );
  return (
    <div className="min-w-0 px-1">
      <ThreadChecklistChatCard
        threadRef={threadRef}
        checklistId={row.checklistCard.checklistId}
        conversationThreadRef={ctx.threadRef}
      />
    </div>
  );
}
