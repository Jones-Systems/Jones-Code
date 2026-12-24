import { LayersIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

/**
 * A Recent row's Workstream, after its device. The grid shares a crowded line evenly and gives back
 * what a side doesn't need, so a short name keeps its full width beside a long one.
 */
export function RecentWorkstreamLabel(props: {
  name: string;
  /** What precedes the name. Without it there is nothing to separate, so no bar is drawn. */
  deviceIcon?: ReactNode;
  deviceName?: string | null;
  className?: string;
}) {
  const { deviceIcon = null, deviceName = null } = props;
  const name = (
    <span data-jones-recent-workstream className="min-w-0 truncate" dir={textDirection(props.name)}>
      {props.name}
    </span>
  );
  if (deviceIcon === null && deviceName === null) {
    return <span className={cn("flex min-w-0 items-center", props.className)}>{name}</span>;
  }
  return (
    <span
      className={cn(
        "grid min-w-0 grid-flow-col items-center gap-1.5",
        deviceIcon !== null && deviceName !== null
          ? "grid-cols-[max-content_minmax(0,max-content)_max-content_minmax(0,max-content)]"
          : deviceName !== null
            ? "grid-cols-[minmax(0,max-content)_max-content_minmax(0,max-content)]"
            : "grid-cols-[max-content_max-content_minmax(0,max-content)]",
        props.className,
      )}
    >
      {deviceIcon}
      {deviceName === null ? null : (
        <span data-jones-device-label className="min-w-0 truncate" dir={textDirection(deviceName)}>
          {deviceName}
        </span>
      )}
      <span
        aria-hidden
        data-jones-recent-workstream-bar
        className="h-[11px] w-px bg-current opacity-35"
      />
      {name}
    </span>
  );
}

/** The full name in the row's hover card, where a truncated label can be read. */
export function RecentWorkstreamHoverLine(props: { name: string }) {
  return (
    <div className="flex min-w-0 items-start gap-2">
      <LayersIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-muted-foreground" />
      <div
        className="min-w-0 flex-1 wrap-break-word text-foreground/75"
        dir={textDirection(props.name)}
      >
        {props.name}
      </div>
    </div>
  );
}
