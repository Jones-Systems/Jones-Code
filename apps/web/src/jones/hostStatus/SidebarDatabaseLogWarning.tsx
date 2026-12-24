import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { DatabaseZapIcon } from "lucide-react";
import { memo } from "react";

import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../../components/ui/popover";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../../components/ui/sidebar";
import { formatBytes } from "../../lib/formatBytes";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";

/**
 * One footer icon while a computer's database log threatens to fill its disk. Unlike the general
 * host-pressure notices Jones leaves out, this needs a person: nothing in the app can end it.
 */
export const SidebarDatabaseLogWarning = memo(function SidebarDatabaseLogWarning() {
  const gt = useGT();
  const pressures = useAtomValue(environmentHostPressureAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const affected = [...pressures].flatMap(([environmentId, pressure]) => {
    const presentation = presentations.get(environmentId);
    // A disconnected computer's last sample is stale, not a current warning.
    if (presentation?.connection.phase !== "connected") return [];
    if (pressure.databaseLogBytes === undefined) return [];
    return [
      {
        environmentId,
        label: presentation.serverConfig?.environment.label ?? presentation.entry.target.label,
        log: formatBytes(pressure.databaseLogBytes),
        free: pressure.diskFreeBytes === null ? null : formatBytes(pressure.diskFreeBytes),
      },
    ];
  });
  if (affected.length === 0) return null;
  const hosts = affected.map(({ label }) => label).join(", ");
  const title = gt`Database log is filling the disk on ${{ hosts }}`;
  return (
    <SidebarMenuItem className="shrink-0">
      <Popover>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={<SidebarMenuButton size="icon" type="button" aria-label={title} />}
            />
          }
          label={title}
        >
          <span className="inline-flex text-warning-foreground">
            <DatabaseZapIcon className="size-4" />
          </span>
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="end" padding="compact" width="md">
          <PopoverTitle>
            <span className="wrap-anywhere">{title}</span>
          </PopoverTitle>
          <ul className="mt-1 text-xs">
            {affected.map(({ environmentId, label, log, free }) => (
              <li key={environmentId} className="wrap-anywhere">
                {free === null
                  ? gt`${{ label }}: log ${{ log }}`
                  : gt`${{ label }}: log ${{ log }}, ${{ free }} free`}
              </li>
            ))}
          </ul>
          <p className="mt-2 max-w-64 text-2xs text-muted-foreground">
            {gt`Another program reading the app’s database, such as a script or database viewer, can keep the log from shrinking. Close that program on the computer named above, or free up disk space there. Work can fail once the disk is full.`}
          </p>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});
