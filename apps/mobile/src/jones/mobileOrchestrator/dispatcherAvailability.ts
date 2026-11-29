import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ModelSelection, ServerConfig } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { isOrchestratorConversation } from "./queues";

export function dispatcherBlockReason(
  thread: EnvironmentThreadShell,
  selection: ModelSelection,
  config: ServerConfig | null | undefined,
) {
  if (!isOrchestratorConversation(thread))
    return msg("The saved dispatcher conversation is unavailable.");
  if (thread.source.threadMessagesBlocked === true)
    return msg("The dispatcher has thread messages blocked. Open it or choose another dispatcher.");
  if (thread.interactionMode === "plan")
    return msg("Open the dispatcher and switch it to Build mode to route requests.");

  const instance = config?.settings?.providerInstances[selection.instanceId];
  if (instance?.driver !== "opencode") return null;
  const settings = instance.config;
  if (
    settings &&
    typeof settings === "object" &&
    "serverUrl" in settings &&
    typeof settings.serverUrl === "string" &&
    settings.serverUrl.trim() !== ""
  )
    return msg(
      "This externally hosted OpenCode instance cannot load Jones Code routing tools. Choose another dispatcher.",
    );
  return null;
}
