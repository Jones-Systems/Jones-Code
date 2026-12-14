import { CircleCheckIcon, DownloadIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useEffect, useState, type CSSProperties } from "react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import {
  providerUpdateNoticeUi,
  useProviderUpdateNoticeUi,
  type ProviderUpdatePillTone,
  type ProviderUpdateSidebarPillSnapshot,
} from "./providerUpdateNoticeStore";

// Matches the pill's `duration-180` class.
const PROVIDER_UPDATE_PILL_EXIT_MS = 180;

const PILL_STYLES: Record<ProviderUpdatePillTone, string> = {
  available:
    "bg-sidebar-control-surface text-sidebar-foreground group-has-[button[data-provider-update-main]:hover]/provider-update:bg-sidebar-row-hover",
  loading:
    "bg-sidebar-control-surface text-sidebar-foreground group-has-[button[data-provider-update-main]:hover]/provider-update:bg-sidebar-row-hover",
  success:
    "bg-success/12 text-success-foreground group-has-[button[data-provider-update-main]:hover]/provider-update:bg-success/18",
  warning:
    "bg-warning/12 text-warning group-has-[button[data-provider-update-main]:hover]/provider-update:bg-warning/18",
  error:
    "bg-destructive/12 text-destructive group-has-[button[data-provider-update-main]:hover]/provider-update:bg-destructive/18",
};

const PILL_PROGRESS_STYLES = {
  success: "bg-success/20",
  warning: "bg-warning/14",
  error: "bg-destructive/14",
} as const;

export function JonesSidebarProviderUpdatePill() {
  const gt = useGT();
  const { pill, detailsOpen } = useProviderUpdateNoticeUi();
  const [exitingPill, setExitingPill] = useState<ProviderUpdateSidebarPillSnapshot | null>(null);
  const [lastPill, setLastPill] = useState<ProviderUpdateSidebarPillSnapshot | null>(pill);

  if (pill !== lastPill) {
    setLastPill(pill);
    if (pill === null && lastPill !== null) {
      setExitingPill(lastPill);
    } else if (pill !== null && exitingPill !== null) {
      setExitingPill(null);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear the exiting pill snapshot after the CSS exit transition finishes.
  useEffect(() => {
    if (exitingPill === null) return;
    const timeoutId = window.setTimeout(() => {
      setExitingPill(null);
    }, PROVIDER_UPDATE_PILL_EXIT_MS);
    return () => window.clearTimeout(timeoutId);
  }, [exitingPill]);

  const displayedView = pill ?? exitingPill;
  if (!displayedView) {
    return null;
  }

  const isExiting = pill === null;
  const dismissAfterVisibleMs = displayedView.dismissAfterVisibleMs;
  const progressTone =
    displayedView.tone === "success" ||
    displayedView.tone === "warning" ||
    displayedView.tone === "error"
      ? displayedView.tone
      : null;
  const showDismissProgress =
    !isExiting && dismissAfterVisibleMs !== undefined && progressTone !== null;

  return (
    <div
      data-slot="provider-update-sidebar-pill"
      data-tone={displayedView.tone}
      className={`group/provider-update relative mx-(--sidebar-row-content-inset) flex min-h-7 shrink-0 items-center overflow-hidden rounded-lg text-2xs leading-4 font-medium transform-gpu transition-all duration-180 ease-drawer will-change-transform ${
        PILL_STYLES[displayedView.tone]
      } ${
        isExiting
          ? "pointer-events-none translate-y-1.5 opacity-0"
          : "translate-y-0 opacity-100"
      }`}
    >
      {showDismissProgress ? (
        <div
          key={displayedView.key}
          aria-hidden="true"
          data-slot="provider-update-sidebar-pill-progress"
          className={`pointer-events-none absolute inset-y-0 left-0 w-full origin-left scale-x-0 transition-transform duration-(--provider-update-pill-dismiss-ms) ease-linear starting:scale-x-100 border-r border-current/15 inset-shadow-2xs inset-shadow-white/8 ${
            PILL_PROGRESS_STYLES[progressTone]
          }`}
          style={
            {
              "--provider-update-pill-dismiss-ms": `${dismissAfterVisibleMs}ms`,
            } as CSSProperties
          }
        />
      ) : null}
      <div className="pointer-events-none absolute inset-0 rounded-lg transition-colors" />
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-expanded={detailsOpen}
            data-provider-update-main
            className="relative z-[1] flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => providerUpdateNoticeUi.toggleDetails()}
          >
            {displayedView.tone === "loading" ? (
              <Spinner size="sm" className="shrink-0" />
            ) : displayedView.tone === "success" ? (
              <CircleCheckIcon className="size-3.5 shrink-0 text-success" aria-hidden />
            ) : displayedView.tone === "error" || displayedView.tone === "warning" ? (
              <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden />
            ) : (
              <DownloadIcon className="size-3.5 shrink-0" aria-hidden />
            )}
            <span className="min-w-0 wrap-break-word">{displayedView.title}</span>
          </button>
        }
        label={displayedView.description}
      />
      {displayedView.dismissible && (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={gt`Dismiss provider update notice`}
              className="relative z-[1] mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-70 outline-none hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => providerUpdateNoticeUi.dismissNotice()}
            >
              <XIcon className="size-3.5 shrink-0" />
            </button>
          }
          label={
            <>
              <T>Dismiss until provider status changes</T>
            </>
          }
        />
      )}
    </div>
  );
}
