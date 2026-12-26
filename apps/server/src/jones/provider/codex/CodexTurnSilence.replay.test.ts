import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderReplayEntry } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import * as Effect from "effect/Effect";

import {
  CodexOrchestratorReplayHarness,
  makeCodexReplayTurn,
} from "../../../orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import type { RuntimePolicyV2Override } from "../../../orchestration-v2/RuntimePolicy.ts";
import type { OrchestratorV2ScenarioStep } from "../../../../testkit/OrchestratorScenario.ts";
import { provideDeterministicTestRuntime } from "../../../../testkit/DeterministicRuntime.ts";
import { readReplayFixtureTranscript as readTranscript } from "../../../../testkit/ProviderReplayFixtures.ts";
import { runOrchestratorV2ProviderReplayScenario } from "../../../../testkit/ProviderReplayHarness.ts";
import { simpleInput } from "../../../../testkit/fixtures/simple/input.ts";
import { toolCallReadOnlyOnRequestInput } from "../../../../testkit/fixtures/tool_call_read_only_on_request/input.ts";
import {
  assertAssistantTextIncludes,
  CODEX_MODEL_SELECTION,
  materializeFixtureInput,
  READ_ONLY_ON_REQUEST_POLICY,
  type OrchestratorFixtureInput,
} from "../../../../testkit/fixtures/shared.ts";
import {
  CODEX_TURN_SILENCE_BUDGET_MS,
  CODEX_TURN_SILENT,
  codexTurnSilenceMessage,
} from "./CodexTurnSilence.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const SILENCE = `${Math.ceil(CODEX_TURN_SILENCE_BUDGET_MS / 60_000) + 1} minutes` as const;
const LONG_QUIET = `${Math.ceil(CODEX_TURN_SILENCE_BUDGET_MS / 60_000) * 3} minutes` as const;

interface ReplayRecipe {
  readonly name: string;
  /** The recorded fixture the turn is replayed from. */
  readonly fixture: "simple" | "tool_call_read_only_on_request";
  readonly input: OrchestratorFixtureInput;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicyOverride?: RuntimePolicyV2Override;
  readonly entries: (
    recorded: ReadonlyArray<ProviderReplayEntry>,
  ) => ReadonlyArray<ProviderReplayEntry>;
  readonly steps: (
    materialized: ReadonlyArray<OrchestratorV2ScenarioStep>,
    run: { readonly threadId: ThreadId; readonly runId: string },
  ) => ReadonlyArray<OrchestratorV2ScenarioStep>;
}

const runRecipe = (recipe: ReplayRecipe) =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace(recipe.name);
    const recorded = yield* readTranscript(
      new URL(
        `../../../../testkit/fixtures/${recipe.fixture}/codex_transcript.ndjson`,
        import.meta.url,
      ),
    );
    const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
      materializeReplayTranscriptWorkspace(
        JSON.parse(
          JSON.stringify({
            ...recorded,
            scenario: recipe.name,
            entries: recipe.entries(recorded.entries),
          }).replaceAll(`Replay fixture: ${recipe.fixture}`, `Replay fixture: ${recipe.name}`),
        ),
        workspace,
      ),
    );
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const materialized = yield* materializeFixtureInput({
      scenario: recipe.name,
      fixtureInput: recipe.input,
      driver: ProviderDriverKind.make("codex"),
      modelSelection: recipe.modelSelection,
    });
    const threadId = materialized.projectionThreadIds[0]!;
    const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
    const result = yield* runOrchestratorV2ProviderReplayScenario(
      {
        name: recipe.name,
        transcript,
        commands: materialized.commands,
        projectionThreadIds: materialized.projectionThreadIds,
        runtimePolicyOverride: { cwd: workspace, ...recipe.runtimePolicyOverride },
        steps: recipe.steps(materialized.steps, { threadId, runId }),
      },
      CodexOrchestratorReplayHarness,
    );
    return result.projections.get(threadId)!;
  });

const provideReplay = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(layerIdAllocatorWithRandom),
    provideDeterministicTestRuntime,
    Effect.provide(NodeServices.layer),
  );

const frameOf = (entry: ProviderReplayEntry) => (entry as { frame?: unknown }).frame;

