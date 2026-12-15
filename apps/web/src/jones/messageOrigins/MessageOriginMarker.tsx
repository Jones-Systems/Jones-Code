import type { MessageOriginBadge } from "@t3tools/client-runtime/jones/message-origins";
import { MicIcon, SmartphoneIcon, TerminalIcon } from "lucide-react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";

function OriginIcon({ kind }: { readonly kind: MessageOriginBadge["kind"] }) {
  switch (kind) {
    case "mobile":
      return <SmartphoneIcon aria-hidden="true" className="size-3 shrink-0" />;
    case "jarvis":
    case "voice":
      return <MicIcon aria-hidden="true" className="size-3 shrink-0" />;
    case "queue":
      return <TerminalIcon aria-hidden="true" className="size-3 shrink-0" />;
  }
}

/**
 * Always-visible subtle origin marker under user messages sent from Mobile, Jarvis/voice, or queue
 * ingress. Shares the same `text-xs text-muted-foreground` treatment as the message timestamp and
 * model-switch note so hover actions can reveal cleanly beside it.
 */
export function MessageOriginMarker({ badge }: { readonly badge: MessageOriginBadge }) {
  return (
    <SharedTooltipTrigger
      render={
        <span
          className="inline-flex shrink-0 items-center gap-1 text-xs leading-none text-muted-foreground"
          data-message-origin-kind={badge.kind}
          data-thread-find-ignore
        />
      }
      label={badge.tooltip}
    >
      <OriginIcon kind={badge.kind} />
      <span>{badge.label}</span>
    </SharedTooltipTrigger>
  );
}
