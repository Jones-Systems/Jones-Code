import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";

import ChatMarkdown from "../../components/ChatMarkdown";
import { Button } from "../../components/ui/button";
import { useAssistantMessageText, useQuietThreadVisibleTurnItems } from "../../state/entities";
import { precedingAssistantMessageId } from "./contextMessage";

/** The message that led up to the question, or `null` when there is none. */
function usePrecedingMessageId(threadRef: ScopedThreadRef, requestId: string): string | null {
  const rows = useQuietThreadVisibleTurnItems(threadRef);
  return precedingAssistantMessageId(
    rows.map((row) => row.item),
    requestId,
  );
}

/**
 * The neutral `Context` pill in the card's header, which opens `AttentionContextBody` below it.
 * The card owns the open state. Absent when no assistant message came before the question.
 */
export function AttentionContextToggle({
  threadRef,
  requestId,
  open,
  onOpenChange,
}: {
  threadRef: ScopedThreadRef;
  requestId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  if (usePrecedingMessageId(threadRef, requestId) === null) return null;
  return (
    <Button
      type="button"
      size="xs-pill"
      variant="secondary"
      data-slot="attention-context-toggle"
      aria-expanded={open}
      onClick={() => onOpenChange(!open)}
    >
      <T context="noun, the earlier message that led to a question">Context</T>
      {open ? <ChevronUpIcon aria-hidden /> : <ChevronDownIcon aria-hidden />}
    </Button>
  );
}

/**
 * The assistant message that led up to the question. Render it only while the drawer is open:
 * mounting it is what reads the message text.
 */
export function AttentionContextBody({
  threadRef,
  requestId,
  cwd,
}: {
  threadRef: ScopedThreadRef;
  requestId: string;
  cwd: string | undefined;
}) {
  const messageId = usePrecedingMessageId(threadRef, requestId);
  const text = useAssistantMessageText(threadRef, messageId ?? undefined);
  if (messageId === null) return null;
  return (
    <div className="min-w-0 px-3">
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
    </div>
  );
}
