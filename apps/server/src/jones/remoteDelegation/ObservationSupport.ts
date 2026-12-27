import { MAX_THREAD_TOOL_ID_LENGTH } from "@t3tools/contracts/jones/threadToolIds";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Tool from "effect/ai/Tool";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import type { PeerForwarding } from "../../peer/PeerForwarding.ts";

export const version = "t3.remote-task-observation/v1";

export const linkedMessagePolicy: NonNullable<
  OrchestratorMcpThreadReadResult["remoteMessagePolicy"]
> = {
  schemaVersion: "t3.linked-message-policy/v1",
  authenticatedOrigin: true,
  incomingAcceptance: true,
  maxThreadIdLength: MAX_THREAD_TOOL_ID_LENGTH,
};

export const capabilities = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

export const supported = (
  forwarding: Pick<PeerForwarding["Service"], "call">,
  scope: McpThreadInvocationScope,
  environmentId: EnvironmentId,
  expectedGeneration?: string,
) =>
  forwarding
    .call(
      scope,
      capabilities,
      environmentId,
      {},
      expectedGeneration === undefined ? undefined : { expectedGeneration },
    )
    .pipe(Effect.map((result) => result.features.remoteTaskObservationVersion === version));

export const unsupported = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "Remote task observation is unsupported by this linked environment. Upgrade the receiving server before delegating new work.",
  });
