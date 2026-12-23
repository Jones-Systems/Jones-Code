import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  LayersIcon,
  Loader2Icon,
  RefreshCwIcon,
  Settings2Icon,
  Trash2Icon,
} from "lucide-react";
import { memo, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "../../components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useUiVariations } from "./useUiVariations";

const POPOVER_CHROME_HORIZONTAL_PX = 26;
const DEFAULT_POPOVER_WIDTH_PX = 384;
const MIN_POPOVER_WIDTH_PX = 256;
const MAX_POPOVER_WIDTH_PX = 440;
const LEFT_EDGE_MARGIN_PX = 16;
const COMPOSER_GAP_PX = 4;

export function computeUiVariationsPopoverContentWidth(input: {
  readonly triggerLeft: number;
  readonly triggerWidth: number;
  readonly composerLeft: number | null;
}): number {
  const iconCenter = input.triggerLeft + input.triggerWidth / 2;
  const maxHalfLeft = Math.max(0, iconCenter - LEFT_EDGE_MARGIN_PX);
  const halfToComposer =
    input.composerLeft !== null && input.composerLeft > iconCenter + COMPOSER_GAP_PX
      ? input.composerLeft - COMPOSER_GAP_PX - iconCenter
      : null;
  const targetHalfWidth =
    halfToComposer !== null
      ? Math.min(halfToComposer, maxHalfLeft)
      : Math.min(DEFAULT_POPOVER_WIDTH_PX / 2, maxHalfLeft);
  const clampedTotalWidth = Math.max(
    MIN_POPOVER_WIDTH_PX,
    Math.min(MAX_POPOVER_WIDTH_PX, Math.floor(targetHalfWidth * 2)),
  );
  return clampedTotalWidth - POPOVER_CHROME_HORIZONTAL_PX;
}

function measurePopoverContentWidth(menuItemEl: HTMLElement | null): number {
  const triggerRect = menuItemEl?.getBoundingClientRect();
  if (!triggerRect || triggerRect.width === 0) {
    return DEFAULT_POPOVER_WIDTH_PX - POPOVER_CHROME_HORIZONTAL_PX;
  }
  const composerSurface = document.querySelector<HTMLElement>(
    '[data-chat-composer-main-surface="true"], [data-chat-composer-surface="true"]',
  );
  const composerRect = composerSurface?.getBoundingClientRect();
  return computeUiVariationsPopoverContentWidth({
    triggerLeft: triggerRect.left,
    triggerWidth: triggerRect.width,
    composerLeft: composerRect && composerRect.width > 0 ? composerRect.left : null,
  });
}

export const SidebarUiVariationsButton = memo(function SidebarUiVariationsButton() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const [open, setOpen] = useState(false);
  const [contentWidthPx, setContentWidthPx] = useState(
    DEFAULT_POPOVER_WIDTH_PX - POPOVER_CHROME_HORIZONTAL_PX,
  );
  const menuItemRef = useRef<HTMLLIElement | null>(null);
  const {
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
  } = useUiVariations();

  if (
    transport === "unsupported" ||
    snapshot === null ||
    (snapshot.variations.length === 0 &&
      snapshot.activeVariationId === null &&
      snapshot.activeCustomFrontend === null)
  ) {
    return null;
  }

  const isBusy = selectingId !== null || removingId !== null;
  const isDefaultActive =
    snapshot.activeVariationId === null && snapshot.activeCustomFrontend === null;
  const activeVariation = snapshot.variations.find(
    (entry) => entry.id === snapshot.activeVariationId,
  );
  const tooltipText = activeVariation
    ? gt`UI Variation: ${{ name: activeVariation.name }}`
    : snapshot.activeCustomFrontend
      ? gt`UI Variations · Custom frontend active`
      : gt`UI Variations (${{ count: snapshot.variations.length }})`;

  return (
    <SidebarMenuItem ref={menuItemRef} className="shrink-0">
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          if (nextOpen) {
            setContentWidthPx(measurePopoverContentWidth(menuItemRef.current));
            void refresh();
          }
          setOpen(nextOpen);
        }}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <PopoverTrigger
                render={
                  <SidebarMenuButton
                    aria-label={gt`UI Variations`}
                    isActive={!isDefaultActive}
                    size="icon"
                    className="relative"
                  >
                    <LayersIcon />
                    {!isDefaultActive ? (
                      <span
                        aria-hidden="true"
                        className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-primary"
                      />
                    ) : null}
                  </SidebarMenuButton>
                }
              />
            }
          />
          <TooltipPopup side="top">{tooltipText}</TooltipPopup>
        </Tooltip>

        <PopoverPopup side="top" align="center" width="auto" padding="compact">
          <div
            style={{ width: `${contentWidthPx}px` }}
            className="flex max-w-[calc(100vw-3.5rem)] min-w-0 flex-col gap-2 wrap-anywhere"
          >
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="text-xs font-semibold text-foreground">
                <T>UI Variations</T>
              </span>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Refresh UI variations`}
                  onClick={() => void refresh()}
                >
                  <RefreshCwIcon />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Manage UI variations in Settings`}
                  onClick={() => {
                    setOpen(false);
                    if (isMobile) setOpenMobile(false);
                    void navigate({
                      to: "/settings/jones-code/appearance",
                      hash: "ui-variations",
                    });
                  }}
                >
                  <Settings2Icon />
                </Button>
              </div>
            </div>

            {error ? (
              <p role="alert" className="px-1 text-xs text-destructive">
                {error}
              </p>
            ) : null}

            <div className="flex max-h-80 flex-col gap-1 overflow-y-auto">
              <button
                type="button"
                disabled={isBusy || isDefaultActive}
                onClick={() => {
                  setOpen(false);
                  void select(null);
                }}
                className={cn(
                  "flex w-full items-center justify-between gap-3 rounded-md px-2 py-1.5 text-start text-xs transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                  isDefaultActive
                    ? "bg-accent text-foreground font-medium"
                    : "text-foreground hover:bg-accent/60 cursor-pointer",
                )}
              >
                <span className="truncate">
                  <T>Default (Bundled)</T>
                </span>
                {selectingId === "default" ? (
                  <Loader2Icon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                ) : isDefaultActive ? (
                  <CheckIcon className="size-3.5 shrink-0 text-primary" />
                ) : null}
              </button>

              {snapshot.variations.map((variation) => {
                const isActive = snapshot.activeVariationId === variation.id;
                const isSelecting = selectingId === variation.id;
                const isRemoving = removingId === variation.id;
                const unseenUpdate = isUnseenUpdate(variation);
                return (
                  <div key={variation.id} className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={isBusy || (isActive && !unseenUpdate)}
                      onClick={() => {
                        setOpen(false);
                        void select(variation.id);
                      }}
                      className={cn(
                        "flex min-w-0 flex-1 items-center justify-between gap-3 rounded-md px-2 py-1.5 text-start text-xs transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                        isActive
                          ? "bg-accent text-foreground font-medium"
                          : "text-foreground hover:bg-accent/60 cursor-pointer",
                        isActive && unseenUpdate && "cursor-pointer",
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block wrap-anywhere font-medium">{variation.name}</span>
                        {variation.description ? (
                          <span className="mt-0.5 line-clamp-2 text-2xs font-normal text-muted-foreground">
                            {variation.description}
                          </span>
                        ) : null}
                      </span>
                      {isSelecting || isActive || unseenUpdate ? (
                        <span className="flex shrink-0 items-center gap-2">
                          {isSelecting ? (
                            <Loader2Icon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                          ) : isActive ? (
                            <CheckIcon className="size-3.5 shrink-0 text-primary" />
                          ) : null}
                          {unseenUpdate ? (
                            <span
                              role="status"
                              aria-label={gt`Updated since last viewed`}
                              className="size-2 shrink-0 rounded-full bg-success"
                            />
                          ) : null}
                        </span>
                      ) : null}
                    </button>
                    {canRemove ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label={gt`Remove ${{ name: variation.name }}`}
                              onClick={() => void remove(variation.id)}
                              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
                            >
                              {isRemoving ? (
                                <Loader2Icon className="size-3.5 animate-spin" />
                              ) : (
                                <Trash2Icon className="size-3.5" />
                              )}
                            </button>
                          }
                        />
                        <TooltipPopup side="top">
                          <T>Remove variation</T>
                        </TooltipPopup>
                      </Tooltip>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});
