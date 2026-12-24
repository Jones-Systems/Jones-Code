import { DispatcherRotateInput, DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { DispatcherSlotService } from "./DispatcherSlotService.ts";

const DispatcherGetTool = Tool.make("t3_dispatcher_get", {
  description:
    "Read this environment's primary Dispatcher binding, status and model. Pass environmentId to read a linked host.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: DispatcherSlotState,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [DispatcherSlotService],
}).annotate(Tool.Readonly, true);

const DispatcherRotateTool = Tool.make("t3_dispatcher_rotate", {
  description:
    "Start a new Dispatcher thread and replace the primary slot binding. The old thread keeps its history. Reuse the same clientRequestId and inputs to reconcile a retry. Pass environmentId for a linked host.",
  parameters: Schema.Struct({
    ...DispatcherRotateInput.fields,
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: DispatcherSlotState,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [DispatcherSlotService, ThreadManagementService, McpInvocationContext],
}).annotate(Tool.Idempotent, true);

const dispatcherGetHandler = McpToolAccess.reads(() =>
  DispatcherSlotService.pipe(
    Effect.flatMap((service) => service.get),
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: error.message,
        }),
    ),
  ),
);

const dispatcherRotateHandler = McpToolAccess.writesEnvironment(
  (input: DispatcherRotateInput) =>
    DispatcherSlotService.pipe(
      Effect.flatMap((service) => service.rotate(input)),
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: error.code === "storage_unavailable" ? "orchestration_error" : "invalid_request",
            message: error.message,
          }),
      ),
    ),
  { linkedCallers: "allowed" },
);

export const toolkit = Toolkit.make(DispatcherGetTool, DispatcherRotateTool);
export const handlers = McpToolAccess.toLayer(toolkit, {
  t3_dispatcher_get: dispatcherGetHandler,
  t3_dispatcher_rotate: dispatcherRotateHandler,
});
