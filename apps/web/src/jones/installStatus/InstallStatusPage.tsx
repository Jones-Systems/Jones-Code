import { useNavigate } from "@tanstack/react-router";
import { WorkspacePageContainer } from "../../components/WorkspacePageContainer";
import { useNavigateToMainApp } from "../../components/sidebar/mainAppLocation";
import { InstallStatusPanel } from "./InstallStatusPanel";
import type { InstallStatusStore } from "./panelUi";

export const INSTALL_STATUS_PATH = "/install-status";

/**
 * Install status in the main area, driven by the same app-level controller and store as the
 * sidebar panel. Back returns to the thread it opened over.
 */
export function InstallStatusPage({ store }: { readonly store?: InstallStatusStore }) {
  const returnToThread = useNavigateToMainApp();
  return (
    <main
      className="h-full overflow-y-auto bg-background [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      data-install-status-page
    >
      <WorkspacePageContainer width="expanded" className="pt-14 sm:pt-6">
        <InstallStatusPanel
          {...(store === undefined ? {} : { store })}
          layout="page"
          onBack={() => void returnToThread()}
        />
      </WorkspacePageContainer>
    </main>
  );
}

/** Opens the full-page Install status view. */
export function useOpenInstallStatusPage() {
  const navigate = useNavigate();
  return () => void navigate({ to: INSTALL_STATUS_PATH });
}
