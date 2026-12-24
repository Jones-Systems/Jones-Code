// oxlint-disable effecttsgo/node-builtin-import -- The fixture writes the exact bytes the descriptor-checked queue reader consumes: a 0600 file replaced atomically via temp file, fsync and rename.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import type { WorkQueueMetadataSource } from "@t3tools/contracts/jones/workQueueMetadata";

/** Queue samples older than this are stale for any `T3CODE_WORK_QUEUE_METADATA_MAX_AGE_MS` below it. */
export const FIXTURE_STALE_AGE_MS = 3_600_000;

export type QueueMode = "fresh" | "stale" | "corrupt";

export interface FixtureQueueItem {
  readonly requestId: string;
  readonly workstreamId: string;
  readonly threadId: string;
  /** Must equal the delivery's `queue_payload_sha256` for the prompt to read as linked. */
  readonly payloadSha256: string;
  readonly submittedAtMs: number;
  /** Non-null proves Sent: an exact accepted native handoff. */
  readonly handoff: {
    readonly commandId: string;
    readonly messageId: string;
    readonly turnId: string;
  } | null;
}

export const fixtureQueueSource = (environmentRef: string): WorkQueueMetadataSource => ({
  queue_id: "fx-queue",
  host_id: "fx-host",
  environment_ref: environmentRef,
  exporter_instance_id: "fx-exporter",
});

// Mirrors the reader's canonical form: sorted keys, JSON scalars, no whitespace. The reader recomputes
// the token independently, so any drift surfaces as `invalid_artifact` in the anti-rot test.
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  return JSON.stringify(value);
};

export const sha256Hex = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

export const buildQueueArtifact = (input: {
  readonly source: WorkQueueMetadataSource;
  readonly observedAtMs: number;
  readonly items: readonly FixtureQueueItem[];
}) => {
  const unsigned = {
    schema: "codex.t3-work-queue-metadata/v4",
    source: input.source,
    observed_at_ms: input.observedAtMs,
    coverage: "complete",
    authority_effect: "none",
    items: input.items.map((item) => ({
      request_id: item.requestId,
      workstream_id: item.workstreamId,
      canonical_binding: null,
      entry_kind: "ordinary",
      request_kind: "initial",
      lane: "normal",
      queue_state: item.handoff === null ? "queued" : "observed_terminal",
      // A virtual broker clock can run ahead of the sample clock; a submit time may not.
      submitted_at_ms: Math.min(item.submittedAtMs, input.observedAtMs),
      target: {
        host_id: input.source.host_id,
        environment_ref: input.source.environment_ref,
        thread_id: item.threadId,
      },
      dispatch_status: "accepted",
      native_command_status: "accepted",
      finish_line: "not_tracked",
      payload_sha256: item.payloadSha256,
      native_handoff:
        item.handoff === null
          ? null
          : {
              command_id: item.handoff.commandId,
              message_id: item.handoff.messageId,
              command_status: "accepted",
              correlation_status: "exact",
              receipt_sequence: 1,
              turn_id: item.handoff.turnId,
              turn_state: "completed",
              observed_at_ms: input.observedAtMs,
            },
      assignment: null,
    })),
  };
  return { ...unsigned, snapshot_token: sha256Hex(canonicalJson(unsigned)) };
};

/** Serializes a sample for the requested mode; `corrupt` keeps valid JSON with a wrong digest. */
export const serializeQueueArtifact = (
  artifact: ReturnType<typeof buildQueueArtifact>,
  mode: QueueMode,
): string => {
  if (mode !== "corrupt") return JSON.stringify(artifact);
  const flipped = artifact.snapshot_token.startsWith("0") ? "1" : "0";
  return JSON.stringify({
    ...artifact,
    snapshot_token: flipped + artifact.snapshot_token.slice(1),
  });
};

/** Replaces `path` atomically with a 0600, single-link file, as the reader requires. */
export const writeQueueArtifactFile = async (path: string, content: string): Promise<void> => {
  const temp = `${path}.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}.tmp`;
  const handle = await NodeFSP.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await NodeFSP.rename(temp, path);
};
