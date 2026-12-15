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
import { ITEM_ROW_CLASSNAME } from "../../components/settings/itemRows";
import {
  SettingsRow,
  SettingsSection,
  useSettingsSearchTarget,
} from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useUiVariations } from "./useUiVariations";
import type { ReactNode } from "react";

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
          <div className="flex flex-wrap items-center justify-end gap-1.5">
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
        {error ? (
          <div className={ITEM_ROW_CLASSNAME}>
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          </div>
        ) : null}

        {loading ? (
          <div
            className={cn(
              ITEM_ROW_CLASSNAME,
              "flex items-center gap-2 text-xs text-muted-foreground",
            )}
          >
            <Loader2Icon className="size-3.5 animate-spin" />
            <span>
              <T>Scanning variations folder…</T>
            </span>
          </div>
        ) : transport === "unsupported" ? (
          <SettingsRow
            title={<T>Folder switching unavailable</T>}
            description={
              <T>
                This running Jones Code host does not expose the UI variations folder API yet.
                Update your installed app build to enable one-click switching from{" "}
                <code className="font-mono text-2xs text-foreground">~/.t3/ui-variations</code>.
              </T>
            }
            control={
              desktopBridge?.chooseCustomFrontend || desktopBridge?.restoreBundledFrontend ? (
                <>
                  {isCustomFallbackActive && desktopBridge.restoreBundledFrontend ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => void desktopBridge.restoreBundledFrontend?.()}
                    >
                      <RotateCcwIcon className="size-3.5" />
                      <T>Restore bundled UI</T>
                    </Button>
                  ) : null}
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
                </>
              ) : null
            }
          />
        ) : snapshot ? (
          <>
            <ul
              aria-label={gt`Available UI variations`}
              className="*:not-first:border-t *:not-first:border-border/50"
            >
              <VariationRow
                name={<T>Default (Bundled)</T>}
                description={<T>Standard Jones Code interface bundled with this build.</T>}
                active={isDefaultActive}
                selecting={selectingId === "default"}
                disabled={isBusy || isDefaultActive}
                dimmed={isBusy}
                action={<T>Use</T>}
                onSelect={() => void select(null)}
              />
              {snapshot.variations.map((variation) => {
                const isActive = snapshot.activeVariationId === variation.id;
                const isRemoving = removingId === variation.id;
                const unseenUpdate = isUnseenUpdate(variation);
                return (
                  <VariationRow
                    key={variation.id}
                    name={variation.name}
                    badges={
                      <>
                        {variation.source ? (
                          <Badge size="sm" variant="outline">
                            {variation.source}
                          </Badge>
                        ) : null}
                        {unseenUpdate ? (
                          <span
                            role="status"
                            aria-label={gt`Updated since last viewed`}
                            className="size-1.5 shrink-0 rounded-full bg-success"
                          />
                        ) : null}
                      </>
                    }
                    description={variation.description}
                    meta={
                      <>
                        {variation.id}
                        {variation.branch ? ` · ${variation.branch}` : ""}
                      </>
                    }
                    active={isActive}
                    selecting={selectingId === variation.id}
                    disabled={isBusy || (isActive && !unseenUpdate)}
                    dimmed={isBusy}
                    action={isActive && unseenUpdate ? <T>Reload</T> : <T>Switch</T>}
                    emphasizeAction={isActive && unseenUpdate}
                    onSelect={() => void select(variation.id)}
                    remove={
                      canRemove ? (
                        // Revealed on hover or focus so resting rows stay calm; always shown on touch.
                        <span className="opacity-0 transition-opacity group-hover/variation:opacity-100 group-focus-within/variation:opacity-100 pointer-coarse:opacity-100 motion-reduce:transition-none">
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost-destructive"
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
                        </span>
                      ) : null
                    }
                  />
                );
              })}
              {snapshot.variations.length === 0 ? (
                <li className="flex items-start gap-3 px-3 py-3 text-xs text-muted-foreground sm:px-4">
                  <LayersIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                  <p className="max-w-2xl text-pretty">
                    <T>
                      Drop built web frontends (folders with{" "}
                      <code className="font-mono text-2xs text-foreground">index.html</code> and
                      optional{" "}
                      <code className="font-mono text-2xs text-foreground">variation.json</code>)
                      into the folder below and they will appear here as one-click choices.
                    </T>
                  </p>
                </li>
              ) : null}
            </ul>
            <SettingsRow
              title={<T>Variations folder</T>}
              description={
                <code className="font-mono text-2xs break-all text-foreground/80">
                  {snapshot.variationsDir}
                </code>
              }
              control={
                <span className="text-xs text-muted-foreground tabular-nums">
                  {snapshot.variations.length === 0 ? (
                    <T>No variations yet</T>
                  ) : snapshot.variations.length === 1 ? (
                    <T>1 variation</T>
                  ) : (
                    gt`${{ count: snapshot.variations.length }} variations`
                  )}
                </span>
              }
            />
          </>
        ) : null}
      </SettingsSection>
    </div>
  );
}

function VariationRow({
  name,
  badges,
  description,
  meta,
  active,
  selecting,
  disabled,
  dimmed,
  action,
  emphasizeAction = false,
  remove,
  onSelect,
}: {
  readonly name: ReactNode;
  readonly badges?: ReactNode;
  readonly description?: ReactNode;
  readonly meta?: ReactNode;
  readonly active: boolean;
  readonly selecting: boolean;
  readonly disabled: boolean;
  readonly dimmed: boolean;
  /** What choosing the row does, shown at its end on hover or focus. */
  readonly action: ReactNode;
  readonly emphasizeAction?: boolean;
  readonly remove?: ReactNode;
  readonly onSelect: () => void;
}) {
  return (
    <li className="group/variation flex items-center gap-1 first:rounded-t-xl last:rounded-b-xl pe-2 sm:pe-3">
      <button
        type="button"
        aria-current={active ? "true" : undefined}
        disabled={disabled}
        onClick={onSelect}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-3 py-3 ps-3 pe-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:ps-4",
          "rounded-md enabled:cursor-pointer disabled:cursor-default",
          dimmed && "opacity-70",
        )}
      >
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 truncate text-sm font-medium text-foreground">{name}</span>
            {badges}
          </span>
          {description ? (
            <span className="block text-pretty text-xs leading-normal text-muted-foreground">
              {description}
            </span>
          ) : null}
          {meta ? (
            <span className="block truncate font-mono text-2xs text-muted-foreground/80">
              {meta}
            </span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center justify-end text-xs">
          {selecting ? (
            <Loader2Icon aria-hidden className="size-4 animate-spin text-muted-foreground" />
          ) : active && !emphasizeAction ? (
            <span className="inline-flex items-center gap-1 font-medium text-foreground">
              <CheckIcon aria-hidden className="size-3.5 text-primary" />
              <T>Active</T>
            </span>
          ) : (
            <span
              className={cn(
                "rounded-md px-2 py-1 font-medium transition-opacity motion-reduce:transition-none",
                emphasizeAction
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground opacity-0 group-hover/variation:bg-accent group-hover/variation:text-foreground group-hover/variation:opacity-100 group-focus-within/variation:opacity-100 pointer-coarse:opacity-100",
              )}
            >
              {action}
            </span>
          )}
        </span>
      </button>
      {remove}
    </li>
  );
}
