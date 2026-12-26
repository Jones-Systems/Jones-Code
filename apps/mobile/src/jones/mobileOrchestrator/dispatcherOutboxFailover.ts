import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { readOrchestratorAnswerReply, readOrchestratorRequest } from "./draft";

export interface DispatcherOutboxFallbacks {
  readonly readyHosts: ReadonlyMap<EnvironmentId, EnvironmentThreadShell>;
  readonly order: readonly EnvironmentId[];
}

export function mayRerouteDispatcherRequest(message: QueuedThreadMessage): boolean {
  return (
    message.fromOrchestrator === true &&
    message.dispatcherSlotRequest === true &&
    message.issuance?.state === "unissued" &&
    message.reroutedFrom === undefined &&
    message.attachments.length === 0 &&
    message.creation === undefined &&
    message.context === undefined &&
    message.compactBeforeSend !== true &&
    message.freshContext !== true &&
    readOrchestratorRequest(message.text)?.id === message.commandId &&
    readOrchestratorAnswerReply(message.text) === undefined
  );
}

export function retargetDispatcherRequest(
  message: QueuedThreadMessage,
  fallback: EnvironmentThreadShell,
  at: string,
): QueuedThreadMessage {
  // Selection and runtime overrides belong to the original Dispatcher host.
  const {
    modelSelection: _model,
    modelSelectionExplicit: _explicit,
    runtimeMode: _runtime,
    interactionMode: _interaction,
    accountRouting: _account,
    ...portable
  } = message;
  return {
    ...portable,
    environmentId: fallback.environmentId,
    threadId: fallback.id,
    reroutedFrom: { environmentId: message.environmentId, threadId: message.threadId, at },
  };
}