/** Cuts the recorded `simple` turn off right after Codex acknowledged `turn/start`. */
const endAtAcknowledgement = (
  recorded: ReadonlyArray<ProviderReplayEntry>,
): ReadonlyArray<ProviderReplayEntry> => {
  const ackIndex = recorded.findIndex(
    (entry) => entry.type === "emit_inbound" && entry.label === "turn/start",
  );
  assert.isAbove(ackIndex, 0, "the recording acknowledges turn/start");
  const threadStart = recorded.find(
    (entry) => entry.type === "emit_inbound" && entry.label === "thread/start",
  );
  const threadId = (frameOf(threadStart!) as { result: { thread: { id: string } } }).result.thread
    .id;
  const turnId = (frameOf(recorded[ackIndex]!) as { result: { turn: { id: string } } }).result.turn
    .id;
  const lastRequestId = Math.max(
    ...recorded.flatMap((entry) => {
      const frame = frameOf(entry) as { id?: unknown; method?: unknown } | undefined;
      return entry.type === "expect_outbound" && typeof frame?.id === "number" ? [frame.id] : [];
    }),
  );
  return [
    ...recorded.slice(0, ackIndex + 1),
    ...[1, 2, 3].flatMap((offset): ProviderReplayEntry[] => {
      const id = lastRequestId + offset;
      if (offset === 2)
        return [
          {
            type: "expect_outbound",
            label: "turn/interrupt",
            frame: { id, method: "turn/interrupt", params: { threadId, turnId } },
          },
          { type: "emit_inbound", label: "turn/interrupt", frame: { id, result: {} } },
        ];
      return [
        {
          type: "expect_outbound",
          label: "thread/read",
          frame: { id, method: "thread/read", params: { threadId, includeTurns: false } },
        },
        {
          type: "emit_inbound",
          label: "thread/read",
          frame: { id, error: { code: -32603, message: "unavailable" } },
        },
      ];
    }),
  ];
};

const failureOf = (projection: Effect.Success<ReturnType<typeof runRecipe>>) => {
  const item = projection.turnItems.find((candidate) => candidate.type === "error");
  return item?.type === "error" ? item.failure : undefined;
};

