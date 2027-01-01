import { plural, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useId, type ReactNode } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { personalStatusFilterColors } from "../workstreams/PersonalSidebarGroupHeader";
import { ProfileSwatch } from "./ProfileSwatch";
import type { WorkstreamProfileGroup } from "./useAllWorkstreamProfiles";

export function WorkstreamProfileDisclosure({
  group: { profile, color, mark, workstreamIds, expanded },
  onToggle,
  children,
}: {
  readonly group: WorkstreamProfileGroup;
  readonly onToggle: (profileId: string) => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const contentId = useId();
  const count = workstreamIds.length;
  const input = expanded ? 0 : (mark?.input ?? 0);
  const done = expanded ? 0 : (mark?.done ?? 0);
  const description = [
    gt`${plural({ count }, { one: "1 Workstream", other: "{count} Workstreams" })}`,
    input > 0
      ? gt`${plural({ count: input }, { one: "1 needs you", other: "{count} need you" })}`
      : null,
    done > 0 ? gt`${{ count: done }} finished` : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={<button type="button" />}
          data-workstream-profile={profile.id}
          aria-label={profile.name}
          aria-description={description}
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => onToggle(profile.id)}
          className="flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm font-semibold text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronDownIcon
            aria-hidden
            className={cn("size-4 shrink-0", !expanded && "-rotate-90")}
          />
          <ProfileSwatch color={color} icon={profile.icon} />
          <span className="min-w-0 flex-1 truncate text-left">{profile.name}</span>
          {(["input", "done"] as const).map((kind) =>
            (kind === "input" ? input : done) > 0 ? (
              <span
                key={kind}
                aria-hidden
                data-profile-mark={kind}
                className={cn(
                  "size-2 shrink-0 rounded-full bg-current",
                  personalStatusFilterColors[kind],
                )}
              />
            ) : null,
          )}
          <span
            aria-hidden
            className="shrink-0 text-xs font-normal text-sidebar-muted-foreground tabular-nums"
          >
            {count}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="right">
          {profile.name} · {description}
        </TooltipPopup>
      </Tooltip>
      <div id={contentId} hidden={!expanded} className="relative">
        {expanded ? children : null}
      </div>
    </>
  );
}
