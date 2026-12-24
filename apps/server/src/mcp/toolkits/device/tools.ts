import {
  DeviceToolCloseInput,
  DeviceToolError,
  DeviceToolFillInput,
  DeviceToolInteractionResult,
  DeviceToolListResult,
  DeviceToolOpenAppInput,
  DeviceToolOpenInput,
  DeviceToolOpenResult,
  DeviceToolPressInput,
  DeviceToolScreenshotResult,
  DeviceToolScrollInput,
  DeviceToolSnapshotResult,
  DeviceToolTargetInput,
} from "@t3tools/contracts/device";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../../../config.ts";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProcessRunner from "../../../processRunner.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  DeviceService.DeviceService,
];

const DeviceToolFailure = Schema.Union([DeviceToolError, OrchestratorMcpFailure]);

const interactionOptions = {
  success: DeviceToolInteractionResult,
  failure: DeviceToolFailure,
  dependencies: [...dependencies, FileSystem.FileSystem, Path.Path, ProcessRunner.ProcessRunner],
};

const DeviceListTool = Tool.make("device_list", {
  description:
    "List iOS Simulators and Android Emulators on every device host, what each host can run, and what is open in this thread's Device panel. Call before `device_open` when you do not know a device id.",
  // An empty struct serializes as `anyOf [object, array]`, which some
  // providers reject and then drop every tool on the server with it.
  parameters: Schema.Struct({
    hostId: Schema.optional(
      Schema.String.annotate({ description: "Limit to one device host. Defaults to all hosts." }),
    ),
  }),
  success: DeviceToolListResult,
  failure: DeviceToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "List devices")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeviceOpenTool = Tool.make("device_open", {
  description:
    "Open a simulator or emulator for this thread using ids from device_list. Boots it if needed and shows it in the Device panel. Use device_open_app to launch an app. Returns a pinned agent-device CLI for other actions.",
  parameters: DeviceToolOpenInput,
  success: DeviceToolOpenResult,
  failure: DeviceToolFailure,
  dependencies: [
    ...dependencies,
    FileSystem.FileSystem,
    Path.Path,
    ServerConfig.ServerConfig,
    // The thread's project can name the Expo project a cloud device runs under.
    ProjectService.ProjectService,
  ],
})
  .annotate(Tool.Title, "Open device")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const DeviceScreenshotTool = Tool.make("device_screenshot", {
  description: "Get a PNG of an open device's screen and its width and height in pixels.",
  parameters: DeviceToolTargetInput,
  success: DeviceToolScreenshotResult,
  failure: DeviceToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Screenshot device")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeviceOpenAppTool = Tool.make("device_open_app", {
  ...interactionOptions,
  description: "Launch an installed app on a device opened by this thread.",
  parameters: DeviceToolOpenAppInput,
})
  .annotate(Tool.Title, "Open device app")
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeviceSnapshotTool = Tool.make("device_snapshot", {
  ...interactionOptions,
  description:
    "Read the app's accessibility tree and element refs after device_open_app. Call after an unconfirmed action.",
  parameters: DeviceToolTargetInput,
  success: DeviceToolSnapshotResult,
})
  .annotate(Tool.Title, "Snapshot device app")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DevicePressTool = Tool.make("device_press", {
  ...interactionOptions,
  description: "Tap an element by ref from device_snapshot on the same device.",
  parameters: DeviceToolPressInput,
})
  .annotate(Tool.Title, "Press device element")
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeviceFillTool = Tool.make("device_fill", {
  ...interactionOptions,
  description: "Replace a field's text by ref from device_snapshot on the same device.",
  parameters: DeviceToolFillInput,
})
  .annotate(Tool.Title, "Fill device field")
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeviceScrollTool = Tool.make("device_scroll", {
  ...interactionOptions,
  description: "Scroll the app on an open device in the given direction.",
  parameters: DeviceToolScrollInput,
})
  .annotate(Tool.Title, "Scroll device app")
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeviceCloseTool = Tool.make("device_close", {
  description:
    "Remove a device from this thread's Device panel. `shutdown=true` also turns it off.",
  parameters: DeviceToolCloseInput,
  success: Schema.Record(Schema.String, Schema.Never),
  failure: DeviceToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Close device")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const standardTools = [
  DeviceListTool,
  DeviceOpenTool,
  DeviceCloseTool,
  DeviceOpenAppTool,
  DeviceSnapshotTool,
  DevicePressTool,
  DeviceFillTool,
  DeviceScrollTool,
] as const;

export const DeviceStandardToolkit = Toolkit.make(...standardTools);

export const DeviceScreenshotToolkit = Toolkit.make(DeviceScreenshotTool);

export const DeviceToolkit = Toolkit.make(...standardTools, DeviceScreenshotTool);
