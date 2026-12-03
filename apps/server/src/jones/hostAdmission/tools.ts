import {
  ExecutionEnvironmentDescriptor,
  HostStartAdmissionCustomConfig,
  HostStartAdmissionMode,
  HostStartAdmissionSnapshot,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { readCaller } from "../../mcp/threadAccess.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as HostStartAdmissionBroker from "./HostStartAdmissionBroker.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    ThreadCommandExecutor.ThreadCommandExecutor,
  ],
};

export const HostStartAdmissionReadTool = Tool.make("t3_host_start_admission_read", {
  ...shared,
  description:
    "Read this environment's live thread/worker start admission mode (`standard`, `fast`, or `custom`), effective batch cap, cooldown, queue depth, and host profile defaults. Pass `environmentId` to inspect a linked environment.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    hostStartAdmission: Schema.NullOr(HostStartAdmissionSnapshot),
  }),
})
  .annotate(Tool.Title, "Read host thread spawn admission mode")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const HostStartAdmissionSetTool = Tool.make("t3_host_start_admission_set", {
  ...shared,
  description:
    "Switch this environment's live thread/worker start admission mode immediately without restarting the server. Pass `environmentId` to target a linked environment. Modes: `standard` (host profile default; servers always start in standard mode), `fast` (doubles batchCap and halves cooldownMs while keeping macOS swap protection), or `custom` (bounded overrides for `batchCap` 1-100, `cooldownMs` 0-300000, and optional macOS swap-hold settings). Live full-access or default caller thread only.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    mode: HostStartAdmissionMode,
    custom: Schema.optional(HostStartAdmissionCustomConfig),
  }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    hostStartAdmission: HostStartAdmissionSnapshot,
  }),
})
  .annotate(Tool.Title, "Set host thread spawn admission mode")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

export const HostStartAdmissionToolkit = Toolkit.make(
  HostStartAdmissionReadTool,
  HostStartAdmissionSetTool,
);

const requireEnvironmentAccess = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  }
  const hostAdmission = yield* HostStartAdmissionBroker.HostStartAdmissionBroker;
  return { descriptor, hostAdmission };
});

export const hostStartAdmissionHandlers = McpToolAccess.toLayer(HostStartAdmissionToolkit, {
  t3_host_start_admission_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, hostAdmission } = yield* requireEnvironmentAccess;
      const snapshot = yield* hostAdmission.snapshot;
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        hostStartAdmission: snapshot ?? null,
      };
    }),
  ),
  t3_host_start_admission_set: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        yield* check;
        const { descriptor, hostAdmission } = yield* requireEnvironmentAccess;
        const snapshot = yield* hostAdmission
          .setMode({
            mode: input.mode,
            ...(input.custom === undefined ? {} : { custom: input.custom }),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: error.message,
                }),
            ),
          );
        return {
          environmentId: descriptor.environmentId,
          label: descriptor.label,
          hostStartAdmission: snapshot,
        };
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
