import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useState } from "react";

import ChatMarkdown from "../../components/ChatMarkdown";
import { Button } from "../../components/ui/button";
import { useAssistantMessageText, useQuietThreadVisibleTurnItems } from "../../state/entities";
import { precedingAssistantMessageId } from "./contextMessage";

/**
 * The assistant message that led up to the question, behind a neutral `Context` pill. Closed it
 * costs nothing: the message text is only read while the drawer is open.
 */
export function AttentionContextDrawer({
  threadRef,
  requestId,
  cwd,
}: {
  threadRef: ScopedThreadRef;
  requestId: string;
  cwd: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const rows = useQuietThreadVisibleTurnItems(threadRef);
  const messageId = precedingAssistantMessageId(
    rows.map((row) => row.item),
    requestId,
  );
  const text = useAssistantMessageText(threadRef, open ? (messageId ?? undefined) : undefined);
  if (messageId === null) return null;
  return (
    <div data-slot="attention-context" className="flex min-w-0 flex-col gap-1.5 px-3">
      <div className="flex">
        <Button
          type="button"
          size="xs-pill"
          variant="secondary"
          data-slot="attention-context-toggle"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <T context="noun, the earlier message that led to a question">Context</T>
          {open ? <ChevronUpIcon aria-hidden /> : <ChevronDownIcon aria-hidden />}
        </Button>
      </div>
      {open ? (
        <div
          data-slot="attention-context-body"
          className="max-h-48 overflow-y-auto overscroll-contain rounded-lg border border-border/60 bg-muted/30 px-3 py-2"
        >
          {text === null ? (
            <p className="text-xs text-muted-foreground">
              <T>The earlier message is not available.</T>
            </p>
          ) : (
            <ChatMarkdown
              text={text}
              cwd={cwd}
              threadRef={threadRef}
              className="text-xs leading-relaxed text-foreground/80"
            />
          )}
        </div>
      ) : null}
    </div>
  );
}
