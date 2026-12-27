import { T, useGT } from "gt-react";
import { useState, type MouseEvent, type ReactNode } from "react";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
} from "../../components/ui/menu";
import { SidebarEnvironmentFilters } from "../environmentFilters/SidebarEnvironmentFilters";
import { SidebarProfileBar } from "../sidebarProfiles/SidebarProfileBar";
import { showSidebarProfiles, useSidebarProfilesOffered } from "../sidebarProfiles/state";
import { setSidebarRowShown, useSidebarRowShown } from "./rows";

const CONTROLS = "button, a, input, [role='button']";

/**
 * The rows at the bottom of the sidebar. Right-clicking their background chooses which ones show;
 * a right-click on a control stays with that control.
 */
export function SidebarBottomBar({
  profileMarksKey,
  children,
}: {
  /** Left out where the sidebar lists no threads, such as Settings. */
  readonly profileMarksKey?: string;
  /** The navigation icons, which always show. */
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const profilesOffered = useSidebarProfilesOffered();
  const profilesShown = useSidebarRowShown("profiles");
  const filtersShown = useSidebarRowShown("environmentFilters");
  const [menuOpen, setMenuOpen] = useState(false);
  const [position, setPosition] = useState({ x: 0, y: 0 });

  const openMenu = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as Element;
    // React also sends events here from popups the rows open elsewhere in the page.
    if (!event.currentTarget.contains(target) || target.closest(CONTROLS)) return;
    event.preventDefault();
    setPosition({ x: event.clientX, y: event.clientY });
    setMenuOpen(true);
  };

  return (
    // The padding reaches the sidebar's edges, so the space around the rows opens the menu too.
    <div
      data-sidebar-bottom-bar
      className="-mx-(--sidebar-content-inset) -mb-(--sidebar-content-inset) flex flex-col gap-2 px-(--sidebar-content-inset) pb-(--sidebar-content-inset)"
      onContextMenu={openMenu}
    >
      {profileMarksKey !== undefined && profilesShown ? (
        <SidebarProfileBar marksKey={profileMarksKey} />
      ) : null}
      {filtersShown ? <SidebarEnvironmentFilters /> : null}
      {children}
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        <MenuPopup
          anchor={{ getBoundingClientRect: () => new DOMRect(position.x, position.y, 0, 0) }}
          side="top"
          align="start"
          sideOffset={0}
        >
          <MenuGroup>
            <MenuGroupLabel>
              <T>Show in sidebar</T>
            </MenuGroupLabel>
            {profilesOffered ? (
              <MenuCheckboxItem checked={profilesShown} onCheckedChange={showSidebarProfiles}>
                {gt`Profiles`}
              </MenuCheckboxItem>
            ) : null}
            <MenuCheckboxItem
              checked={filtersShown}
              onCheckedChange={(shown) => setSidebarRowShown("environmentFilters", shown)}
            >
              {gt`Environment filters`}
            </MenuCheckboxItem>
          </MenuGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}
