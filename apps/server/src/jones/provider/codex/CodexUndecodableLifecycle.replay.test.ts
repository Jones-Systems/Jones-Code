import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, type ProviderReplayEntry } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import * as Effect from "effect/Effect";

import { CodexOrchestratorReplayHarness } from "../../../orchestration-v2/Adapters/CodexAdapterV2.testkit.ts";
import { provideDeterministicTestRuntime } from "../../../orchestration-v2/testkit/DeterministicRuntime.ts";
import { readReplayFixtureTranscript as readTranscript } from "../../../orchestration-v2/testkit/ProviderReplayFixtures.ts";
import { runOrchestratorV2ProviderReplayScenario } from "../../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { simpleInput } from "../../../orchestration-v2/testkit/fixtures/simple/input.ts";
import {
  CODEX_MODEL_SELECTION,
  materializeFixtureInput,
} from "../../../orchestration-v2/testkit/fixtures/shared.ts";
import { CODEX_EVENT_UNDECODABLE } from "./CodexUndecodableLifecycle.ts";

type CompletedFrame = {
  method: "turn/completed";
  params: { threadId: string; turn: Record<string, unknown> };
};

/** Replays the recorded simple turn with a `turn/completed` this build's schema rejects. */
const runDriftedCompletion = (fixtureName: string, turn: Record<string, unknown>) =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace(fixtureName);
    const recorded = yield* readTranscript(
      new URL(
        "../../../orchestration-v2/testkit/fixtures/simple/codex_transcript.ndjson",
        import.meta.url,
      ),
    );
    const entries = recorded.entries.map((entry): ProviderReplayEntry => {
      if (entry.type !== "emit_inbound" || entry.label !== "turn/completed") return entry;
      const frame = entry.frame as CompletedFrame;
      return {
        ...entry,
        frame: { ...frame, params: { ...frame.params, turn: { ...frame.params.turn, ...turn } } },
      };
    });
    const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
      materializeReplayTranscriptWorkspace(
        JSON.parse(
          JSON.stringify({ ...recorded, scenario: fixtureName, entries }).replaceAll(
            "Replay fixture: simple",
            `Replay fixture: ${fixtureName}`,
          ),
        ),
        workspace,
      ),
    );
    const materialized = yield* materializeFixtureInput({
      scenario: fixtureName,
      fixtureInput: simpleInput(),
      driver: ProviderDriverKind.make("codex"),
      modelSelection: CODEX_MODEL_SELECTION,
    }).pipe(Effect.provide(IdAllocator.layer));
    const threadId = materialized.projectionThreadIds[0]!;
    const result = yield* runOrchestratorV2ProviderReplayScenario(
      {
        name: fixtureName,
        transcript,
        commands: materialized.commands,
        projectionThreadIds: materialized.projectionThreadIds,
        runtimePolicyOverride: { cwd: workspace },
        steps: materialized.steps,
      },
      CodexOrchestratorReplayHarness,
    );
    return result.projections.get(threadId)!;
  });

const provideReplay = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(IdAllocator.layer),
    provideDeterministicTestRuntime,
    Effect.provide(NodeServices.layer),
  );

const terminalFailure = (projection: Effect.Success<ReturnType<typeof runDriftedCompletion>>) => {
  const item = projection.turnItems.find((candidate) => candidate.type === "error");
  return item?.type === "error" ? item.failure : undefined;
};

const futureItem = { type: "futureCodexItem", id: "future-1", payload: { nested: true } };

it.effect("settles the turn when turn/completed carries an unknown item or error shape", () =>
  Effect.gen(function* () {
    const projection = yield* runDriftedCompletion("codex_undecodable_completion", {
      items: [futureItem],
      status: "failed",
      error: {
        message: "Synthetic Codex failure with a new error shape",
        codexErrorInfo: { futureQuotaExceeded: { resetsAt: 1790295409 } },
      },
    });

    assert.deepEqual(
      projection.runs.map((run) => run.status),
      ["failed"],
    );
    const failure = terminalFailure(projection);
    assert.equal(failure?.message, "Synthetic Codex failure with a new error shape");
    assert.equal(failure?.code, "futureQuotaExceeded");
  }).pipe(provideReplay),
);

it.effect("fails the turn with the mismatch code when turn/completed has an unknown status", () =>
  Effect.gen(function* () {
    const projection = yield* runDriftedCompletion("codex_undecodable_status", {
      status: "suspended",
    });

    assert.deepEqual(
      projection.runs.map((run) => run.status),
      ["failed"],
    );
    const failure = terminalFailure(projection);
    assert.equal(failure?.code, CODEX_EVENT_UNDECODABLE);
    assert.include(failure?.message ?? "", "newer than Jones Code supports");
  }).pipe(provideReplay),
);
