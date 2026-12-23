import { T, useGT } from "gt-react";
import {
  CheckIcon,
  FolderOpenIcon,
  LayersIcon,
  Loader2Icon,
  RefreshCwIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";
import { SettingsSection, useSettingsSearchTarget } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useUiVariations } from "./useUiVariations";

const UI_VARIATIONS_ANCHOR = "ui-variations";

export function UiVariationsSettingsSection() {
  const gt = useGT();
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(UI_VARIATIONS_ANCHOR);
  const {
    loading,
    transport,
    snapshot,
    selectingId,
    removingId,
    canRemove,
    error,
    isUnseenUpdate,
    refresh,
    select,
    remove,
    openFolder,
  } = useUiVariations();
  const desktopBridge = window.desktopBridge;
  const isCustomFallbackActive = desktopBridge?.isCustomFrontend?.() === true;
  const isBusy = selectingId !== null || removingId !== null;

  const isDefaultActive =
    snapshot !== null
      ? snapshot.activeVariationId === null && snapshot.activeCustomFrontend === null
      : !isCustomFallbackActive;

  return (
    <div id={UI_VARIATIONS_ANCHOR} ref={targetRef} tabIndex={-1}>
      <SettingsSection
        title={gt`UI variations`}
        description={gt`Swap between named frontend builds placed in your variations folder without typing paths or URLs.`}
        headerAction={
          <div className="flex flex-wrap items-center gap-1.5">
            {transport !== "unsupported" ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={loading || isBusy}
                onClick={() => void refresh()}
              >
                <RefreshCwIcon className="size-3.5" />
                <T>Refresh</T>
              </Button>
            ) : null}
            {transport === "desktop" ? (
              <Button type="button" size="xs" variant="outline" onClick={() => void openFolder()}>
                <FolderOpenIcon className="size-3.5" />
                <T>Open folder</T>
              </Button>
            ) : null}
            {desktopBridge?.chooseCustomFrontend ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void desktopBridge.chooseCustomFrontend?.()}
              >
                <T>Custom URL / folder…</T>
              </Button>
            ) : null}
          </div>
        }
      >
        <div className="flex min-w-0 flex-col gap-3 wrap-anywhere px-3 py-3 sm:px-4">
          {snapshot ? (
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs leading-relaxed text-muted-foreground">
              <span>
                <T>Folder:</T>{" "}
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-foreground">
                  {snapshot.variationsDir}
                </code>
              </span>
              <span>
                {snapshot.variations.length === 0 ? (
                  <T>No variations yet</T>
                ) : snapshot.variations.length === 1 ? (
                  <T>1 variation</T>
                ) : (
                  gt`${{ count: snapshot.variations.length }} variations`
                )}
              </span>
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}

          {loading ? (
            <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
              <Loader2Icon className="size-3.5 animate-spin" />
              <span>
                <T>Scanning variations folder…</T>
              </span>
            </div>
          ) : transport === "unsupported" ? (
            <div className="flex flex-col gap-2.5 rounded-lg border border-border/70 bg-muted/25 p-3 text-xs text-muted-foreground">
              <p>
                <T>
                  This running Jones Code host does not expose the UI variations folder API yet.
                  Update your installed app build to enable one-click switching from{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-2xs text-foreground">
                    ~/.t3/ui-variations
                  </code>
                  .
                </T>
              </p>
              {desktopBridge?.chooseCustomFrontend || desktopBridge?.restoreBundledFrontend ? (
                <div className="flex flex-wrap items-center gap-2">
                  {desktopBridge.chooseCustomFrontend ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => void desktopBridge.chooseCustomFrontend?.()}
                    >
                      <T>Use custom frontend…</T>
                    </Button>
                  ) : null}
                  {isCustomFallbackActive && desktopBridge.restoreBundledFrontend ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => void desktopBridge.restoreBundledFrontend?.()}
                    >
                      <RotateCcwIcon className="size-3.5" />
                      <T>Restore bundled UI</T>
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : snapshot ? (
            <ul
              className="@container/variations flex flex-col gap-2"
              aria-label={gt`Available UI variations`}
            >
              <li>
                <button
                  type="button"
                  disabled={isBusy || isDefaultActive}
                  onClick={() => void select(null)}
                  className={cn(
                    "flex w-full flex-col items-stretch justify-between gap-2 @sm/variations:flex-row @sm/variations:items-center rounded-lg border px-3 py-2.5 text-start transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                    isDefaultActive
                      ? "border-primary/40 bg-primary/5 text-foreground"
                      : "border-border/70 bg-background hover:bg-accent/50 text-foreground cursor-pointer",
                    isBusy && "opacity-70",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="wrap-anywhere text-sm font-medium">
                        <T>Default (Bundled)</T>
                      </span>
                      {isDefaultActive ? (
                        <Badge size="sm" variant="info">
                          <T>Active</T>
                        </Badge>
                      ) : null}
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      <T>Standard Jones Code interface bundled with this build.</T>
                    </p>
                  </div>
                  <div className="shrink-0">
                    {selectingId === "default" ? (
                      <Loader2Icon className="size-4 animate-spin text-muted-foreground" />
                    ) : isDefaultActive ? (
                      <CheckIcon className="size-4 text-primary" />
                    ) : (
                      <span className="text-xs font-medium text-muted-foreground">
                        <T>Use</T>
                      </span>
                    )}
                  </div>
                </button>
              </li>

              {snapshot.variations.map((variation) => {
                const isActive = snapshot.activeVariationId === variation.id;
                const isSelecting = selectingId === variation.id;
                const isRemoving = removingId === variation.id;
                const unseenUpdate = isUnseenUpdate(variation);
                return (
                  <li key={variation.id} className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isBusy || (isActive && !unseenUpdate)}
                      onClick={() => void select(variation.id)}
                      className={cn(
                        "flex min-w-0 flex-1 flex-col items-stretch justify-between gap-2 @sm/variations:flex-row @sm/variations:items-center rounded-lg border px-3 py-2.5 text-start transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                        isActive
                          ? "border-primary/40 bg-primary/5 text-foreground"
                          : "border-border/70 bg-background hover:bg-accent/50 text-foreground cursor-pointer",
                        isActive && unseenUpdate && "cursor-pointer",
                        isBusy && "opacity-70",
                      )}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="min-w-0 wrap-anywhere text-sm font-medium">
                            {variation.name}
                          </span>
                          {isActive ? (
                            <Badge size="sm" variant="info">
                              <T>Active</T>
                            </Badge>
                          ) : null}
                          {variation.source ? (
                            <span className="min-w-0 rounded-sm bg-secondary px-1.5 py-0.5 text-2xs font-medium text-secondary-foreground">
                              {variation.source}
                            </span>
                          ) : null}
                        </div>
                        {variation.description ? (
                          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                            {variation.description}
                          </p>
                        ) : null}
                        <p className="mt-1.5 wrap-anywhere font-mono text-2xs text-muted-foreground">
                          {variation.id}
                          {variation.branch ? ` · ${variation.branch}` : ""}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {isSelecting ? (
                          <Loader2Icon className="size-4 animate-spin text-muted-foreground" />
                        ) : isActive && unseenUpdate ? (
                          <span className="text-xs font-medium text-foreground">
                            <T>Reload</T>
                          </span>
                        ) : isActive ? (
                          <CheckIcon className="size-4 text-primary" />
                        ) : (
                          <span className="text-xs font-medium text-muted-foreground">
                            <T>Switch</T>
                          </span>
                        )}
                        {unseenUpdate ? (
                          <span
                            role="status"
                            aria-label={gt`Updated since last viewed`}
                            className="size-2 shrink-0 rounded-full bg-success"
                          />
                        ) : null}
                      </div>
                    </button>
                    {canRemove ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost-muted"
                              disabled={isBusy}
                              aria-label={gt`Remove ${{ name: variation.name }}`}
                              onClick={() => void remove(variation.id)}
                            >
                              {isRemoving ? (
                                <Loader2Icon className="size-3.5 animate-spin" />
                              ) : (
                                <Trash2Icon className="size-3.5" />
                              )}
                            </Button>
                          }
                        />
                        <TooltipPopup side="top">
                          <T>Remove variation</T>
                        </TooltipPopup>
                      </Tooltip>
                    ) : null}
                  </li>
                );
              })}

              {snapshot.variations.length === 0 ? (
                <li className="flex items-start gap-2.5 rounded-lg border border-dashed border-border/70 px-3 py-3 text-xs text-muted-foreground">
                  <LayersIcon className="mt-0.5 size-4 shrink-0" />
                  <p>
                    <T>
                      Drop built web frontends (folders with{" "}
                      <code className="font-mono text-2xs text-foreground">index.html</code> and
                      optional{" "}
                      <code className="font-mono text-2xs text-foreground">variation.json</code>)
                      into the folder above and they will appear here as one-click buttons.
                    </T>
                  </p>
                </li>
              ) : null}
            </ul>
          ) : null}
        </div>
      </SettingsSection>
    </div>
  );
}
