import type { ServerBrowserStoreClass } from "@t3tools/contracts/jones/browserProfiles";
import { Badge } from "../../components/ui/badge";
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
  }>;
  readonly onOpenProfile: (id: string) => void;
}

export function BrowserProfileMenuItems({ host, profiles, onOpenProfile }: ProfileMenuProps) {
  const gt = useGT();
  return (
    <MenuGroup>
      <MenuGroupLabel>
        <span className="block truncate">{gt`New tab on ${{ host }}`}</span>
      </MenuGroupLabel>
      {profiles.map((profile) => (
        <MenuItem
          key={profile.id}
          disabled={profile.provisioningState === "setup-open"}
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
    </MenuGroup>
  );
}
