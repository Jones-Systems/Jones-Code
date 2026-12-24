import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { McpInvocationContext } from "../../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { AgentSettingsEntries } from "../../settings/AgentSettingsProtocol.ts";
import { AgentSettingsError } from "../../settings/AgentSettingsService.ts";

const target = {
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: Schema.optionalKey(ProjectId),
};
const dependencies = [McpInvocationContext, ThreadManagementService];
const shared = {
  success: AgentSettingsEntries,
  failure: Schema.Union([
    McpCapabilityUnavailableError,
    OrchestratorMcpFailure,
    Schema.TaggedStruct("AgentSettingsError", {
      code: AgentSettingsError.fields.code,
      key: AgentSettingsError.fields.key,
      message: Schema.String,
    }),
  ]),
  failureMode: "return",
  dependencies,
} as const;

export const AgentSettingsToolkit = Toolkit.make(
  Tool.make("t3_settings_read", {
    ...shared,
    description:
      "List or read server settings, redacted. Use projectId for overrides and environmentId for a linked server.",
    parameters: Schema.Struct({
      ...target,
      keys: Schema.optionalKey(Schema.Array(Schema.String)),
      writableOnly: Schema.optionalKey(Schema.Boolean),
    }),
  }).annotate(Tool.Readonly, true),
  Tool.make("t3_settings_update", {
    ...shared,
    description:
      "Set or reset writable server settings. Use projectId to edit overrides or reset them to inherit.",
    parameters: Schema.Struct({
      ...target,
      set: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      reset: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  }).annotate(Tool.Readonly, false),
);
