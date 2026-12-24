import { NonNegativeInt, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  NativeInvocationContext,
  OrganizationThreadMetadataPage,
} from "@t3tools/contracts/jones/organizationMetadata";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import {
  McpInvocationContext,
  hiddenFromOutsideClients,
} from "../../../mcp/McpInvocationContext.ts";
import {
  OrganizationMetadataMcpService,
  OrganizationMetadataError,
} from "./OrganizationMetadataMcpService.ts";

// Keep the raw-key guard before Struct decoding can discard extra properties.
const emptyInput = Schema.flip(
  Schema.flip(Schema.Struct({})).check(
    Schema.makeFilter((value) => Reflect.ownKeys(value).length === 0),
  ),
).check(Schema.isMaxProperties(0, { toJsonSchema: () => ({ type: "object", maxProperties: 0 }) }));
const dependencies = [McpInvocationContext, OrganizationMetadataMcpService];
export const OrganizationMetadataToolkit = Toolkit.make(
  Tool.make("get_invocation_context", {
    description:
      "Read the authenticated thread and environment IDs, effective base directory, proved bound loopback origin, and bundled server version plus explicit appIdentity (product ID/name, version, optional stamped source commit/tree). Use this to identify Jones Code without inspecting processes or guessing from version names. A missing appIdentity on an older server leaves product identity unknown. A null origin means no loopback route is proved; server generation is unavailable. This is not runtime attestation.",
    parameters: emptyInput,
    success: NativeInvocationContext,
    failure: Schema.Union([McpCapabilityUnavailableError, OrchestratorMcpFailure]),
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    // It reads as its calling thread, so a client from outside, which has none, is not offered it.
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("list_organization_thread_metadata", {
    description:
      "Read environment-wide active and archived thread navigation and activity metadata without conversation bodies. Each page comes from one consistent projection read. Pass the first page's snapshotSequence on later pages; restart if the watermark changes. On a busy server, select only what you need in one page: threadIds returns those threads and pinned:true returns every pinned thread; together they return the union, so a target's pin fields and the whole pinned list share one snapshotSequence. Missing or deleted IDs are omitted. The watermark covers persisted projection state; separately sampled runtime state is not an atomic census. projectionUpdatedAt is a metadata timestamp, not activity. This grants no custody, attestation, or exclusive ownership.",
    parameters: Schema.Struct({
      limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
      offset: Schema.optional(
        NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
      ),
      expectedSnapshotSequence: Schema.optional(NonNegativeInt),
      threadIds: Schema.optional(
        Schema.Array(ThreadId).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
      ),
      pinned: Schema.optional(Schema.Boolean),
    }),
    success: OrganizationThreadMetadataPage,
    failure: Schema.Union([McpCapabilityUnavailableError, OrganizationMetadataError]),
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
);
