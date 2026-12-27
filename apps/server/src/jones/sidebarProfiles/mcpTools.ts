import type { SidebarProfilesError } from "@t3tools/contracts/jones/sidebarProfiles";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { McpInvocationContext, requireMcpCapability } from "../../mcp/McpInvocationContext.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as Commands from "./commands.ts";
import * as Profiles from "./service.ts";

const target = { environmentId: OrchestratorMcpEnvironmentTarget };
const common = {
  failure: Schema.Union([McpCapabilityUnavailableError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [McpInvocationContext, ThreadManagementService],
};
const scope =
  "Writes one environment. Connected clients copy profiles and Workstream memberships to other writable environments. Thread memberships stay local.";

export const toolkit = Toolkit.make(
  Tool.make("t3_profiles_list", {
    ...common,
    description:
      "List live sidebar profiles, icons, Workstreams, loose thread IDs and the current sequence on this or a linked environment.",
    parameters: Schema.Struct(target),
    success: Commands.List,
  }).annotate(Tool.Readonly, true),
  Tool.make("t3_profile_create", {
    ...common,
    description: `Create a sidebar profile with an optional Lucide or emoji icon. Reuse the same caller-chosen id and settings on retry. ${scope}`,
    parameters: Schema.Struct({ ...target, ...Commands.Create.fields }),
    success: Commands.Receipt,
  }).annotate(Tool.Readonly, false),
  Tool.make("t3_profile_update", {
    ...common,
    description: `Rename, recolor, change the icon, move to a 1-based position, or delete a sidebar profile permanently. Null clears the color or icon. Use expectedSequence from t3_profiles_list. ${scope}`,
    parameters: Schema.Struct({ ...target, ...Commands.Update.fields }),
    success: Commands.Receipt,
  }).annotate(Tool.Readonly, false),
  Tool.make("t3_profile_members_set", {
    ...common,
    description: `Assign up to 500 Workstreams and loose threads to a sidebar profile, or use profileId null to unassign. A thread's Workstream decides its profile. Use expectedSequence from t3_profiles_list. ${scope}`,
    parameters: Schema.Struct({ ...target, ...Commands.SetMembers.fields }),
    success: Commands.Receipt,
  }).annotate(Tool.Readonly, false),
);

// Return-mode tools encode schema fields. Preserve the explanation for both CLI and peer callers.
function failure(error: SidebarProfilesError | Commands.ProfileCommandError) {
  switch (error.code) {
    case "storage_unavailable":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Sidebar profile storage is unavailable.",
      });
    case "thread_not_found":
      return new OrchestratorMcpFailure({ code: "thread_not_found", message: error.message });
    case "id_conflict":
    case "precondition_failed":
      return new OrchestratorMcpFailure({ code: "request_conflict", message: error.message });
    default:
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
  }
}

const sharedWrite = { linkedCallers: { refused: "change shared sidebar profiles" } };
export const handlers = Access.toLayer(
  toolkit,
  Effect.gen(function* () {
    const profiles = yield* Profiles.SidebarProfiles;
    const edit = (command: Commands.Command) =>
      profiles.edit(command).pipe(Effect.mapError(failure));
    return {
      t3_profiles_list: Access.reads(() =>
        requireMcpCapability("orchestration").pipe(
          Effect.andThen(profiles.list.pipe(Effect.mapError(failure))),
        ),
      ),
      t3_profile_create: Access.writes((input) => edit({ ...input, kind: "create" }), sharedWrite),
      t3_profile_update: Access.writes((input) => edit({ ...input, kind: "update" }), sharedWrite),
      t3_profile_members_set: Access.writesThreads(
        (input) => input.threadIds ?? [],
        (input) =>
          requireMcpCapability("orchestration").pipe(
            Effect.andThen(edit({ ...input, kind: "set" })),
          ),
        {
          sharedWrite: (input) =>
            input.workstreamIds?.length ? sharedWrite.linkedCallers.refused : undefined,
        },
      ),
    };
  }),
);
