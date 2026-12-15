import { useLocation } from "@tanstack/react-router";
import { InstallStatusPanel } from "./InstallStatusPanel";
import { INSTALL_STATUS_PATH, useOpenInstallStatusPage } from "./InstallStatusPage";
import type { InstallStatusStore } from "./panelUi";

/** The compact sidebar panel. It steps aside while the full-page view is showing. */
export function InstallStatusSidebar({ store }: { readonly store?: InstallStatusStore }) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const openPage = useOpenInstallStatusPage();
  if (pathname === INSTALL_STATUS_PATH) return null;
  return <InstallStatusPanel {...(store === undefined ? {} : { store })} onExpand={openPage} />;
}