it.effect.each(["failed", "completed", "dropped", "running-command"] as const)(
  "reconciles an acknowledged silent turn as %s",
  (scenario) =>
    Effect.gen(function* () {
      const status = scenario === "completed" ? "completed" : "failed";
      const projection = yield* runRecipe({
        name: `codex_turn_silent_after_ack_${scenario}`,
        fixture: "simple",
        input:
          status === "completed"
            ? { steps: [...simpleInput().steps, ...simpleInput().steps] }
            : simpleInput(),
        modelSelection: CODEX_MODEL_SELECTION,
        entries: (recorded) => {
          const cut = endAtAcknowledgement(recorded);
          if (scenario === "failed") return cut;
          const requestIndex = cut.findIndex(
            (entry) => entry.type === "expect_outbound" && entry.label === "thread/read",
          );
          const { id } = frameOf(cut[requestIndex]!) as { id: number };
          const started = recorded.find(
            (entry) => entry.type === "emit_inbound" && entry.label === "thread/start",
          )!;
          const completed = recorded.find(
            (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed",
          )!;
          const {
            result: { thread },
          } = frameOf(started) as { result: { thread: { id: string } } };
          const {
            params: { turn },
          } = frameOf(completed) as { params: { turn: { id: string; items: { id: string }[] } } };
          const threadId = thread.id;
          const turnId = turn.id;
          const user = recorded.find(
            (entry) => entry.type === "emit_inbound" && entry.label === "item/completed",
          )!;
          const userItem = (frameOf(user) as { params: { item: object } }).params.item;
          const rpc = (
            method: string,
            requestId: number,
            params: object,
            result: object,
          ): ProviderReplayEntry[] => [
            { type: "expect_outbound", label: method, frame: { id: requestId, method, params } },
            { type: "emit_inbound", label: method, frame: { id: requestId, result } },
          ];
          if (scenario !== "completed") {
            const items =
              scenario === "dropped"
                ? []
                : [
                    userItem,
                    {
                      type: "commandExecution",
                      id: "missing-start",
                      command: "synthetic task",
                      cwd: "<workspace>",
                      commandActions: [],
                      status: "inProgress",
                    },
                  ];
            return [
              ...cut.slice(0, -1),
              {
                type: "emit_inbound",
                label: "thread/read",
                frame: { id: id + 2, result: { thread } },
              },
              ...rpc(
                "thread/turns/list",
                id + 3,
                { threadId, cursor: null, limit: 8, sortDirection: "desc", itemsView: "notLoaded" },
                { data: [{ ...turn, status: "interrupted", itemsView: "full", items }] },
              ),
            ];
          }
          const configIndex = recorded.findLastIndex(
            (entry) => entry.type === "expect_outbound" && entry.label === "config/read",
          );
          const second = recorded.slice(configIndex).map((entry) => {
            const frame = frameOf(entry) as { id?: number } | undefined;
            const copy = JSON.parse(
              JSON.stringify(entry)
                .replaceAll(turnId, "second-turn")
                .replaceAll(turn.items[0]!.id, "second-answer"),
            ) as ProviderReplayEntry;
            if (frame?.id === id - 2 || frame?.id === id - 1)
              Object.assign(frameOf(copy) as object, { id: frame.id + 6 });
            return copy;
          });
          return [
            ...cut.slice(0, requestIndex),
            // A raw frame with the correct item id can fail typed decoding.
            {
              type: "emit_inbound",
              label: "item/completed",
              frame: {
                method: "item/completed",
                params: {
                  threadId,
                  turnId,
                  completedAtMs: 1,
                  item: { ...turn.items[0], text: 42 },
                },
              },
            },
            ...rpc("thread/read", id, { threadId, includeTurns: false }, { thread }),
            ...rpc(
              "thread/turns/list",
              id + 1,
              { threadId, cursor: null, limit: 8, sortDirection: "desc", itemsView: "notLoaded" },
              { data: [{ ...turn, itemsView: "summary", items: [] }] },
            ),
            ...rpc(
              "thread/items/list",
              id + 2,
              { threadId, turnId, cursor: null, limit: 8, sortDirection: "asc" },
              { data: [{ turnId, item: userItem }], nextCursor: "page-two" },
            ),
            ...rpc(
              "thread/items/list",
              id + 3,
              { threadId, turnId, cursor: "page-two", limit: 8, sortDirection: "asc" },
              { data: turn.items.map((item) => ({ turnId, item })) },
            ),
            ...second,
          ];
        },
        steps: (materialized, { threadId, runId }) =>
          materialized.flatMap((step, index): OrchestratorV2ScenarioStep[] => {
            if (
              index !==
              materialized.findIndex(
                (candidate) =>
                  candidate.type === "dispatch" && candidate.command.type === "message.dispatch",
              )
            )
              return [step];
            if (step.type !== "dispatch") return [step];
            return [
              { ...step, await: false, key: "run:1" },
              { type: "await_run_steerable", threadId, runId: runId as never },
              { type: "advance_clock", duration: SILENCE },
              { type: "await_run_status", threadId, runId: runId as never, status },
            ];
          }),
      });

      assert.deepEqual(
        projection.runs.map((run) => run.status),
        status === "completed" ? ["completed", "completed"] : [status],
      );
      if (status === "completed") {
        assert.isUndefined(failureOf(projection));
        assertAssistantTextIncludes(projection, "fixture simple ok");
        assert.deepEqual(
          projection.turnItems
            .filter(
              (item) =>
                item.type === "assistant_message" && item.text.includes("fixture simple ok"),
            )
            .map((item) => item.runId),
          projection.runs.map((run) => run.id),
        );
        return;
      }
      const failure = failureOf(projection);
      assert.equal(projection.providerTurns[0]?.promptDropped === true, scenario === "dropped");
      assert.equal(failure?.code, CODEX_TURN_SILENT);
      assert.equal(failure?.message, codexTurnSilenceMessage(CODEX_TURN_SILENCE_BUDGET_MS));
    }).pipe(provideReplay),
);

it.effect("keeps a turn alive through a long quiet wait for the user's approval", () =>
  Effect.gen(function* () {
    const projection = yield* runRecipe({
      name: "codex_turn_silence_pending_approval",
      fixture: "tool_call_read_only_on_request",
      input: toolCallReadOnlyOnRequestInput(),
      modelSelection: { ...CODEX_MODEL_SELECTION, model: "gpt-6-sol" },
      runtimePolicyOverride: READ_ONLY_ON_REQUEST_POLICY,
      entries: (recorded) => recorded,
      steps: (materialized, { threadId, runId }) => {
        const answerAt = materialized.findIndex(
          (step) => step.type === "respond_to_next_runtime_request",
        );
        assert.isAtLeast(answerAt, 0, "the fixture answers an approval");
        return [
          ...materialized.slice(0, answerAt),
          // Nobody answers the pending approval for a while, and Codex says nothing meanwhile.
          {
            type: "await_run_turn_item",
            threadId,
            runId: runId as never,
            itemType: "approval_request",
          },
          { type: "advance_clock", duration: LONG_QUIET },
          ...materialized.slice(answerAt),
        ];
      },
    });

    assert.deepEqual(
      projection.runs.map((run) => run.status),
      ["completed"],
    );
    assert.isUndefined(failureOf(projection));
  }).pipe(provideReplay),
);

it.effect("settles user Stop from the only interrupted notification before the watchdog ACK", () =>
  Effect.gen(function* () {
    const projection = yield* runRecipe({
      name: "codex_silence_stop_before_ack",
      fixture: "simple",
      input: { steps: [...simpleInput().steps, { type: "interrupt", targetRunIndex: 1 }] },
      modelSelection: CODEX_MODEL_SELECTION,
      entries: (recorded) => {
        const cut = endAtAcknowledgement(recorded);
        const interruptIndex = cut.findIndex(
          (entry) => entry.type === "expect_outbound" && entry.label === "turn/interrupt",
        );
        const {
          params: { threadId, turnId },
        } = frameOf(cut[interruptIndex]!) as { params: { threadId: string; turnId: string } };
        return [
          ...cut.slice(0, interruptIndex + 1),
          {
            type: "emit_inbound",
            label: "turn/completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId,
                turn: makeCodexReplayTurn({ id: turnId, status: "interrupted" }),
              },
            },
          },
          { ...cut[interruptIndex + 1]!, label: "watchdog-ack" },
        ];
      },
      steps: (steps) => {
        const stop = steps.findIndex(
          (step) => step.type === "dispatch" && step.command.type === "run.interrupt",
        );
        return [
          ...steps.slice(0, stop),
          { type: "advance_clock", duration: CODEX_TURN_SILENCE_BUDGET_MS + 1 },
          ...steps.slice(stop),
          { type: "release_replay_gate", label: "watchdog-ack" },
        ];
      },
    });
    assert.deepEqual(
      projection.runs.map((run) => run.status),
      ["interrupted"],
    );
    assert.isUndefined(failureOf(projection));
  }).pipe(provideReplay),
);
