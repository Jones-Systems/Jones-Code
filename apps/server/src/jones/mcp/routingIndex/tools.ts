import { RoutingIndexInput, RoutingIndexResult } from "@t3tools/contracts/jones/routingIndex";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { McpInvocationContext } from "../../../mcp/McpInvocationContext.ts";
import { RoutingIndexMcpService } from "./RoutingIndexMcpService.ts";

export const RoutingIndexToolkit = Toolkit.make(
  Tool.make("t3_routing_index", {
    description:
      "Find unsettled main threads across local projects before routing work. Search by title, branch, project, Workstream, description, or recent owner excerpt. Omit query for recent threads. Verify the chosen destination with a targeted t3_thread_read before sending.",
    parameters: RoutingIndexInput,
    success: RoutingIndexResult,
    failure: Schema.Union([McpCapabilityUnavailableError, OrchestratorMcpFailure]),
    failureMode: "return",
    dependencies: [McpInvocationContext, RoutingIndexMcpService],
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
);
