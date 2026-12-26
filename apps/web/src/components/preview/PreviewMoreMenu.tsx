import type { DesktopPreviewColorScheme } from "@t3tools/contracts/ipc";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import { Minus, MoreVertical, Plus as PlusIcon, RotateCcw } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuShortcut,
  MenuRadioGroup,
  MenuRadioItem,
  MenuGroup,
  MenuGroupLabel,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import type { PrivateSignInControl } from "~/jones/previewPrivacy/usePrivateSignIn";

const COLOR_SCHEME_OPTIONS: ReadonlyArray<{
  value: DesktopPreviewColorScheme;
  label: string | Msg;
}> = [
  { value: "system", label: msg({ context: "color scheme" })`System` },
  { value: "light", label: msg({ context: "color scheme" })`Light` },
  { value: "dark", label: msg({ context: "color scheme" })`Dark` },
];

export interface PreviewMoreMenuActions {
  readonly hardReload: () => void;
  readonly setColorScheme: (colorScheme: DesktopPreviewColorScheme) => void;
  readonly zoomIn: () => void;
  readonly zoomOut: () => void;
  readonly resetZoom: () => void;
  readonly clearCookies: () => void;
  readonly clearCache: () => void;
  readonly openDevTools?: () => void;
  readonly toggleNativePictureInPicture?: () => void;
  readonly find?: () => void;
}

interface Props {
  enabled: boolean;
  managed?: boolean;
  actions: PreviewMoreMenuActions;
  zoomFactor: number;
  colorScheme: DesktopPreviewColorScheme;
  deviceToolbarVisible: boolean;
  onToggleDeviceToolbar: () => void;
  nativePictureInPicture: boolean;
  profileLabel: ReactNode;
  findShortcutLabel?: string | null;
  protectedActionReason?: string | null;
  /** Jones: null where a tab cannot be private. */
  privateSignIn?: PrivateSignInControl | null;
}

const MenuTriggerButton = () => {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <MenuTrigger
          render={
            <Button variant="ghost" size="icon-xs" type="button" aria-label={gt`Preview menu`} />
          }
        />
      }
      label={
        <>
          <T context="more actions menu">More</T>
        </>
      }
    >
      <MoreVertical />
    </SharedTooltipTrigger>
  );
};

export function PreviewMoreMenu({
  enabled,
  actions,
  managed,
  zoomFactor,
  colorScheme,
  deviceToolbarVisible,
  onToggleDeviceToolbar,
  nativePictureInPicture,
  profileLabel,
  findShortcutLabel,
  protectedActionReason,
  privateSignIn,
}: Props) {
  const gt = useGT();
  const m = useMessages();
  const zoomLabel = `${Math.round(zoomFactor * 100)}%`;
  const disabled = !enabled;
  const protectedItem = (label: string, run: () => void, unavailable = false) => {
    const item = (
      <MenuItem
        disabled={unavailable || !!protectedActionReason}
        className={protectedActionReason ? "data-disabled:pointer-events-auto" : undefined}
        aria-description={protectedActionReason ?? undefined}
        onClick={protectedActionReason ? undefined : run}
      >
        {label}
      </MenuItem>
    );
    return protectedActionReason ? (
      <SharedTooltipTrigger render={item} disabled={false} label={protectedActionReason} />
    ) : (
      item
    );
  };
  return (
    <Menu>
      <MenuTriggerButton />
      <MenuPopup align="end" sideOffset={6}>
        {actions.find ? (
          <MenuItem onClick={actions.find} disabled={disabled}>
            <T>Find on page</T>
            {findShortcutLabel ? <MenuShortcut>{findShortcutLabel}</MenuShortcut> : null}
          </MenuItem>
        ) : null}
        {privateSignIn ? (
          <MenuItem
            onClick={() => privateSignIn.set(!privateSignIn.active)}
            disabled={disabled || privateSignIn.busy || !!privateSignIn.unavailable}
          >
            {privateSignIn.unavailable ??
              (privateSignIn.active ? gt`End private sign-in` : gt`Sign in privately`)}
          </MenuItem>
        ) : null}
        {protectedItem(gt`Hard reload`, actions.hardReload, disabled)}
        {actions.openDevTools ? (
          <MenuItem onClick={actions.openDevTools} disabled={disabled}>
            <T>Toggle DevTools</T>
          </MenuItem>
        ) : null}
        {actions.toggleNativePictureInPicture ? (
          <MenuItem onClick={actions.toggleNativePictureInPicture} disabled={disabled}>
            {nativePictureInPicture
              ? gt`Close separate preview window`
              : gt`Open separate preview window`}
          </MenuItem>
        ) : null}
        <MenuItem onClick={onToggleDeviceToolbar} disabled={disabled}>
          {deviceToolbarVisible ? gt`Hide viewport toolbar` : gt`Show viewport toolbar`}
        </MenuItem>
        <MenuSub>
          <MenuSubTrigger disabled={disabled}>
            <T>Appearance</T>
          </MenuSubTrigger>
          <MenuSubPopup>
            <MenuRadioGroup
              value={colorScheme}
              onValueChange={(value) => actions.setColorScheme(value as DesktopPreviewColorScheme)}
            >
              {COLOR_SCHEME_OPTIONS.map((option) => (
                <MenuRadioItem key={option.value} value={option.value}>
                  {m(option.label)}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuSubPopup>
        </MenuSub>
        <MenuSeparator />
        <MenuItem
          closeOnClick={false}
          onClick={(event: React.MouseEvent) => event.preventDefault()}
          className="justify-between"
          disabled={disabled}
        >
          <span>
            <T>Zoom</T>
          </span>
          <span className="flex items-center gap-1">
            <Button
              variant="outline"
              size="icon-xs"
              type="button"
              onClick={actions.zoomOut}
              aria-label={gt`Zoom out`}
              disabled={disabled}
            >
              <Minus />
            </Button>
            <span className="min-w-12 text-center text-xs tabular-nums text-muted-foreground">
              {zoomLabel}
            </span>
            <Button
              variant="outline"
              size="icon-xs"
              type="button"
              onClick={actions.zoomIn}
              aria-label={gt`Zoom in`}
              disabled={disabled}
            >
              <PlusIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              onClick={actions.resetZoom}
              aria-label={gt`Reset zoom`}
              disabled={disabled}
            >
              <RotateCcw />
            </Button>
          </span>
        </MenuItem>
        <MenuSeparator />
        <MenuGroup>
          {profileLabel ? (
            <MenuGroupLabel className="max-w-64">
              <span className="block wrap-anywhere">
                <T>
                  Profile: <Var>{profileLabel}</Var>
                </T>
              </span>
            </MenuGroupLabel>
          ) : null}
          {protectedItem(gt`Clear cookies`, actions.clearCookies, managed)}
          <MenuItem disabled={managed} onClick={actions.clearCache}>
            <T>Clear cache</T>
          </MenuItem>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
