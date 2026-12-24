import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import { msg } from "gt-react-native";

import { isModelSelectionUnavailable } from "../../lib/modelOptions";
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

/** A saved target is enough to accept a request locally. Only delivery uses this gate. */
export function dispatcherWaitReason(input: {
  readonly connected: boolean;
  readonly permitted: boolean;
  readonly config: ServerConfig | null | undefined;
  readonly thread: EnvironmentThreadShell | undefined;
  readonly selection: ModelSelection | null;
}) {
  if (!input.connected) return msg("Waiting for connection.");
  if (!input.config) return msg("Waiting for dispatcher configuration.");
  if (!input.permitted) return msg("Waiting for permission to send messages.");
  if (!input.thread || !input.selection) return msg("Waiting for dispatcher state.");
  return (
    dispatcherBlockReason(input.thread, input.selection, input.config) ??
    (isModelSelectionUnavailable(input.config, input.selection, input.thread.projectId)
      ? msg("Waiting for an available dispatcher model.")
      : null)
  );
}
