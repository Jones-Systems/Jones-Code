import { createFileRoute } from "@tanstack/react-router";
import { InstallStatusPage } from "../jones/installStatus/InstallStatusPage";

export const Route = createFileRoute("/install-status")({
  component: () => <InstallStatusPage />,
});
