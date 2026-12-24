import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import { requireMcpCapability } from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as RoutingIndex from "./RoutingIndexMcpService.ts";
import { RoutingIndexToolkit } from "./tools.ts";

export const RoutingIndexHandlersLive = McpToolAccess.toLayer(RoutingIndexToolkit, {
  t3_routing_index: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      yield* requireMcpCapability("orchestration");
      const service = yield* RoutingIndex.RoutingIndexMcpService;
      return yield* service.read(input).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            }),
        ),
      );
    }),
  ),
});
