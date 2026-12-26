import { T, useGT } from "gt-react";
import {
  resolveThreadStatusPresentation,
  TOP_STATUS_ICONS,
} from "../../components/sidebar/SidebarThreadRow";
import { Button } from "../../components/ui/button";
import { cn } from "~/lib/utils";
import {
  DEFAULT_THREAD_STATUS_ICON_STYLE,
  resolveThreadStatusIconStyle,
  type ThreadBoardAppearance,
  type ThreadStatusIconStyle,
} from "./threadBoardAppearance";
import { OutlinedStatusIcon } from "./ThreadStatusIcon";

const PREVIEW_STATUSES = [
  { status: "approval", woke: false },
  { status: "input", woke: false },
  { status: "action", woke: false },
  { status: "request", woke: false },
  { status: "failed", woke: false },
  { status: "ready", woke: true },
  { status: "ready", woke: false },
] as const;

function StatusIconsPreview({ style }: { style: ThreadStatusIconStyle }) {
  const gt = useGT();
  return (
    <span aria-hidden data-status-icons-preview={style} className="flex items-center gap-1.5">
      {PREVIEW_STATUSES.map(({ status, woke }) => {
        const presentation = resolveThreadStatusPresentation(gt, {
          status,
          woke,
          goal: false,
          unread: true,
        });
        if (presentation === null) return null;
        const { icon, className } = presentation;
        if (style === "outlined") {
          return (
            <OutlinedStatusIcon
              key={icon}
              icon={icon}
              statusLine
              className={icon === "woke" ? "text-warning-foreground" : className}
            />
          );
        }
        const FilledIcon = TOP_STATUS_ICONS[icon];
        return <FilledIcon key={icon} className={cn("size-3.5 shrink-0", className)} />;
      })}
    </span>
  );
}

export function ThreadStatusIconControls({
  appearance,
  onSet,
  variant = "settings",
}: {
  appearance: ThreadBoardAppearance;
  onSet: (key: "statusIconStyle", value: ThreadStatusIconStyle | undefined) => void;
  variant?: "settings" | "compact";
}) {
  const gt = useGT();
  const active = resolveThreadStatusIconStyle(appearance);
  const options: ReadonlyArray<readonly [ThreadStatusIconStyle, string]> = [
    ["outlined", gt({ context: "thread status icon style" })`Outlined`],
    ["filled", gt({ context: "thread status icon style" })`Filled`],
  ];
  return (
    <div className="space-y-1.5">
      <div role="group" aria-label={gt`Status icons`} className="flex flex-col gap-1.5">
        {options.map(([style, label]) => (
          <div key={style} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <div className="w-18 shrink-0">
              <Button
                size="xs"
                variant={active === style ? "secondary" : "outline"}
                aria-pressed={active === style}
                onClick={() =>
                  onSet(
                    "statusIconStyle",
                    style === DEFAULT_THREAD_STATUS_ICON_STYLE ? undefined : style,
                  )
                }
              >
                {label}
              </Button>
            </div>
            <StatusIconsPreview style={style} />
          </div>
        ))}
      </div>
      {variant === "settings" ? (
        <p className="text-xs text-muted-foreground">
          <T>Changes the status icons on sidebar threads. Filled also shows Woke in blue.</T>
        </p>
      ) : null}
    </div>
  );
}
