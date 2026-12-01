import { OrchestratorMcpEnvironmentTarget } from "@t3tools/contracts";
import * as Native from "@t3tools/contracts/jones/workstreamsNative";
import { WorkstreamsNativeHomeRead } from "@t3tools/contracts/jones/workstreamsNativeRead";
import {
  WorkstreamReceipt,
  WorkstreamsNativeContextResponseV2,
  WorkstreamsNativeAttestationRequest,
  WorkstreamsNativeAttestationResponseV2,
  WorkstreamsNativeSettlementRequest,
  WorkstreamsNativeSettlementLookupRequest,
  WorkstreamsNativeSettlementResponseV2,
} from "@t3tools/contracts";
import {
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  T3WorkstreamListResult,
} from "@t3tools/contracts";
import * as Operations from "@t3tools/contracts/jones/workstreamOperations";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { McpInvocationContext } from "../../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";

/** Production adapter must delegate to the same operation service used by HTTP.
 * It must preserve conflict errors and qualify foreign thread/environment IDs locally.
 * Registration requires the application-owned service; no raw registry write fallback.
 */
export class WorkstreamToolsBackend extends Context.Service<
  WorkstreamToolsBackend,
  {
    readonly list: (input: {
      readonly limit?: number;
      readonly cursor?: string;
    }) => Effect.Effect<typeof T3WorkstreamListResult.Type, OrchestratorMcpFailure>;
    readonly submit: (
      input: Operations.WorkstreamOperationSubmitRequest,
    ) => Effect.Effect<
      Operations.WorkstreamOperationResult,
      OrchestratorMcpFailure | Operations.EnvironmentWorkstreamOperationConflictError
    >;
    readonly read: (
      input: Operations.WorkstreamOperationReadRequest,
    ) => Effect.Effect<Operations.WorkstreamOperationReadResponse, OrchestratorMcpFailure>;
    readonly setupStatus: () => Effect.Effect<
      Operations.WorkstreamSetupStatus,
      OrchestratorMcpFailure
    >;
  }
>()("t3/jones/mcp/workstreams/tools/WorkstreamToolsBackend") {}

// Reject extra wire keys before Struct decoding can discard them.
const closed = <Fields extends Schema.Struct.Fields>(schema: Schema.Struct<Fields>) =>
  Object.assign(
    Schema.flip(
      Schema.flip(schema).check(
        Schema.makeFilter(
          (value) =>
            typeof value === "object" &&
            value !== null &&
            !Array.isArray(value) &&
            Reflect.ownKeys(value).every((key) => Object.hasOwn(schema.fields, key)),
        ),
      ),
    ),
    { fields: schema.fields },
  );

const dependencies = [McpInvocationContext, ThreadManagementService];
const failure = Schema.Union([
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  Operations.EnvironmentWorkstreamOperationConflictError,
]);
const wait_ms = Operations.WorkstreamOperationSubmitRequest.fields.wait_ms;
const retry =
  "Supply an explicit operation_id and retain identical request fields on retry. in_progress/reconciling and CONFIG failures (foreign_thread, registry_mismatch, permission_denied, offline, not_configured, registration_unavailable) require the SAME ID and unchanged request. Start a new ID only after a settled or sealed result. Read status after a lost reply; never blindly mint a new ID. After contention, start a new ID. Only committed/already_satisfied confirms success.";

