import { CheckIcon } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";

export function WorkstreamPickerTooltip({
  render,
  label,
  detail,
  always = false,
  children,
}: {
  render: ReactElement;
  label: string;
  detail?: string | undefined;
  always?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip
      onOpenChange={(open, details) => {
        if (!open || always) return;
        const labels = details.trigger?.querySelectorAll("[data-workstream-picker-label]") ?? [];
        if (!Array.from(labels).some((element) => element.scrollWidth > element.clientWidth)) {
          details.cancel();
        }
      }}
    >
      <TooltipTrigger render={render}>{children}</TooltipTrigger>
      <TooltipPopup describesTrigger={false}>
        <span className="max-w-72 break-words">
          {label}
          {detail === undefined ? null : (
            <span className="block text-muted-foreground">{detail}</span>
          )}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

export function WorkstreamPickerOption({
  label,
  selected,
  icon,
  profileName,
  disabled,
  onSelect,
}: {
  label: string;
  selected: boolean;
  icon?: ReactNode;
  profileName?: string | undefined;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <WorkstreamPickerTooltip
      label={label}
      detail={profileName}
      render={
        <button
          type="button"
          role="option"
          aria-label={label}
          aria-description={profileName}
          aria-selected={selected}
          disabled={disabled}
          className={cn(
            "flex w-full min-w-0 items-center gap-2 px-2 py-1 aria-selected:bg-foreground/[0.08]",
            workstreamPickerRowClass,
          )}
          onClick={onSelect}
        />
      }
    >
      <span aria-hidden className="flex w-3.5 shrink-0 items-center justify-center">
        {selected ? <CheckIcon data-workstream-picker-check className="size-3.5" /> : null}
      </span>
      {icon}
      <span className="min-w-0 truncate" data-workstream-picker-label>
        {label}
      </span>
      {profileName === undefined ? null : (
        <span
          className="ml-auto max-w-2/5 shrink-0 truncate pl-2 text-xs text-muted-foreground"
          data-workstream-picker-label
        >
          {profileName}
        </span>
      )}
    </WorkstreamPickerTooltip>
  );
}

export const workstreamPickerRowClass = cn(
  "min-h-(--workstream-picker-row-height) cursor-pointer rounded-sm text-left text-base text-foreground outline-none sm:text-sm",
  "enabled:hover:bg-accent enabled:hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-64",
  "forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid forced-colors:focus-visible:-outline-offset-2 forced-colors:focus-visible:outline-current",
);
