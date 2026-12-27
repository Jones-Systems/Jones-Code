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
    readonly nameSuffix?: string;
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
          <span className="flex min-w-0 flex-col items-start gap-1">
            <span className="flex max-w-full items-center gap-1">
              <span className="min-w-0 truncate" dir={textDirection(profile.name)}>
                {profile.nameSuffix
                  ? profile.name.slice(0, -profile.nameSuffix.length).trimEnd()
                  : profile.name}
              </span>
              {profile.nameSuffix ? (
                <span className="shrink-0" dir="ltr">
                  {profile.nameSuffix}
                </span>
              ) : null}
            </span>
            {profile.storeClass === "managed-chrome" ? (
              <Badge variant="secondary">
                {profile.provisioningState === "setup-open" ? gt`Setup open` : gt`Managed Chrome`}
              </Badge>
            ) : null}
          </span>
        </MenuItem>
      ))}
    </MenuGroup>
  );
}
