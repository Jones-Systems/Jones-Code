import { PreviewActionRefusal } from "@t3tools/contracts/jones/previewActions";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PreviewAutomationError } from "@t3tools/contracts/previewAutomation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import type * as McpServer from "effect/ai/McpServer";

const codes = {
  PreviewAutomationUnavailableError: "capabilityDenied",
  PreviewAutomationNoAvailableHostError: "noAvailableHost",
  PreviewAutomationUnsupportedClientError: "unsupportedClient",
  PreviewAutomationTabNotFoundError: "tabNotFound",
  PreviewAutomationTimeoutError: "timeout",
  PreviewAutomationControlInterruptedError: "interrupted",
  PreviewAutomationExecutionError: "executionError",
  PreviewAutomationInvalidSelectorError: "invalidSelector",
  PreviewAutomationTargetNotEditableError: "targetNotEditable",
  PreviewAutomationResultTooLargeError: "resultTooLarge",
  PreviewAutomationClientDisconnectedError: "clientDisconnected",
  PreviewAutomationRequestQueueClosedError: "requestQueueClosed",
  PreviewAutomationRemoteUnavailableError: "remoteUnavailable",
  PreviewAutomationMalformedResponseError: "malformedResponse",
  PreviewAutomationRecordingTransferError: "recordingTransfer",
  PreviewAutomationRecordingDesktopUpdateRequiredError: "recordingDesktopUpdateRequired",
  PreviewAutomationRecordingTooLargeError: "recordingTooLarge",
  PreviewAutomationRecordingDeadlineExpiredError: "recordingDeadlineExpired",
} as const satisfies Record<PreviewAutomationError["_tag"], string>;

const isActionRefusal = Schema.is(PreviewActionRefusal);
const isPreviewError = Schema.is(PreviewAutomationError);
const isOrchestratorError = Schema.is(OrchestratorMcpFailure);

export const previewFailureCode = (error: unknown) => {
  if (isOrchestratorError(error) || isActionRefusal(error)) return error.code;
  if (!isPreviewError(error)) return "unknown";
  // Timeout and execution reasons can contain arbitrary text. Only control reasons are closed.
  if (error._tag === "PreviewAutomationControlInterruptedError" && error.reason)
    return error.reason;
  if (error._tag === "PreviewAutomationInvalidSelectorError" && error.staleRef) return "staleRef";
  return codes[error._tag];
};

type Failure = { code?: ReturnType<typeof previewFailureCode> };
export const PreviewFailure = Context.Reference<Failure | undefined>("jones/preview/Failure", {
  defaultValue: () => undefined,
});

type Registration = Parameters<McpServer.McpServer["Service"]["addTool"]>[0];
const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isInputRequired = Schema.is(McpSchema.InputRequired);

/** The toolkit reduces declared failures to text. Keep the typed code local to this invocation. */
export const withPreviewFailureCode = (registration: Registration): Registration => {
  const { tool, handle } = registration;
  if (!tool.name.startsWith("preview_") && !tool.name.startsWith("t3_preview_"))
    return registration;
  return {
    ...registration,
    handle: (payload) => {
      const failure: Failure = {};
      return handle(payload).pipe(
        Effect.provideService(PreviewFailure, failure),
        Effect.catch((error) => {
          const invalid = error._tag === "InvalidParams";
          failure.code = invalid ? "invalid_request" : "unknown";
          return Effect.succeed(
            new McpSchema.CallToolResult({
              isError: true,
              content: [
                {
                  type: "text",
                  text: invalid
                    ? `${error.message}\nExpected inputSchema: ${encodeJsonText(tool.inputSchema)}`
                    : error.message,
                },
              ],
              _meta: {
                [McpSchema.TOOL_ERROR_META_KEY]: { kind: invalid ? "invalidInput" : "internal" },
              },
            }),
          );
        }),
        Effect.map((result) => {
          if (isInputRequired(result) || !result.isError) return result;
          // Snapshot supplies its own structured error, including screenshot and decode failures.
          if (result.structuredContent !== undefined) return result;
          const code = failure.code ?? "unknown";
          const unavailable =
            tool.name === "preview_status" &&
            [
              "noAvailableHost",
              "unsupportedClient",
              "clientDisconnected",
              "requestQueueClosed",
              "remoteUnavailable",
            ].includes(code);
          return new McpSchema.CallToolResult({
            ...result,
            structuredContent: {
              error: { code },
              ...(unavailable ? { health: "browserUnavailable" } : {}),
            },
          });
        }),
      );
    },
  };
};
