import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronDown } from "lucide-react";
import { Button } from "../../components/ui/button";
import { EnvironmentMachineIcon } from "../../components/EnvironmentMachineIcon";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../../components/ui/menu";
import { BrowserProfileMenuItems, type ProfileMenuProps } from "./BrowserProfileMenuItems";

export interface BrowserIdentityProps extends ProfileMenuProps {
  readonly onRefreshProfiles?: (() => void) | undefined;
  readonly profileHost?: string;
  readonly machine: EnvironmentMachineKind;
  readonly profile: string;
  readonly profileSuffix?: string;
  readonly engine: string;
  readonly privateSignIn: boolean;
  readonly move?: { readonly label: string; readonly open: () => void } | undefined;
  readonly fit?: { readonly checked: boolean; readonly change: (fit: boolean) => void } | undefined;
}

export function BrowserIdentityMenu(props: BrowserIdentityProps) {
  const { host, engine, profile, machine, move, fit, privateSignIn } = props;
  const gt = useGT();
  const title = [host, engine, profile].join(" · ");
  return (
    <Menu
      onOpenChange={(open) => {
        if (open) props.onRefreshProfiles?.();
      }}
    >
      <MenuTrigger
        aria-label={title}
        render={<Button type="button" size="xs" variant="ghost" />}
        className="min-w-0 max-w-full"
      >
        <EnvironmentMachineIcon
          aria-hidden
          kind={machine}
          label={host}
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <bdi className="min-w-0 truncate">{host}</bdi>
        <span className="hidden min-w-0 shrink-10 truncate text-muted-foreground @xl:inline">
          · {engine}
        </span>
        <span aria-hidden className="text-muted-foreground">
          ·
        </span>
        <bdi className="min-w-0 truncate">
          {props.profileSuffix ? profile.slice(0, -props.profileSuffix.length).trimEnd() : profile}
        </bdi>
        {props.profileSuffix ? (
          <span className="shrink-0" dir="ltr">
            {props.profileSuffix}
          </span>
        ) : null}
        <ChevronDown aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      </MenuTrigger>
      <MenuPopup align="start" className="max-w-80">
        <div className="space-y-1 px-2 py-1.5 text-xs wrap-anywhere">
          <div className="font-medium">{title}</div>
          <p className="text-muted-foreground">{gt`Sign-ins stay on ${{ host }} in this profile, separate from your own Chrome.`}</p>
          {privateSignIn ? (
            <p>
              <T>End private sign-in before opening a copy.</T>
            </p>
          ) : null}
        </div>
        <MenuSeparator />
        {move ? (
          <MenuItem disabled={privateSignIn} onClick={move.open}>
            {move.label}
          </MenuItem>
        ) : null}
        <MenuSub>
          <MenuSubTrigger disabled={privateSignIn || !props.profiles.length}>
            <T>Open this page in another profile</T>
          </MenuSubTrigger>
          <MenuSubPopup className="max-w-56">
            <BrowserProfileMenuItems
              host={props.profileHost ?? host}
              profiles={props.profiles}
              onOpenProfile={props.onOpenProfile}
            />
          </MenuSubPopup>
        </MenuSub>
        {fit ? (
          <MenuCheckboxItem checked={fit.checked} onCheckedChange={fit.change}>
            <T>Fit page to panel</T>
          </MenuCheckboxItem>
        ) : null}
        <MenuSeparator />
        <MenuItem render={<Link to="/settings/browser" />}>
          <T>Browser settings…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
