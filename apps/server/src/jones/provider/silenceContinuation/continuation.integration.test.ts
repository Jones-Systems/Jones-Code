import { RunId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { OrchestrationEffectRequestV2 } from "../../../orchestration-v2/EffectOutboxEnqueue.ts";
import { silenceBudgetAvailable, silenceEffect } from "./policy.ts";
import * as Effect from "effect/Effect";
import type { ProviderEventBuilder } from "../../../orchestration-v2/story/ProviderEvents.ts";
import { assert, it } from "@effect/vitest";
import { Provider, Story, Thread } from "../../../orchestration-v2/story/Story.ts";

const decodeRequest = Schema.decodeUnknownSync(OrchestrationEffectRequestV2);
const story = Story.make({ name: "silence-continuation", continueThreadsAfterServerUpdate: false });
const thread = Thread.ref("silence");

function silent(code: string): ProviderEventBuilder {
  const failure = Provider.turnFailed(thread, { message: "silent", code });
  return {
    ...failure,
    build: (turn, ctx) =>
      failure.build(turn, ctx).pipe(
        Effect.map((result) => ({
          ...result,
          events: result.events.map((event) =>
            event.type === "turn.terminal"
              ? { ...event, evidenceKind: "local_failure" as const }
              : event,
          ),
        })),
      ),
  };
}

it.effect.each([
  "codex_silence_stop_confirmed",
  "claude_silence_stop_confirmed",
  "acp_silence_stop_confirmed",
])("continues %s once with the safe prompt and recorded ancestry", (code) =>
  story(
    Story.runningTurn(thread, "fix it"),
    Story.emit(silent(code)),
    Story.turnStarts(thread, /Before you repeat one that changes state/),
    Story.advance("20 minutes"),
    Story.emit(silent(code)),
    Story.runs(thread, ["failed", "failed"]),
    Story.projection(thread, (p) => {
      assert.equal(p.runs[1]!.restartContinuationOfRunId, p.runs[0]!.id);
    }),
  ),
);

it.effect.each(["codex_turn_silent", "claude_request_unanswered", "acp_prompt_silent"])(
  "does not resume an unconfirmed or historical %s",
  (code) =>
    story(
      Story.runningTurn(thread, "fix it"),
      Story.emit(silent(code)),
      Story.reconcile("startup"),
      Story.runs(thread, ["failed"]),
    ),
);

it.effect("a provider error with the same code is not local stop proof", () =>
  story(
    Story.runningTurn(thread, "fix it"),
    Story.emit(
      Provider.turnFailed(thread, { message: "error", code: "codex_silence_stop_confirmed" }),
    ),
    Story.runs(thread, ["failed"]),
  ),
);

it.effect("keeps a pending approval in the user's hands", () =>
  story(
    Story.runningTurn(thread, "fix it"),
    Story.emit(Provider.approvalRequest(thread, { id: "review" })),
    Story.emit(silent("codex_silence_stop_confirmed")),
    Story.runs(thread, ["failed"]),
  ),
);

it.effect.each(["live", "message"] as const)(
  "does not resume over an unanswered %s question",
  (responseMode) =>
    story(
      Story.runningTurn(thread, "fix it"),
      Story.emit(Provider.userInputRequest(thread, { id: "question", responseMode })),
      Story.emit(silent("codex_silence_stop_confirmed")),
      Story.runs(thread, ["failed"]),
    ),
);

it.effect("leaves an unanswered secret request alone", () =>
  story(
    Story.runningTurn(thread, "fix it"),
    Story.emit(
      Provider.turnItem(thread, {
        id: "secret",
        type: "secret_request",
        status: "pending",
        label: "Synthetic",
        reason: "test",
        secretStatus: "pending",
      }),
    ),
    Story.emit(silent("claude_silence_stop_confirmed")),
    Story.runs(thread, ["failed"]),
  ),
);

it.effect(
  "rejects incomplete, cyclic, newer and previously continued histories even after pruning the outbox",
  () =>
    story(
      Story.runningTurn(thread, "fixture"),
      Story.emit(
        Provider.turnFailed(thread, { message: "silent", code: "codex_silence_stop_confirmed" }),
      ),
      Story.projection(thread, ({ runs, turnItems }) => {
        const source = runs[0]!;
        const error = turnItems.find((item) => item.type === "error")!;
        const parent = {
          ...source,
          id: RunId.make("earlier"),
          ordinal: source.ordinal - 1,
          status: "cancelled" as const,
        };
        const child = { ...source, restartContinuationOfRunId: parent.id };
        assert.isTrue(silenceBudgetAvailable(child, [parent, child], turnItems));
        assert.isFalse(silenceBudgetAvailable(child, [child], turnItems));
        assert.isFalse(
          silenceBudgetAvailable(
            child,
            [{ ...parent, restartContinuationOfRunId: child.id }, child],
            turnItems,
          ),
        );
        assert.isFalse(
          silenceBudgetAvailable(
            child,
            [parent, child, { ...source, id: RunId.make("later"), ordinal: source.ordinal + 1 }],
            turnItems,
          ),
        );
        const ancestor = { ...source, id: RunId.make("first"), ordinal: parent.ordinal - 1 };
        assert.isFalse(
          silenceBudgetAvailable(
            child,
            [ancestor, { ...parent, restartContinuationOfRunId: ancestor.id }, child],
            [...turnItems, { ...error, runId: ancestor.id }],
          ),
        );
        const intent = silenceEffect(source);
        assert.equal(intent.id, `effect:restart-continuation:${source.id}`);
        assert.deepEqual(decodeRequest(intent.request), {
          type: "provider-runtime.continue",
          sourceRunId: source.id,
          continueWithoutPreference: true,
        });
      }),
    ),
);

it.effect("holds a delegated result until the continued child finishes", () => {
  const parent = Thread.ref("parent");
  return story(
    Story.runningTurn(parent, "coordinate"),
    Story.when(Thread.delegate(parent, "child", { as: thread, completionWake: "settled_only" })),
    Story.turnStarts(thread, /child/),
    Story.emit(silent("codex_silence_stop_confirmed")),
    Story.turnStarts(thread, /Before you repeat/),
    Story.projection(parent, (p) => {
      assert.isNull(p.subagents[0]!.result);
    }),
    Story.emit(Provider.turnCompleted(thread)),
    Story.runs(thread, ["failed", "completed"]),
  );
});

it.effect("respects Stop even if a confirmed failure settles the run", () =>
  story(
    Story.runningTurn(thread, "stop me"),
    Story.when(Thread.stop(thread)),
    Story.call(Provider.interruptTurn, { threadId: thread }),
    Story.succeed(Provider.interruptTurn),
    Story.emit(silent("codex_silence_stop_confirmed")),
    Story.runs(thread, ["failed"]),
  ),
);
