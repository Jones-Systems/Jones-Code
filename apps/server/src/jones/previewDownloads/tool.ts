import {
  PreviewSaveDownloadInput,
  PreviewSavedDownload,
} from "@t3tools/contracts/jones/previewDownloads";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PreviewAutomationError } from "@t3tools/contracts/previewAutomation";
import { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

export const PreviewSaveDownloadTool = Tool.make("preview_save_download", {
  description:
    "Keep a file the chosen tab downloaded. Copies a `complete` download from `preview_status` to this thread's attachments (max 50 MiB) and returns its `path` and `sha256`. The tab's own copy goes when the tab closes or the server restarts. Save only files the task needs. Needs your tab, or an unclaimed one, without human control.",
  parameters: PreviewSaveDownloadInput,
  success: Schema.Struct({
    ...PreviewSavedDownload.fields,
    toolIcon: Schema.optional(ToolActivityIcon),
  }),
  failure: Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]),
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PreviewAutomationBroker.PreviewAutomationBroker,
  ],
})
  .annotate(Tool.Title, "Save browser download")
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
