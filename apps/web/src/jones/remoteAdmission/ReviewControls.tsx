import { useState, type ReactNode } from "react";
import type {
  Duration,
  Item,
  Mutation,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../../components/ui/tooltip";
import { Button } from "../../components/ui/button";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "../../components/ui/select";

export const REVIEW_DURATIONS = [
  { value: "3600", label: "1 hour", durationSeconds: 3600 as Duration },
  { value: "86400", label: "1 day", durationSeconds: 86400 as Duration },
  { value: "172800", label: "2 days", durationSeconds: 172800 as Duration },
  { value: "259200", label: "3 days", durationSeconds: 259200 as Duration },
  { value: "604800", label: "1 week", durationSeconds: 604800 as Duration },
] as const;

export function DurationSelect({
  value,
  onChange,
  once = false,
  disabled = false,
}: {
  value: string;
  onChange: (value: string) => void;
  once?: boolean;
  disabled?: boolean;
}) {
  const items = [
    ...REVIEW_DURATIONS,
    ...(once ? [{ value: "once", label: "This request only" }] : []),
  ];
  return (
    <Select
      value={value || null}
      onValueChange={(next) => onChange(next ?? "")}
      items={items}
      disabled={disabled}
    >
      <SelectTrigger size="compact" valueSizing aria-label="Duration">
        <SelectValue placeholder="Choose Duration" />
      </SelectTrigger>
      <SelectPopup matchTriggerWidth={false} alignItemWithTrigger={false}>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
export function ReviewControls({
  item,
  disabled,
  approveDisabled,
  grantSupported,
  reserveStatusSpace = true,
  statusContent,
  mutate,
}: {
  item: Item;
  disabled: string | null;
  approveDisabled?: string | null | undefined;
  grantSupported: boolean;
  reserveStatusSpace?: boolean;
  statusContent?: ReactNode;
  mutate: (input: Mutation) => void;
}) {
  const [duration, setDuration] = useState("86400");
  const eligible = grantSupported && item.grantEligible;
  const effectiveApproveDisabled = disabled ?? approveDisabled ?? null;
  const statusMessage = disabled ?? approveDisabled ?? null;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {eligible ? (
          <DurationSelect
            value={duration}
            onChange={setDuration}
            once
            disabled={Boolean(effectiveApproveDisabled)}
          />
        ) : (
          <span className="text-xs text-muted-foreground">This request only</span>
        )}
        <div className="ml-auto flex max-w-full flex-wrap justify-end gap-2">
          <Button
            size="compact"
            variant="outline"
            aria-disabled={Boolean(disabled)}
            onClick={() => {
              if (!disabled)
                mutate({
                  action: "decide",
                  input: {
                    id: item.record.id,
                    bindingDigest: item.record.bindingDigest,
                    decision: "deny",
                  },
                });
            }}
          >
            Deny
          </Button>
          <Button
            size="compact"
            aria-disabled={Boolean(effectiveApproveDisabled)}
            onClick={() => {
              if (!effectiveApproveDisabled)
                mutate({
                  action: "decide",
                  input: {
                    id: item.record.id,
                    bindingDigest: item.record.bindingDigest,
                    decision: "approve",
                    ...(eligible && duration !== "once"
                      ? { grant: { durationSeconds: Number(duration) as Duration } }
                      : {}),
                  },
                });
            }}
          >
            Approve
          </Button>
        </div>
      </div>
      {statusContent ? (
        <div role="status" className={reserveStatusSpace ? "min-h-8" : undefined}>
          {statusContent}
        </div>
      ) : statusMessage || reserveStatusSpace ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <p
                role="status"
                tabIndex={statusMessage ? 0 : -1}
                className={
                  reserveStatusSpace
                    ? "h-8 line-clamp-2 text-xs text-muted-foreground"
                    : "line-clamp-2 text-xs text-muted-foreground"
                }
              />
            }
          >
            {statusMessage}
          </TooltipTrigger>
          {statusMessage ? <TooltipPopup>{statusMessage}</TooltipPopup> : null}
        </Tooltip>
      ) : null}
    </div>
  );
}
