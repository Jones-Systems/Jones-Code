import type { ServerBrowserStoreClass } from "@t3tools/contracts/jones/browserProfiles";
import { Badge } from "../../components/ui/badge";
import { useId } from "react";
import { useGT } from "gt-react";
import { MenuGroup, MenuGroupLabel, MenuItem } from "../../components/ui/menu";
import { textDirection } from "../../textDirection";

export interface ProfileMenuProps {
  readonly host: string;
  readonly profiles: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly storeClass?: ServerBrowserStoreClass;
    readonly provisioningState?: string;
    readonly unavailable?: boolean;
  }>;
  readonly onOpenProfile: (id: string) => void;
}

export function BrowserProfileMenuItems({ host, profiles, onOpenProfile }: ProfileMenuProps) {
  const gt = useGT();
  const reasonId = useId();
  return (
    <MenuGroup>
      <MenuGroupLabel>
        <span className="block truncate">{gt`New tab on ${{ host }}`}</span>
      </MenuGroupLabel>
      {profiles.map((profile) => (
        <MenuItem
          key={profile.id}
          disabled={profile.unavailable || profile.provisioningState === "setup-open"}
          aria-describedby={profile.unavailable ? reasonId : undefined}
          onClick={() => onOpenProfile(profile.id)}
        >
          <span className="min-w-0 truncate" dir={textDirection(profile.name)}>
            {profile.name}
          </span>
          {profile.storeClass === "managed-chrome" ? (
            <Badge variant="secondary" className="shrink-0">
              {profile.provisioningState === "setup-open" ? gt`Setup open` : gt`Managed Chrome`}
            </Badge>
          ) : null}
        </MenuItem>
      ))}
      {profiles.some((profile) => profile.unavailable) ? (
        <p
          id={reasonId}
          className="max-w-52 px-2 py-1.5 text-xs whitespace-normal text-muted-foreground"
        >{gt`Managed Chrome requires Google Chrome in Applications and an active Mac desktop session.`}</p>
      ) : null}
    </MenuGroup>
  );
}
