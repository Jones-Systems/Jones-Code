import { createFileRoute } from "@tanstack/react-router";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { PromptsSettings } from "../jones/workQueue/PromptsSettings";

import { WorkstreamsSetupStatus } from "../jones/workstreams/WorkstreamsSetupStatus";
import { WorkstreamAutoRouteSettings } from "../jones/settings/WorkstreamAutoRouteSettings";
import { BrowserEngineSettings } from "../jones/browserEngine/BrowserEngineSettings";

function JonesCodeSettings() {
  return (
    <SettingsPageContainer>
      <PromptsSettings />
      <WorkstreamsSetupStatus />
      <WorkstreamAutoRouteSettings />
      <BrowserEngineSettings />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/jones-code")({
  component: JonesCodeSettings,
});
