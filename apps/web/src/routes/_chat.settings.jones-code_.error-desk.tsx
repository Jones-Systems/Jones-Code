import { createFileRoute } from "@tanstack/react-router";
import { ErrorDeskSettings } from "../jones/errorDesk/ErrorDeskSettings";

export const Route = createFileRoute("/_chat/settings/jones-code_/error-desk")({
  component: ErrorDeskSettings,
});
