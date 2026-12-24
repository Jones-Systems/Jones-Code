import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as P from "@t3tools/contracts/jones/workstreamsPersonal";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { McpInvocationContext } from "../../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { AutoRouteState } from "../../workstreams/autoRoute/policy.ts";
const target = { environmentId: OrchestratorMcpEnvironmentTarget };
const definitionResult = Schema.Struct({
  outcome: Schema.Literals(["applied", "already_satisfied", "superseded"]),
  workstream: P.PersonalWorkstream,
});
export const assignmentResult = Schema.Struct({
  outcome: Schema.optionalKey(Schema.Literals(["applied", "already_satisfied"])),
  threadId: ThreadId,
  workstreamId: Schema.NullOr(P.PersonalWorkstreamId),
  workstreamName: Schema.NullOr(Schema.String),
  workstreamDescription: P.PersonalWorkstream.fields.description,
  revision: Schema.Number,
  // Only t3_thread_workstream_read sets these when supported by the server's storage.
  autoRoute: Schema.optionalKey(
    Schema.Struct({
      state: AutoRouteState,
      code: Schema.NullOr(Schema.String),
      workstreamId: Schema.NullOr(P.PersonalWorkstreamId),
      decidedAt: Schema.NullOr(Schema.String),
    }),
  ),
  alwaysShow: Schema.optionalKey(Schema.Boolean),
});
export const alwaysShowResult = Schema.Struct({
  threadId: ThreadId,
  alwaysShow: Schema.Boolean,
  updatedAt: Schema.NullOr(Schema.String),
  sequence: Schema.Number,
});
const dependencies = [McpInvocationContext, ThreadManagementService];
const failure = Schema.Union([
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  P.WorkstreamsPersonalError,
]);
export const WorkstreamToolkit = Toolkit.make(
  Tool.make("t3_workstreams_list", {
    description:
      "List live personal Workstreams and local thread counts on this or a linked environment.",
    parameters: Schema.Struct(target),
    success: Schema.Struct({
      environmentId: Schema.String,
      sequence: Schema.Number,
      workstreams: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          description: P.PersonalWorkstream.fields.description,
          lifecycle: P.PersonalWorkstreamLifecycle,
          color: P.PersonalWorkstreamColor,
          orderKey: P.PersonalWorkstreamOrderKey,
          threadCount: Schema.Number,
        }),
      ),
    }),
    failure,
    failureMode: "return",
    dependencies,
  }).annotate(Tool.Readonly, true),
  Tool.make("t3_workstream_create", {
    description:
      "Create a personal Workstream with a stable caller-chosen id. Retain this same id on retry; creation does not assign a thread.",
    parameters: Schema.Struct({
      ...target,
      id: P.PersonalWorkstreamId,
      name: P.PersonalWorkstreamName,
      description: P.PersonalWorkstreamDescriptionInput,
      lifecycle: Schema.optionalKey(P.PersonalWorkstreamLifecycle),
      color: Schema.optionalKey(P.PersonalWorkstreamColor),
    }),
    success: definitionResult,
    failure,
    failureMode: "return",
    dependencies,
  }).annotate(Tool.Readonly, false),
  Tool.make("t3_workstream_update", {
    description:
      "Edit, reopen or delete a personal Workstream using its current local definition. Use the app to mark an existing Workstream Completed or Abandoned so it can check all configured environments. Deletion is terminal for its id.",
    parameters: Schema.Struct({
      ...target,
      id: P.PersonalWorkstreamId,
      name: Schema.optionalKey(P.PersonalWorkstreamName),
      description: P.PersonalWorkstreamDescriptionInput,
      lifecycle: Schema.optionalKey(P.PersonalWorkstreamLifecycle),
      color: Schema.optionalKey(P.PersonalWorkstreamColor),
      orderKey: Schema.optionalKey(P.PersonalWorkstreamOrderKey),
      delete: Schema.optionalKey(Schema.Boolean),
    }),
    success: definitionResult,
    failure,
    failureMode: "return",
    dependencies,
  }).annotate(Tool.Readonly, false),
  Tool.make("t3_thread_workstream_read", {
    description:
      "Read a local thread's personal assignment and revision, and autoRoute: its latest automatic-routing decision (state and code) when a queued prompt was classified. threadId defaults to the calling thread; environmentId alone selects the target server.",
    parameters: Schema.Struct({ ...target, threadId: Schema.optionalKey(ThreadId) }),
    success: assignmentResult,
    failure,
    failureMode: "return",
    dependencies,
  }).annotate(Tool.Readonly, true),
  Tool.make("t3_thread_workstream_set", {
    description:
      "Assign or unassign a thread using expectedRevision from read. Keep the revision on retry; precondition_failed means another move won. The source carries a known definition to a linked target.",
    parameters: Schema.Struct({
      ...target,
      threadId: Schema.optionalKey(ThreadId),
      workstreamId: Schema.NullOr(P.PersonalWorkstreamId),
      expectedRevision: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
      workstream: Schema.optionalKey(P.PersonalWorkstream),
    }),
    success: assignmentResult,
    failure,
    failureMode: "return",
    dependencies,
  }).annotate(Tool.Readonly, false),
  Tool.make("t3_thread_always_show", {
    description:
      "Turn Always Show on or off for a thread in Personal Workstreams so it stays visible when collapsed or past the per-workstream limit. Omit threadId for this thread, or pass threadId for another thread. Turning Always Show on for a settled thread un-settles it first. Pass environmentId for a linked server.",
    parameters: Schema.Struct({
      ...target,
      threadId: Schema.optionalKey(ThreadId),
      alwaysShow: Schema.Boolean,
    }),
    success: alwaysShowResult,
    failure,
    failureMode: "return",
    dependencies: [...dependencies, SecureRandom.SecureRandom],
  }).annotate(Tool.Readonly, false),
);
