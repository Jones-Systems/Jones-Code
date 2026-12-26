import type { RoutingIndexInput, RoutingIndexResult } from "@t3tools/contracts/jones/routingIndex";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import { McpInvocationContext, requireMcpCapability } from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as RoutingIndex from "./RoutingIndexMcpService.ts";
import { RoutingIndexToolkit } from "./tools.ts";

/** An older server skips settled threads without saying so, which reads as "no such thread". */
export const requireSettledSearch = (
  input: Pick<RoutingIndexInput, "query">,
  result: RoutingIndexResult,
): Effect.Effect<RoutingIndexResult, OrchestratorMcpFailure> =>
  input.query?.trim() && result.settledSearched === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "This linked environment runs an older Jones Code whose routing index cannot find settled threads. Update it, use t3_thread_search there, or omit query to list its recent threads.",
        }),
      )
    : Effect.succeed(result);

export const RoutingIndexHandlersLive = McpToolAccess.toLayer(RoutingIndexToolkit, {
  t3_routing_index: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        yield* requireMcpCapability("orchestration");
        const scope = yield* McpInvocationContext;
        const service = yield* RoutingIndex.RoutingIndexMcpService;
        return yield* service.read(input, scope.thread?.threadId).pipe(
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
    (input, _environmentId, result) => requireSettledSearch(input, result),
  ),
});
