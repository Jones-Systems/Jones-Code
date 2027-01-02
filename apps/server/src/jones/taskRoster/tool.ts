import {
  OrchestratorMcpTaskListInput,
  OrchestratorMcpTaskListResult,
} from "@t3tools/contracts/jones/taskRoster";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Effect from "effect/Effect";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

export const TaskListTool = Tool.make("task_list", {
  description:
    "List delegated tasks owned by THIS parent thread with liveness, lastEvidenceAt, and summary counts (active, starting, needsInput, unknown, completed, failed, cancelled, totalLaunches). Read-only and side-effect-free: never acknowledges deliveries or mutates state. Default omits terminal rows (terminalOmitted; pass status=`terminal` or completed/failed/cancelled) and false/null fields. `limit` caps rows (default 50, max 200); counts cover all tasks.",
  parameters: OrchestratorMcpTaskListInput,
  success: OrchestratorMcpTaskListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    OrchestratorMcpService.OrchestratorMcpService,
  ],
})
  .annotate(Tool.Title, "List delegated tasks")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const taskListHandler = McpToolAccess.readsAsCaller((input: OrchestratorMcpTaskListInput) =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    return yield* service.listTasks(scope, input);
  }),
);
