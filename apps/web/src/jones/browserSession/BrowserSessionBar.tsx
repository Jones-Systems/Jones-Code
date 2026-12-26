import { useMessages } from "gt-react";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { BrowserIdentityMenu, type BrowserIdentityProps } from "./BrowserIdentityMenu";
import { resolveSessionState, type SessionAction, type SessionInput } from "./sessionState";

export function BrowserSessionBar(
  props: BrowserIdentityProps &
    SessionInput & {
      readonly busy?: boolean | undefined;
      readonly onAction: (action: SessionAction) => void;
    },
) {
  const state = resolveSessionState(props, useMessages());
  const { action, reason } = state;
  const button = action ? (
    <Button
      type="button"
      variant="outline"
      size="xs"
      disabled={props.busy}
      aria-disabled={reason ? true : undefined}
      aria-description={reason}
      onClick={() => {
        if (!reason) props.onAction(action);
      }}
    >
      <span className="min-w-0 truncate">{state.label}</span>
    </Button>
  ) : null;
  return (
    <div
      data-browser-session
      data-private-sign-in={props.privateSignIn ? "" : undefined}
      className={cn(
        "@container shrink-0 border-b border-border bg-background text-xs",
        props.privateSignIn && "bg-info/10",
        props.tunnelHost && "bg-warning/10",
      )}
    >
      <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-2 px-2 @sm:flex-nowrap">
        <div className="min-w-0 flex-1 @sm:max-w-2/5 @sm:flex-initial">
          <BrowserIdentityMenu {...props} />
        </div>
        <span
          role="status"
          className="order-last min-w-0 basis-full wrap-anywhere text-muted-foreground @sm:order-none @sm:flex-1"
        >
          {state.status}
        </span>
        {button ? (
          <div className="max-w-1/2 shrink-0 [&>button]:max-w-full">
            {reason ? (
              <SharedTooltipTrigger disabled={false} render={button} label={reason} />
            ) : (
              button
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
