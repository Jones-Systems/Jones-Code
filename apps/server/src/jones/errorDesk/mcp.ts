import {
  ERROR_DESK_REPORT_MAX_LENGTH,
  ErrorDeskCode,
  ErrorDeskResponse,
} from "@t3tools/contracts/jones/errorDesk";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as ErrorDesk from "./ErrorDesk.ts";

const dependencies = [McpInvocationContext.McpInvocationContext, ThreadManagementService];
const shared = {
  success: ErrorDeskResponse,
  failure: Schema.Union([McpCapabilityUnavailableError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies,
} as const;

/** Agents can read and report. Only a person's press or `t3 errors start` starts a fixer. */
export const ErrorDeskToolkit = Toolkit.make(
  Tool.make("t3_errors_list", {
    ...shared,
    description: "List errors recorded by a server's Error Desk, latest first.",
    parameters: Schema.Struct({
      environmentId: OrchestratorMcpEnvironmentTarget,
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
    }),
  }).annotate(Tool.Readonly, true),
  Tool.make("t3_errors_report", {
    ...shared,
    description:
      "Record a real Jones Code error you saw. Private details are removed. Starts no work.",
    parameters: Schema.Struct({
      summary: Schema.String.check(
        Schema.isNonEmpty(),
        Schema.isMaxLength(ERROR_DESK_REPORT_MAX_LENGTH),
      ),
      code: Schema.optionalKey(
        ErrorDeskCode.annotate({ description: "Groups reports of one error: sidebar_freezes." }),
      ),
    }),
  }).annotate(Tool.Readonly, false),
);

const publicFailure = <A, E extends { readonly _tag: string; readonly message: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.tapError((cause) =>
      cause._tag === "ErrorDeskRefused"
        ? Effect.void
        : Effect.logWarning("Error Desk tool failed", { cause }),
    ),
    Effect.mapError((error) =>
      error._tag === "ErrorDeskRefused"
        ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
        : new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The Error Desk could not be read.",
          }),
    ),
  );

export const handlers = McpToolAccess.toLayer(
  ErrorDeskToolkit,
  Effect.gen(function* () {
    const desk = yield* ErrorDesk.ErrorDesk;
    return {
      t3_errors_list: McpToolAccess.reads((input) =>
        desk
          .handle({ action: "list", includeDismissed: false, limit: input.limit ?? 20 })
          .pipe(publicFailure),
      ),
      t3_errors_report: McpToolAccess.writes(
        Effect.fn("mcp.errors.report")(function* (input) {
          const { thread } = yield* McpInvocationContext.McpInvocationContext;
          return yield* desk
            .handle({
              action: "report",
              requestId: yield* randomUuidV4,
              summary: input.summary,
              ...(input.code === undefined ? {} : { code: input.code }),
              ...(thread === undefined ? {} : { threadId: thread.threadId }),
            })
            .pipe(publicFailure);
        }),
        { linkedCallers: { refused: "report errors to this server's Error Desk" } },
      ),
    };
  }),
);
