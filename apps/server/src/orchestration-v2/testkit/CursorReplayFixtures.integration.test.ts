import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe, it } from "@effect/vitest";

import {
  CursorOrchestratorReplayHarness,
  CursorReplayFrameMismatchError,
  layer as cursorReplayLayer,
  makeCursorAgentSdkReplayRunner,
  type CursorAgentSdkReplayTranscript,
} from "../Adapters/CursorAdapterV2.testkit.ts";
import { messageRestartInput } from "./fixtures/message_steering/input.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  runReplayFixture,
} from "./ProviderReplayFixtures.ts";

type CursorReplayFrame = CursorAgentSdk.CursorAgentSdkProtocolLogEvent["payload"];

function withCursorRetirementBoundaries(
  transcript: ProviderReplayTranscript,
): ProviderReplayTranscript {
  let open: Extract<CursorReplayFrame, { readonly type: "agent.open" }> | undefined;
  let agentId: string | undefined;
  let cancelledRunId: string | undefined;
  return {
    ...transcript,
    entries: transcript.entries.flatMap<ProviderReplayEntry>((entry, index) => {
      if (entry.type === "runtime_exit") return [entry];
      const frame = entry.frame as CursorReplayFrame;
      if (entry.type === "expect_outbound" && frame.type === "agent.open") open = frame;
      if (entry.type === "emit_inbound" && frame.type === "agent.opened") agentId = frame.agentId;
      if (entry.type === "expect_outbound" && frame.type === "run.cancel") {
        cancelledRunId = frame.runId;
      }
      const next = transcript.entries[index + 1];
      if (
        entry.type !== "emit_inbound" ||
        frame.type !== "run.completed" ||
        frame.result.status !== "cancelled" ||
        next?.type !== "expect_outbound" ||
        (next.frame as CursorReplayFrame).type !== "run.start"
      ) {
        return [entry];
      }
      assert.equal(frame.result.id, cancelledRunId);
      assert.isDefined(open);
      assert.isDefined(agentId);
      // Older recordings reused the agent after cancel. Require the captured close/resume
      // boundary now, retaining every recorded frame and its native completion witness.
      return [
        entry,
        {
          type: "expect_outbound",
          label: "retirement.agent.close",
          frame: { type: "agent.close", agentId },
        },
        {
          type: "expect_outbound",
          label: "retirement.agent.resume",
          frame: { type: "agent.open", operation: "resume", agentId, options: open.options },
        },
        {
          type: "emit_inbound",
          label: "retirement.agent.resumed",
          frame: { type: "agent.opened", agentId },
        },
      ];
    }),
  };
}

function cancellationTranscript(): CursorAgentSdkReplayTranscript {
  return {
    provider: CursorAgentSdk.CURSOR_PROVIDER,
    protocol: CursorAgentSdk.CURSOR_AGENT_SDK_PROTOCOL,
    version: "1",
    scenario: "cancelled-wait-caller",
    entries: [
      { type: "expect_outbound", frame: { type: "agent.open", operation: "create", options: {} } },
      { type: "emit_inbound", frame: { type: "agent.opened", agentId: "agent-replay" } },
      { type: "expect_outbound", frame: { type: "run.start", message: "work", options: {} } },
      {
        type: "emit_inbound",
        frame: { type: "run.started", agentId: "agent-replay", runId: "run-replay" },
      },
      {
        type: "emit_inbound",
        frame: {
          type: "interaction.update",
          runId: "run-replay",
          update: { type: "thinking-delta", text: "working" },
        },
      },
      { type: "expect_outbound", frame: { type: "run.cancel", runId: "run-replay" } },
      {
        type: "emit_inbound",
        frame: {
          type: "run.completed",
          result: {
            id: "run-replay",
            requestId: "request-replay",
            status: "cancelled",
            model: { id: "composer-2.5" },
            durationMs: 1,
          },
        },
      },
      { type: "expect_outbound", frame: { type: "agent.close", agentId: "agent-replay" } },
    ],
  };
}

describe("Cursor replay fixtures", () => {
  itRunsReplayFixtures("cursor", (input) =>
    runReplayFixture({ ...input, harness: CursorOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );

  const cursorSteeringProvider = findReplayFixture("message_steering")?.providers.find(
    (provider) => provider.driver === "cursor",
  );
  if (cursorSteeringProvider !== undefined) {
    it.effect("executes explicit Cursor restart_active through the recorded SDK boundary", () =>
      runReplayFixture({
        fixtureName: "message_steering",
        buildInput: messageRestartInput,
        driver: {
          ...cursorSteeringProvider,
          transcriptFile: new URL(
            "./fixtures/message_steering/cursor_restart_transcript.ndjson",
            import.meta.url,
          ),
        },
        harness: CursorOrchestratorReplayHarness,
      }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
    );
  }
});