export const WorkstreamToolkit = Toolkit.make(
  Tool.make("t3_workstreams_list", {
    description:
      "List this environment's Workstreams. Obtain request registry_id and owner_id from t3_workstreams_status registry.registry_id and registry.owner_id; the legacy list binding.registryId is an HTTPS origin, not the operation registry UUID. Follow the returned cursor for more. Choose an existing workstream, or create one, then set the thread's primary assignment. Use environmentId to reach the thread-owning environment through the existing guarded peer route.",
    parameters: closed(
      Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
        cursor: Schema.optionalKey(Schema.String),
      }),
    ),
    success: T3WorkstreamListResult,
    failure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
  Tool.make("t3_workstream_create", {
    description: `Create a Workstream through the selected environment with origin.kind agent. Obtain the signed registry UUID from t3_workstreams_status registry.registry_id, never list binding.registryId. Use the returned workstream_id in t3_thread_workstream_set; creation alone does not assign a thread. ${retry}`,
    parameters: closed(
      Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        request: Operations.WorkstreamCreateRequest.check(
          Schema.makeFilter((r) => r.origin.kind === "agent"),
        ),
        wait_ms,
      }),
    ),
    success: Operations.WorkstreamOperationResult,
    failure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
  Tool.make("t3_thread_workstream_set", {
    description: `Assign, move, or unassign a local thread. Obtain target.registry_id from t3_workstreams_status registry.registry_id, never list binding.registryId. Read its assignment first and set expected to that observation (or explicitly any). Use target.kind unassigned to remove primary membership. Foreign threads are rejected locally. origin.kind must be agent. ${retry}`,
    parameters: closed(
      Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        request: Operations.WorkstreamSetPrimaryRequest.check(
          Schema.makeFilter((r) => r.origin.kind === "agent"),
        ),
        wait_ms,
      }),
    ),
    success: Operations.WorkstreamOperationResult,
    failure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
  Tool.make("t3_thread_workstream_read", {
    description:
      "Read a local thread's primary assignment and open operation. unverified/unavailable is not unassigned. Reading does not register or verify the thread. Use environmentId to read on the owning environment.",
    parameters: closed(
      Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        thread: Operations.WorkstreamOperationThread,
      }),
    ),
    success: Operations.WorkstreamOperationReadResponse,
    failure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
  Tool.make("t3_workstream_operation_status", {
    description:
      "Read an operation by its operation_id, or all open operations with open:true. This returns the latest retained result without refreshing a failure. After restart or eviction, null means resubmit the identical request with its SAME ID, not that it had no effect.",
    parameters: closed(
      Schema.Struct({
        environmentId: OrchestratorMcpEnvironmentTarget,
        operation_id: Schema.optional(Operations.WorkstreamCreateRequest.fields.operation_id),
        open: Schema.optional(Schema.Literal(true)),
      }),
    ).check(
      Schema.makeFilter((input) => (input.operation_id !== undefined) !== (input.open === true)),
    ),
    success: Operations.WorkstreamOperationReadResponse,
    failure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
  Tool.make("t3_workstreams_status", {
    description:
      "Read Workstreams setup for the selected environment: activation, registry access, source availability, placement readiness and repair documentation. No secrets or configuration changes.",
    parameters: closed(Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget })),
    success: Operations.WorkstreamSetupStatus,
    failure,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
);

// Link-scoped native protocol. These are registered separately from the public agent toolkit.
export const NativeHomeToolkit = Toolkit.make(
  Tool.make("jones_workstreams_home_context", {
    description: "Read the bound native home context.",
    parameters: Tool.EmptyParams,
    success: Native.WorkstreamsNativeHomeContext,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext, ThreadManagementService],
  }),
  Tool.make("jones_workstreams_home_bind", {
    description: "Bind an already granted source to this native home.",
    parameters: Native.WorkstreamsNativeHomeBindRequest,
    success: Native.WorkstreamsNativeHomeBindResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext, ThreadManagementService],
  }),
  Tool.make("jones_workstreams_home_command", {
    description: "Submit retained exact command bytes to the bound native home.",
    parameters: Native.WorkstreamsNativeHomeCommand,
    success: Schema.Union([WorkstreamReceipt, Native.WorkstreamsNativeRefusal]),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext, ThreadManagementService],
  }),
  Tool.make("jones_workstreams_home_operation", {
    description: "Atomically place a source-admitted thread using supplied evidence.",
    parameters: Native.WorkstreamsNativeHomeOperation,
    success: Schema.Union([Operations.WorkstreamOperationResult, Native.WorkstreamsNativeRefusal]),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext, ThreadManagementService],
  }),
  Tool.make("jones_workstreams_home_receipts", {
    description: "Read authoritative native receipt outcomes.",
    parameters: Native.WorkstreamsNativeHomeReceiptRequest,
    success: Schema.Array(Native.WorkstreamsNativeReceiptLookup),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext, ThreadManagementService],
  }),
  Tool.make("jones_workstreams_home_read", {
    description: "Read a complete page from the native home.",
    parameters: closed(
      Schema.Struct({
        route: Schema.Literals([
          "workstreams",
          "references",
          "read-projection",
          "workstream",
          "reference",
          "memberships",
          "declarations",
          "lifecycle-declarations",
          "edges",
          "history",
          "counts",
          "appearance",
          "placements",
          "rollup-summary",
        ]),
        params: Schema.Unknown,
      }),
    ).check(Schema.makeFilter(Schema.is(WorkstreamsNativeHomeRead))),
    success: Schema.Record(Schema.String, Schema.Unknown),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext, ThreadManagementService],
  }),
);
export const NativeSourceToolkit = Toolkit.make(
  Tool.make("jones_workstreams_source_context", {
    description: "Read source context for the bound home.",
    parameters: Tool.EmptyParams,
    success: WorkstreamsNativeContextResponseV2,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext, ThreadManagementService],
  }),
  Tool.make("jones_workstreams_source_attest", {
    description: "Attest a source thread for the bound home.",
    parameters: WorkstreamsNativeAttestationRequest,
    success: WorkstreamsNativeAttestationResponseV2,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext, ThreadManagementService],
  }),
  Tool.make("jones_workstreams_source_settle", {
    description: "Settle using source-owned durable identity and lookup first.",
    parameters: WorkstreamsNativeSettlementRequest,
    success: WorkstreamsNativeSettlementResponseV2,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext, ThreadManagementService],
  }),
  Tool.make("jones_workstreams_source_settle_lookup", {
    description: "Look up the original source settlement attempt.",
    parameters: WorkstreamsNativeSettlementLookupRequest,
    success: WorkstreamsNativeSettlementResponseV2,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext, ThreadManagementService],
  }),
);
