import { useAtomValue } from "@effect/atom-react";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, Var, useGT, plural, part } from "gt-react";
import { ClockAlertIcon } from "lucide-react";
import { memo } from "react";

import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../../components/ui/popover";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../../components/ui/sidebar";
import { useClientSettings } from "../../hooks/useSettings";
import { type SlowRpcAckRequest, slowRpcAckRequestsAtom } from "./requestLatencyState";
import { slowRequestHosts } from "./slowRequestHosts";

function formatStartedAt(startedAt: string, timestampFormat: TimestampFormat): string {
  return new Date(startedAt).toLocaleTimeString(
    undefined,
    timestampFormat === "locale" ? undefined : { hour12: timestampFormat === "12-hour" },
  );
}

/**
 * One footer icon while any request waits on its machine, beside the host pressure warning,
 * so it never shifts the thread list above. It goes away once every slow request answers.
 */
export const SidebarSlowRequestWarning = memo(function SidebarSlowRequestWarning() {
  const gt = useGT();
  const slowRequests = useAtomValue(slowRpcAckRequestsAtom);
  if (slowRequests.length === 0) return null;
  const title = `${slowRequestHosts(slowRequests)} · ${gt`Some requests are slow`}`;
  const count = slowRequests.length;
  const thresholdSeconds = Math.round(
    Math.min(...slowRequests.map((request) => request.thresholdMs)) / 1000,
  );
  return (
    // Sits right after the update pill or the host pressure icon; otherwise it starts the group.
    <SidebarMenuItem className="ms-auto shrink-0 [[data-slot=sidebar-menu-item]:has(>[data-host-pressure])+&]:ms-0 [[data-sidebar-update]+&]:ms-0 @max-[14.5rem]:[[data-sidebar-update]+&]:-ms-0.5">
      <Popover>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  type="button"
                  aria-label={title}
                  data-slow-requests={count}
                />
              }
            />
          }
          label={title}
        >
          <span className="inline-flex text-warning-foreground">
            <ClockAlertIcon className="size-4" />
          </span>
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="end" padding="compact" width="md">
          <PopoverTitle>
            <span className="wrap-anywhere">{title}</span>
          </PopoverTitle>
          <p className="mt-1 text-2xs text-muted-foreground">
            {gt`${plural(
              { count },
              {
                one: part`${{ count }} request`,
                other: part`${{ count }} requests`,
              },
            )} waiting longer than ${{ thresholdSeconds }}s.`}
          </p>
          <SlowRequestList requests={slowRequests} />
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});

function SlowRequestList({ requests }: { requests: ReadonlyArray<SlowRpcAckRequest> }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <ul className="mt-3 max-h-64 space-y-2.5 overflow-y-auto border-t border-border/60 pt-2 text-xs text-muted-foreground">
      {requests.map((request) => (
        <li
          className="min-w-0 border-border/50 border-b pb-2 last:border-b-0 last:pb-0"
          key={request.requestId}
        >
          <div className="wrap-break-word font-medium text-foreground">
            {request.method} · {request.environmentLabel}
          </div>
          <div className="mt-0.5 text-3xs opacity-75">
            <T>
              Started <Var>{formatStartedAt(request.startedAt, timestampFormat)}</Var>
            </T>
          </div>
        </li>
      ))}
    </ul>
  );
}
