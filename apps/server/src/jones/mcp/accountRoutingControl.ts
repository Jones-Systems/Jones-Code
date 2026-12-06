import { OrchestratorMcpFailure } from "@t3tools/contracts";
import {
  AccountRoutingPreview,
  AccountRoutingPreviewInput,
  AccountRoutingReadInput,
  AccountRoutingStatus,
  AccountRoutingUpdateInput,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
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
    description:
      "Read a local provider family's account routing policy, revision, epoch and phase latches.",
    parameters: AccountRoutingReadInput,
    success: AccountRoutingStatus,
  }).annotate(Tool.Readonly, true),
  Tool.make("t3_account_routing_preview", {
    ...settings,
    description:
      "Probe eligible accounts for a project and model under the current family policy. Does not start a launch or advance phase latches.",
    parameters: AccountRoutingPreviewInput,
    success: AccountRoutingPreview,
  }).annotate(Tool.Readonly, true),
  Tool.make("t3_account_routing_update", {
    ...settings,
    description:
      "Change the local family's routing policy using its current expectedRevision. Use burn, phases, exclude, off, rearm, or replace. Aliases are case-sensitive provider instance IDs or labels. Supply context to verify accounts that have no recorded binding.",
    parameters: AccountRoutingUpdateInput,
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
