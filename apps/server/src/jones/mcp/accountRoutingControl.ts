import {
  AccountRoutingPreview,
  AccountRoutingPreviewInput,
  AccountRoutingReadInput,
  AccountRoutingStatus,
  AccountRoutingAgentUpdateInput,
} from "@t3tools/contracts/jones/accountRouting";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { AccountRoutingControlService } from "../accountRouting/AccountRoutingControlService.ts";

const settings = {
  dependencies: [McpInvocationContext, ThreadManagementService],
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
};

export const toolkit = Toolkit.make(
  Tool.make("t3_account_routing_read", {
    ...settings,
    description: "Read the local family's routing policy, revision, epoch and phase latches.",
    parameters: AccountRoutingReadInput,
    success: AccountRoutingStatus,
  }).annotate(Tool.Readonly, true),
  Tool.make("t3_account_routing_preview", {
    ...settings,
    description:
      "Check account eligibility for a project and model without launching or advancing phases. Claude reports its own extra usage state on each turn, so never ask the owner to confirm or attest it. When Auto refuses, retry or select a specific account.",
    parameters: AccountRoutingPreviewInput,
    success: AccountRoutingPreview,
  }).annotate(Tool.Readonly, true),
  Tool.make("t3_account_routing_update", {
    ...settings,
    description:
      "Update a local routing policy using expectedRevision. Aliases match case-sensitive instance IDs or labels. Supply context to verify unbound accounts.",
    parameters: AccountRoutingAgentUpdateInput,
    success: AccountRoutingStatus,
  }).annotate(Tool.Destructive, true),
);

export const handlers = McpToolAccess.toLayer(
  toolkit,
  Effect.gen(function* () {
    const service = Option.getOrUndefined(
      yield* Effect.serviceOption(AccountRoutingControlService),
    );
    const unavailable = new OrchestratorMcpFailure({
      code: "provider_unavailable",
      message: "Account routing controls are unavailable in this server context.",
    });
    const run = <A, E extends { readonly message: string; readonly code: string }>(
      operation: Effect.Effect<A, E> | undefined,
    ) =>
      operation?.pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code:
                error.code === "revision_conflict"
                  ? "request_conflict"
                  : error.code === "invalid_request"
                    ? "invalid_request"
                    : "provider_unavailable",
              message: error.message,
            }),
        ),
      ) ?? Effect.fail(unavailable);
    return {
      t3_account_routing_read: McpToolAccess.reads((input) => run(service?.status(input.family))),
      t3_account_routing_preview: McpToolAccess.reads((input) => run(service?.preview(input))),
      t3_account_routing_update: McpToolAccess.writesOwnerWork(
        "change the environment's account routing policy",
        (input) => run(service?.update(input)),
      ),
    };
  }),
);
