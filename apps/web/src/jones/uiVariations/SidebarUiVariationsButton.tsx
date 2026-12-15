import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CheckIcon, LayersIcon, Loader2Icon, RefreshCwIcon, Settings2Icon } from "lucide-react";
import { memo, useState } from "react";
import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "../../components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useUiVariations } from "./useUiVariations";

export const SidebarUiVariationsButton = memo(function SidebarUiVariationsButton() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const [open, setOpen] = useState(false);
  const { transport, snapshot, selectingId, error, refresh, select } = useUiVariations();

  if (
    transport === "unsupported" ||
    snapshot === null ||
    (snapshot.variations.length === 0 &&
      snapshot.activeVariationId === null &&
      snapshot.activeCustomFrontend === null)
  ) {
    return null;
  }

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
    <SidebarMenuItem className="shrink-0">
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (nextOpen) void refresh();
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

        <PopoverPopup side="top" align="start" width="sm" padding="compact">
          <div className="flex flex-col gap-2">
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

            <div className="flex max-h-72 flex-col gap-1 overflow-y-auto">
              <button
                type="button"
                disabled={selectingId !== null || isDefaultActive}
                onClick={() => {
                  setOpen(false);
                  void select(null);
                }}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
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
                return (
                  <button
                    key={variation.id}
                    type="button"
                    disabled={selectingId !== null || isActive}
                    onClick={() => {
                      setOpen(false);
                      void select(variation.id);
                    }}
                    className={cn(
                      "flex w-full items-start justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                      isActive
                        ? "bg-accent text-foreground font-medium"
                        : "text-foreground hover:bg-accent/60 cursor-pointer",
                    )}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{variation.name}</span>
                      {variation.description ? (
                        <span className="block truncate text-2xs font-normal text-muted-foreground">
                          {variation.description}
                        </span>
                      ) : null}
                    </span>
                    {isSelecting ? (
                      <Loader2Icon className="mt-0.5 size-3.5 shrink-0 animate-spin text-muted-foreground" />
                    ) : isActive ? (
                      <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});
