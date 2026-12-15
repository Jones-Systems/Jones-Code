import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  VoiceReviewDiagnostics,
  VoiceReviewDraftList,
  VoiceReviewRecentList,
  VoiceReviewSendOptions,
  VoiceReviewSendReviewedResult,
} from "../voiceReview.ts";
import {
  ExecutionEnvironmentCapabilities,
  ExecutionEnvironmentDescriptor,
} from "../environment.ts";

// Independent copy of the voice review response decoders that clients released before tolerant
// decoding still run. Hand-written from that release; nothing here is derived from the schema
// under test, so a change there cannot silently change this baseline.
const baselineStrict = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Record(Schema.String, Schema.Unknown)
    .check(Schema.isPropertyNames(Schema.Literals(Object.keys(fields))))
    .pipe(Schema.decodeTo(Schema.Struct(fields)));
const baselinePositive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const baselineNonNegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const baselineText = Schema.String.check(Schema.isMaxLength(100_000), Schema.isPattern(/\S/));
const baselineDraftId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256));
const baselineDependency = Schema.Union([
  Schema.String,
  Schema.Struct({
    draft_id: baselineDraftId,
    revision: baselinePositive,
    kind: Schema.Literals(["follows", "routing"]),
  }),
]).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (dependency) => (typeof dependency === "string" ? dependency : dependency.draft_id),
      encode: (id) => id,
    }),
  ),
);
const baselineDraft = Schema.Struct({
  id: baselineDraftId,
  source_id: Schema.String,
  state: Schema.Literals([
    "held",
    "paused",
    "editing",
    "blocked",
    "released",
    "deleted",
    "expired",
  ]),
  revision: baselinePositive,
  text: Schema.NullOr(baselineText),
  transcript_provider: Schema.String,
  language: Schema.NullOr(Schema.String),
  edited: Schema.Boolean,
  created_at: Schema.String,
  updated_at: Schema.String,
  due_at: Schema.NullOr(Schema.String),
  remaining_ms: Schema.NullOr(baselineNonNegative),
  expires_at: Schema.String,
  command_id: Schema.NullOr(Schema.String),
  command_status: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(
    Schema.Literals([
      "source_unavailable",
      "grant_denied",
      "backend_unavailable",
      "capacity",
      "route_required",
      "awaiting_dependency",
      "owner_required",
    ]),
  ),
  server_now: Schema.String,
  routing_state: Schema.optional(
    Schema.Literals([
      "unclassified",
      "classifying",
      "proposed",
      "owner_required",
      "awaiting_dependency",
      "frozen",
    ]),
  ),
  routing_ref: Schema.optional(Schema.NullOr(Schema.String)),
  routing_target: Schema.optional(Schema.NullOr(Schema.String)),
  dependencies: Schema.optional(Schema.Array(baselineDependency)),
});
const baselineDeliveryId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512));
const baselineLinks = baselineStrict({
  status: Schema.Literals(["ready", "unavailable"]),
  reason: Schema.NullOr(
    Schema.Literals(["forbidden", "source_unavailable", "invalid_receipt", "limit"]),
  ),
  deliveries: Schema.Array(
    baselineStrict({
      delivery_id: baselineDeliveryId,
      queue_request_id: baselineDeliveryId,
      payload_sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      destination: baselineStrict({
        backend: baselineDeliveryId,
        instance: baselineDeliveryId,
        thread_id: Schema.NullOr(baselineDeliveryId),
        project_id: Schema.NullOr(baselineDeliveryId),
      }),
    }),
  ).check(Schema.isMaxLength(200)),
  unlinked_delivery_count: Schema.optional(
    baselineNonNegative.check(Schema.isLessThanOrEqualTo(200)),
  ),
}).check(
  Schema.makeFilter((value) =>
    value.status === "ready"
      ? value.reason === null &&
        value.deliveries.length + (value.unlinked_delivery_count ?? 0) <= 200
      : value.reason !== null &&
        value.deliveries.length === 0 &&
        (value.unlinked_delivery_count === undefined || value.unlinked_delivery_count === 0),
  ),
);
const baselineRegistryId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096));
const baselineAssociation = Schema.Struct({
  subject: baselineRegistryId.check(Schema.isPattern(/^(thread|prompt):.+$/)),
  workstream_ref: baselineRegistryId.check(Schema.isPattern(/^inferred:.+$/)),
  state: Schema.Literals(["active", "suppressed"]),
  revision: baselinePositive,
  origin: Schema.Literals(["owner", "grouping", "classifier"]),
  job_id: Schema.NullOr(Schema.String),
  command_id: Schema.optional(Schema.NullOr(Schema.String)),
  receipt_id: Schema.optional(Schema.NullOr(Schema.String)),
});
const baselineRecentList = Schema.Struct({
  schema: Schema.Literal("voice.recent-prompts/v1"),
  server_now: Schema.String,
  partial: Schema.Boolean,
  unavailable: Schema.Array(Schema.String),
  entries: Schema.Array(
    Schema.Struct({
      draft: baselineDraft,
      queue_delivery_links: Schema.optional(Schema.NullOr(baselineLinks)),
      thread_key: Schema.optional(Schema.NullOr(Schema.String)),
      text: Schema.NullOr(baselineText),
      text_state: Schema.Literals(["available", "deleted", "expired", "unavailable"]),
      text_origin: Schema.NullOr(Schema.Literals(["draft", "retained_command"])),
      original_source_text: Schema.NullOr(baselineText),
      command_id: Schema.NullOr(Schema.String),
      associations: Schema.optional(Schema.Array(baselineAssociation)),
      workstream_refs: Schema.Array(
        Schema.String.check(Schema.isPattern(/^(native|inferred):.+$/)),
      ),
    }),
  ).check(Schema.isMaxLength(200)),
});
const baselineDraftList = Schema.Struct({
  server_now: Schema.String,
  drafts: Schema.Array(baselineDraft).check(Schema.isMaxLength(200)),
});
const baselineSendOptions = baselineStrict({
  schema: Schema.Literal("voice.reviewed-send/v1"),
  workstream_ids: Schema.Array(
    Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(256)),
  ),
  can_send_without_workstream: Schema.Boolean,
});
const baselineSendReviewedResult = baselineStrict({
  draft: baselineDraft,
  edit_handle: Schema.Null,
});
const baselineDiagnostics = Schema.Struct({
  schema: Schema.Literal("voice.routing-diagnostics/v1"),
  draft_id: Schema.String,
  source_id: Schema.String,
  draft_revision: baselinePositive,
  routing_state: Schema.String,
  jobs: Schema.Array(
    Schema.Struct({
      job_id: Schema.String,
      state: Schema.String,
      input_digest: Schema.String,
      manifest: Schema.Record(Schema.String, Schema.Unknown),
      requested_model: Schema.NullOr(Schema.String),
      observed_model: Schema.NullOr(Schema.String),
      requested_effort: Schema.NullOr(Schema.String),
      observed_effort: Schema.NullOr(Schema.String),
      validation_outcome: Schema.NullOr(Schema.String),
      void_reason: Schema.NullOr(Schema.String),
      usage: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
  unavailable: Schema.Array(Schema.String),
});

const draft = {
  id: "capture",
  source_id: "microphone",
  state: "released",
  revision: 2,
  text: "literal transcript",
  transcript_provider: "fixture",
  language: null,
  edited: false,
  created_at: "2026-10-02T00:00:00Z",
  updated_at: "2026-10-02T00:00:00Z",
  due_at: null,
  remaining_ms: null,
  expires_at: "2026-10-03T00:00:00Z",
  command_id: "capture",
  command_status: "completed",
  reason: null,
  server_now: "2026-10-02T00:00:00Z",
} as const;
const delivery = {
  delivery_id: "delivery",
  queue_request_id: "queue-request",
  payload_sha256: "a".repeat(64),
  destination: { backend: "codex", instance: "worker", thread_id: "thread", project_id: null },
};
const association = {
  subject: "prompt:capture",
  workstream_ref: "inferred:voice",
  state: "active",
  revision: 1,
  origin: "classifier",
  job_id: null,
};
const entry = {
  draft,
  queue_delivery_links: { status: "ready", reason: null, deliveries: [delivery] },
  text: "literal transcript",
  text_state: "available",
  text_origin: "draft",
  original_source_text: null,
  command_id: "capture",
  associations: [association],
  workstream_refs: ["native:voice"],
};
const recentList = (entries: readonly unknown[]) => ({
  schema: "voice.recent-prompts/v1",
  server_now: draft.server_now,
  partial: false,
  unavailable: [],
  entries,
});

/** A newer broker or server: new literals in frozen sets, new keys in frozen objects. */
const futureEntry = {
  ...entry,
  draft: {
    ...draft,
    reason: "rate_limited",
    routing_state: "superseded",
    dependencies: [{ draft_id: "prior", revision: 1, kind: "supersedes" }],
    priority: "high",
  },
  queue_delivery_links: {
    status: "ready",
    reason: null,
    deliveries: [
      {
        ...delivery,
        attempt: 2,
        destination: { ...delivery.destination, region: "local" },
      },
    ],
    coverage: "complete",
  },
  text_state: "redacted",
  text_origin: "summary",
  associations: [association, { ...association, origin: "planner" }],
  workstream_refs: ["native:voice", "planned:voice"],
  queue_delivery_omission: "none",
  summary: "future entry field",
};

// Decode as a new client or server would, then encode as the new server sends it.
const throughNewSchema = <S extends Schema.Top>(schema: S) => {
  const decode = Schema.decodeUnknownSync(schema as never);
  const encode = Schema.encodeUnknownSync(schema as never);
  return (wire: unknown): unknown => encode(decode(wire));
};
const recentThroughNew = throughNewSchema(VoiceReviewRecentList);
const sendOptionsThroughNew = throughNewSchema(VoiceReviewSendOptions);
const sendReviewedThroughNew = throughNewSchema(VoiceReviewSendReviewedResult);
const draftListThroughNew = throughNewSchema(VoiceReviewDraftList);
const diagnosticsThroughNew = throughNewSchema(VoiceReviewDiagnostics);
const decodeBaselineRecent = Schema.decodeUnknownSync(baselineRecentList);
const decodeBaselineSendOptions = Schema.decodeUnknownSync(baselineSendOptions);
const decodeBaselineSendReviewed = Schema.decodeUnknownSync(baselineSendReviewedResult);
const decodeBaselineDraftList = Schema.decodeUnknownSync(baselineDraftList);
const decodeBaselineDiagnostics = Schema.decodeUnknownSync(baselineDiagnostics);
const decodeRecent = Schema.decodeUnknownSync(VoiceReviewRecentList);
const encodeRecent = Schema.encodeUnknownSync(VoiceReviewRecentList);
const decodeDraftList = Schema.decodeSync(VoiceReviewDraftList);
const decodeDiagnostics = Schema.decodeUnknownSync(VoiceReviewDiagnostics);
const decodeSendOptions = Schema.decodeUnknownSync(VoiceReviewSendOptions);
const decodeSendReviewed = Schema.decodeSync(VoiceReviewSendReviewedResult);

describe("voice review responses from a newer broker reach released clients", () => {
  it("keeps direct receipts additive beside the released queue link wire", () => {
    const receipt = {
      environmentId: "mini",
      threadId: "dispatcher:one",
      commandId: "native-command",
      messageId: "native-message",
      acceptedSequence: 12,
    };
    const invalid = { ...receipt, failureCategory: "future_category" };
    const encoded = recentThroughNew(
      recentList([
        {
          ...entry,
          queue_delivery_links: { status: "ready", reason: null, deliveries: [delivery] },
          direct_delivery_receipts: [receipt, invalid, { ...receipt, environmentId: " .. " }],
        },
      ]),
    );
    expect(decodeRecent(encoded).entries[0]?.direct_delivery_receipts).toEqual([receipt]);
    expect(decodeBaselineRecent(encoded).entries[0]?.queue_delivery_links?.deliveries).toEqual([
      delivery,
    ]);
  });

  it("degrades a future recent list so the baseline decoder accepts the re-encoded wire", () => {
    const encoded = recentThroughNew(recentList([futureEntry]));
    const baseline = decodeBaselineRecent(encoded);
    const [decoded] = baseline.entries;
    expect(decoded?.draft.reason).toBeNull();
    expect(decoded?.draft.routing_state).toBeUndefined();
    expect(decoded?.draft.dependencies).toEqual(["prior"]);
    expect(decoded?.text_state).toBe("unavailable");
    expect(decoded?.text_origin).toBeNull();
    expect(decoded?.associations).toEqual([association]);
    expect(decoded?.workstream_refs).toEqual(["native:voice"]);
    expect(decoded?.queue_delivery_links).toEqual({
      status: "ready",
      reason: null,
      deliveries: [delivery],
    });
    expect(JSON.stringify(encoded)).not.toMatch(/priority|attempt|region|coverage|summary/);
  });

  it("degrades unreadable future links to an unavailable receipt the baseline accepts", () => {
    const encoded = recentThroughNew(
      recentList([
        { ...entry, queue_delivery_links: { status: "partial", reason: null, deliveries: [] } },
      ]),
    );
    expect(decodeBaselineRecent(encoded).entries[0]?.queue_delivery_links).toEqual({
      status: "unavailable",
      reason: "invalid_receipt",
      deliveries: [],
    });
  });

  it("strips future keys from send options, reviewed-send results, lists and diagnostics", () => {
    const options = {
      schema: "voice.reviewed-send/v1",
      workstream_ids: ["workstream:fixture"],
      can_send_without_workstream: false,
    };
    expect(
      decodeBaselineSendOptions(sendOptionsThroughNew({ ...options, default_workstream: "w" })),
    ).toEqual(options);
    expect(
      decodeBaselineSendReviewed(
        sendReviewedThroughNew({
          draft: futureEntry.draft,
          edit_handle: null,
          receipt: "future",
        }),
      ),
    ).toMatchObject({ draft: { reason: null }, edit_handle: null });
    expect(
      decodeBaselineDraftList(
        draftListThroughNew({
          server_now: draft.server_now,
          drafts: [futureEntry.draft],
          omitted_draft_count: 1,
        }),
      ).drafts,
    ).toHaveLength(1);
    expect(
      decodeBaselineDiagnostics(
        diagnosticsThroughNew({
          schema: "voice.routing-diagnostics/v1",
          draft_id: draft.id,
          source_id: draft.source_id,
          draft_revision: 1,
          current_draft_revision: 2,
          routing_state: "proposed",
          jobs: [],
          unavailable: [],
        }),
      ).draft_revision,
    ).toBe(1);
  });

  it("never re-encodes the decode-only omission fallback", () => {
    const decoded = decodeRecent(recentList([{ ...entry, queue_delivery_omission: "policy" }]));
    expect(decoded.entries[0]?.queue_delivery_omission).toBe("unknown");
    expect(() => encodeRecent(decoded)).toThrow();
  });
});

describe("voice review responses from a released server reach new clients", () => {
  it("decodes baseline wire unchanged, with new fields absent", () => {
    const legacy = recentList([entry, { ...entry, queue_delivery_links: null }]);
    expect(decodeBaselineRecent(legacy)).toEqual(legacy);
    const decoded = decodeRecent(legacy);
    expect(decoded).toEqual(legacy);
    expect(decoded.entries[0]?.queue_delivery_omission).toBeUndefined();

    const list = { server_now: draft.server_now, drafts: [draft] };
    expect(decodeDraftList(list)).toEqual(list);

    const diagnostics = {
      schema: "voice.routing-diagnostics/v1",
      draft_id: draft.id,
      source_id: draft.source_id,
      draft_revision: 1,
      routing_state: "proposed",
      jobs: [],
      unavailable: [],
    };
    expect(decodeDiagnostics(diagnostics)).toEqual(diagnostics);

    const options = {
      schema: "voice.reviewed-send/v1",
      workstream_ids: [],
      can_send_without_workstream: true,
    };
    expect(decodeSendOptions(options)).toEqual(options);
    const result = { draft, edit_handle: null };
    expect(decodeSendReviewed(result)).toEqual(result);
  });
});

// Released clients decode capabilities without the key; ordinary struct decoding strips it.
const { voiceReview: _added, ...baselineCapabilityFields } =
  ExecutionEnvironmentCapabilities.fields;
const decodeBaselineDescriptor = Schema.decodeUnknownSync(
  Schema.Struct({
    ...ExecutionEnvironmentDescriptor.fields,
    capabilities: Schema.Struct(baselineCapabilityFields),
  }),
);
const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

describe("projected diagnostics and the voice review capability reach released clients", () => {
  const projectedJob = {
    job_id: "job-1",
    state: "completed",
    input_digest: "",
    manifest: {},
    requested_model: "model",
    observed_model: "model",
    requested_effort: null,
    observed_effort: null,
    validation_outcome: "accepted",
    void_reason: null,
    usage: { input_tokens: 10, output_tokens: 2 },
  };

  it("decodes a projected diagnostics body under the frozen baseline decoder", () => {
    const projected = {
      schema: "voice.routing-diagnostics/v1",
      draft_id: draft.id,
      source_id: draft.source_id,
      draft_revision: 1,
      current_draft_revision: 1,
      routing_state: "proposed",
      jobs: [
        projectedJob,
        { ...projectedJob, job_id: "job-2", input_digest: "d", manifest: { attempt: 2 } },
      ],
      unavailable: ["jobs", "manifest", "manifest_detail", "usage_detail"],
    };
    const baseline = decodeBaselineDiagnostics(diagnosticsThroughNew(projected));
    expect(baseline.jobs).toEqual(projected.jobs);
    expect(baseline.unavailable).toEqual(projected.unavailable);
  });

  it("decodes a descriptor advertising voiceReview under the baseline capabilities struct", () => {
    const wire = {
      environmentId: "environment-1",
      label: "Local",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.32",
      capabilities: { repositoryIdentity: true, voiceReview: { version: 1 } },
    };
    expect(decodeBaselineDescriptor(wire).capabilities).toEqual({ repositoryIdentity: true });
    expect(decodeDescriptor(wire).capabilities.voiceReview).toEqual({ version: 1 });
  });
});
