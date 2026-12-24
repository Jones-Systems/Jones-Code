import { T, useGT } from "gt-react";
import { SettingsRow } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import { Switch } from "../../components/ui/switch";
import { showSidebarProfiles } from "../sidebarProfiles/state";
import { setSidebarRowShown, useSidebarRowShown } from "./rows";

export function SidebarRowSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const profilesShown = useSidebarRowShown("profiles");
  const filtersShown = useSidebarRowShown("environmentFilters");
  return (
    <>
      <SettingsRow
        {...searchableSetting("show-sidebar-profiles")}
        devicePreference
        description={
          <T>
            Show the profile circles at the bottom of the sidebar. While they are hidden, the
            sidebar shows All. Your profiles are kept.
          </T>
        }
        control={
          <Switch
            aria-label={gt`Show profiles`}
            checked={profilesShown}
            onCheckedChange={showSidebarProfiles}
          />
        }
      />
      <SettingsRow
        {...searchableSetting("show-sidebar-environment-filters")}
        devicePreference
        description={
          <T>
            Show the environment buttons and build label at the bottom of the sidebar. While they
            are hidden, threads from every environment show.
          </T>
        }
        control={
          <Switch
            aria-label={gt`Show environment filters`}
            checked={filtersShown}
            onCheckedChange={(shown) => setSidebarRowShown("environmentFilters", shown)}
          />
        }
      />
    </>
  );
}
