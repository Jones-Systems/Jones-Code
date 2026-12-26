import { useMessages } from "gt-react";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { BrowserIdentityMenu, type BrowserIdentityProps } from "./BrowserIdentityMenu";
import {
  resolveSessionState,
  type SessionAction,
  type SessionButton,
  type SessionInput,
} from "./sessionState";

export function BrowserSessionBar(
  props: BrowserIdentityProps &
    SessionInput & {
      readonly busy?: boolean | undefined;
      readonly onAction: (action: SessionAction) => void;
    },
) {
  const state = resolveSessionState(props, useMessages());
  const renderButton = ({ action, label, reason }: SessionButton) => {
    if (!action) return null;
    const button = (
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
        <span className="min-w-0 truncate">{label}</span>
      </Button>
    );
    return reason ? (
      <SharedTooltipTrigger disabled={false} render={button} label={reason} />
    ) : (
      button
    );
  };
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
        {state.action ? (
          <div
            className={cn(
              "flex shrink-0 justify-end gap-1 [&>button]:max-w-full",
              state.secondary
                ? "max-w-full basis-full flex-wrap @sm:max-w-1/2 @sm:basis-auto"
                : "max-w-2/3 @sm:max-w-1/2",
            )}
          >
            {state.secondary ? renderButton(state.secondary) : null}
            {renderButton(state)}
          </div>
        ) : null}
      </div>
    </div>
  );
}
