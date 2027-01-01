import * as Layer from "effect/Layer";
import * as StartRefusalProbe from "../../startRefusal/Probe.ts";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { OrchestrationEffectRequestV2 } from "../../../orchestration-v2/EffectOutboxEnqueue.ts";
import { failedTurnContinuationDelayMs, silenceEffect } from "./policy.ts";
import * as Effect from "effect/Effect";
import type { ProviderEventBuilder } from "../../../../testkit/story/ProviderEvents.ts";
import { assert, it } from "@effect/vitest";
import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";

const decodeRequest = Schema.decodeUnknownSync(OrchestrationEffectRequestV2);
const story = Story.make({ name: "silence-continuation", continueThreadsAfterServerUpdate: false });
const thread = Thread.ref("silence");

function silent(code: string, promptDropped = false): ProviderEventBuilder {
  const failure = Provider.turnFailed(thread, { message: "silent", code });
  return {
    ...failure,
    build: (turn, ctx) =>
      failure.build(turn, ctx).pipe(
        Effect.map((result) => ({
          ...result,
          events: result.events.map((event) =>
            event.type === "turn.terminal"
              ? {
                  ...event,
                  evidenceKind: "local_failure" as const,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                }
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
        assert.equal(failedTurnContinuationDelayMs(child, [parent, child], turnItems), 0);
        assert.isUndefined(failedTurnContinuationDelayMs(child, [child], turnItems));
        assert.isUndefined(
          failedTurnContinuationDelayMs(
            child,
            [{ ...parent, restartContinuationOfRunId: child.id }, child],
            turnItems,
          ),
        );
        assert.isUndefined(
          failedTurnContinuationDelayMs(
            child,
            [parent, child, { ...source, id: RunId.make("later"), ordinal: source.ordinal + 1 }],
            turnItems,
          ),
        );
        const ancestor = { ...source, id: RunId.make("first"), ordinal: parent.ordinal - 1 };
        assert.isUndefined(
          failedTurnContinuationDelayMs(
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

it.effect.each(["claude_request_unanswered", "codex_turn_silent", "codex_silence_stop_confirmed"])(
  "does not replace dropped user input with a generic continuation (%s)",
  (code) =>
    story(
      Story.runningTurn(thread, "new instruction"),
      Story.emit(silent(code, true)),
      Story.reconcile("startup"),
      Story.runs(thread, ["failed"]),
      Story.projection(thread, (p) => {
        assert.isTrue(p.providerTurns.at(-1)?.promptDropped);
        assert.equal(p.messages.filter((message) => message.role === "user").length, 1);
      }),
    ),
);

const pending = silent("codex_silence_stop_confirmed");
const deferredStory = Story.make({
  name: "silence-before-claim",
  deferEffectsAfter: pending,
  continueThreadsAfterServerUpdate: false,
});

it.effect("Stop reaches a failed source before its continuation is claimed", () =>
  deferredStory(
    Story.runningTurn(thread, "stop after failure"),
    Story.emit(pending),
    Story.runs(thread, ["failed"]),
    Story.when(Thread.stop(thread)),
    Story.call(Provider.interruptTurn, { threadId: thread }),
    Story.succeed(Provider.interruptTurn),
    Story.runs(thread, ["failed"]),
  ),
);

it.effect("parent Stop cancels its delegated child's pending continuation", () => {
  const parent = Thread.ref("parent");
  return Story.make({
    name: "silence-parent-stop",
    deferEffectsAfter: pending,
    useProductionThreadManagement: true,
    continueThreadsAfterServerUpdate: false,
  })(
    Story.runningTurn(parent, "coordinate"),
    Story.when(Thread.delegate(parent, "child", { as: thread, completionWake: "settled_only" })),
    Story.turnStarts(thread, /child/),
    Story.emit(pending),
    Story.runs(thread, ["failed"]),
    Story.when(Thread.stop(parent)),
    Story.turnInterrupts(parent),
    Story.call(Provider.interruptTurn, { threadId: thread }),
    Story.succeed(Provider.interruptTurn),
    Story.runs(thread, ["failed"]),
  );
});

it.effect("a newer user message wins before silence dispatch", () =>
  deferredStory(
    Story.runningTurn(thread, "old task"),
    Story.emit(pending),
    Story.runs(thread, ["failed"]),
    Story.when(Thread.send(thread, "new task")),
    Story.turnStarts(thread, "new task"),
    Story.emit(Provider.turnCompleted(thread)),
    Story.runs(thread, ["failed", "completed"]),
    Story.projection(thread, (p) => assert.isUndefined(p.runs[1]?.restartContinuationOfRunId)),
  ),
);

it.effect("startup retains a pending silence effect with restart preference off", () =>
  deferredStory(
    Story.runningTurn(thread, "restart before dispatch"),
    Story.emit(pending),
    Story.runs(thread, ["failed"]),
    Story.reconcile("startup"),
    Story.turnStarts(thread, /Before you repeat/),
    Story.emit(silent("codex_silence_stop_confirmed")),
    Story.runs(thread, ["failed", "failed"]),
  ),
);

it.effect("startup during a continuation preserves the silence cap across mixed ancestry", () =>
  Story.make({ name: "silence-mixed", continueThreadsAfterServerUpdate: true })(
    Story.runningTurn(thread, "restart while running"),
    Story.emit(silent("codex_silence_stop_confirmed")),
    Story.turnStarts(thread, /Before you repeat/),
    Story.reconcile("startup"),
    Story.turnStarts(thread, /Before you repeat/),
    Story.advance("20 minutes"),
    Story.emit(silent("codex_silence_stop_confirmed")),
    Story.runs(thread, ["failed", "cancelled", "failed"]),
    Story.projection(thread, ({ runs }) => {
      assert.equal(runs[1]?.restartContinuationOfRunId, runs[0]?.id);
      assert.equal(runs[2]?.restartContinuationOfRunId, runs[1]?.id);
    }),
  ),
);

it.effect("transient start refusal at enqueue does not discard the durable continuation", () => {
  let open = false;
  let refused = 0;
  return Story.make({
    name: "silence-transient-refusal",
    deferEffectsAfter: pending,
    startRefusalProbeLayer: Layer.succeed(StartRefusalProbe.Probe, {
      check: () =>
        Effect.sync(() => {
          if (!open) refused++;
          return open ? "open" : "closed";
        }),
    }),
  })(
    Story.runningTurn(thread, "request"),
    Story.emit(pending),
    Story.projection(thread, () => {
      assert.equal(refused, 0);
      open = true;
    }),
    Story.advance(1),
    Story.turnStarts(thread, /Before you repeat/),
    Story.emit(Provider.turnCompleted(thread)),
    Story.runs(thread, ["failed", "completed"]),
  );
});

it.effect("a pre-prompt start retry keeps the silence override when restarts are disabled", () =>
  story(
    Story.runningTurn(thread, "retry"),
    Story.emit(silent("codex_silence_stop_confirmed")),
    Story.call(Provider.startTurn, { threadId: thread }),
    Story.fail(
      Provider.startTurn,
      Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
    ),
    Story.runs(thread, ["failed", "failed"]),
    Story.advance("1 minute"),
    Story.turnStarts(thread, /Before you repeat/),
    Story.emit(Provider.turnCompleted(thread)),
    Story.runs(thread, ["failed", "failed", "completed"]),
  ),
);

it.effect("does not repeat a silence continuation when delivery is unknown", () =>
  story(
    Story.runningTurn(thread, "retry"),
    Story.emit(silent("codex_silence_stop_confirmed")),
    Story.call(Provider.startTurn, { threadId: thread, text: /Before you repeat/ }),
    Story.fail(Provider.startTurn, Provider.startError("transport unavailable")),
    Story.runs(thread, ["failed", "failed"]),
    Story.advance("1 day"),
    Story.runs(thread, ["failed", "failed"]),
  ),
);

it.effect("a refusal that still applies at dispatch blocks continuation", () => {
  let checked = false;
  return Story.make({
    name: "silence-dispatch-refusal",
    startRefusalProbeLayer: Layer.succeed(StartRefusalProbe.Probe, {
      check: () =>
        Effect.sync(() => {
          checked = true;
          return "closed";
        }),
    }),
  })(
    Story.runningTurn(thread, "request"),
    Story.emit(silent("codex_silence_stop_confirmed")),
    Story.runs(thread, ["failed"]),
    Story.projection(thread, () => assert.isTrue(checked)),
  );
});

const claude = {
  providers: { claudeAgent: { driver: "claudeAgent" } },
  continueThreadsAfterServerUpdate: false,
} as const;
const outageStory = Story.make({ name: "outage-continuation", ...claude });

/** Claude's own result ended the turn. */
function apiError(
  code: string,
  input: Partial<Parameters<typeof Provider.turnFailed>[1]> = {},
  evidenceKind: "provider_result" | "local_failure" = "provider_result",
): ProviderEventBuilder {
  const failure = Provider.turnFailed(thread, { message: "API Error", code, ...input });
  return {
    ...failure,
    build: (turn, ctx) =>
      failure.build(turn, ctx).pipe(
        Effect.map((result) => ({
          ...result,
          events: result.events.map((event) =>
            event.type === "turn.terminal" ? { ...event, evidenceKind } : event,
          ),
        })),
      ),
  };
}
it.effect("continues after an outage three times with growing waits, then stays stopped", () =>
  outageStory(
    Story.runningTurn(thread, "long work"),
    Story.emit(apiError("api_error_529")),
    Story.advance("59 seconds"),
    Story.runs(thread, ["failed"]),
    Story.advance("1 second"),
    Story.turnStarts(thread, /Before you repeat one that changes state/),
    Story.emit(apiError("api_error_503")),
    Story.advance("4 minutes"),
    Story.runs(thread, ["failed", "failed"]),
    Story.advance("1 minute"),
    Story.turnStarts(thread, /Before you repeat/),
    Story.emit(apiError("api_connection_lost")),
    Story.advance("15 minutes"),
    Story.turnStarts(thread, /Before you repeat/),
    Story.emit(apiError("api_error_529")),
    Story.advance("1 day"),
    Story.runs(thread, ["failed", "failed", "failed", "failed"]),
  ),
);

it.effect("a message during the wait starts at once and replaces the continuation", () =>
  outageStory(
    Story.runningTurn(thread, "long work"),
    Story.emit(apiError("api_error_529")),
    Story.runs(thread, ["failed"]),
    Story.when(Thread.send(thread, "new task")),
    Story.turnStarts(thread, "new task"),
    Story.emit(Provider.turnCompleted(thread)),
    Story.advance("1 hour"),
    Story.runs(thread, ["failed", "completed"]),
  ),
);

it.effect("Stop during the wait keeps the thread stopped", () =>
  outageStory(
    Story.runningTurn(thread, "long work"),
    Story.emit(apiError("api_error_529")),
    Story.runs(thread, ["failed"]),
    Story.when(Thread.stop(thread)),
    Story.advance("1 hour"),
    Story.runs(thread, ["failed"]),
  ),
);

it.effect("a server restart during the wait keeps the continuation", () =>
  outageStory(
    Story.runningTurn(thread, "long work"),
    Story.emit(apiError("api_error_529")),
    Story.runs(thread, ["failed"]),
    Story.reconcile("startup"),
    Story.advance("1 minute"),
    Story.turnStarts(thread, /Before you repeat/),
    Story.emit(Provider.turnCompleted(thread)),
    Story.runs(thread, ["failed", "completed"]),
  ),
);

it.effect.each([
  ["a rejected request", apiError("api_error_400")],
  ["a sign-in failure", apiError("api_error_401")],
  ["an API error without proof of a lost connection", apiError("api_error")],
  ["a usage limit", apiError("api_error_529", { class: "usage_limit" })],
  ["a prompt that was never taken", apiError("api_error_529", { promptDropped: true })],
  ["a failure Claude did not report", apiError("api_error_529", {}, "local_failure")],
] as const)("stays stopped after %s", ([, failure]) =>
  outageStory(
    Story.runningTurn(thread, "long work"),
    Story.emit(failure),
    Story.advance("1 hour"),
    Story.runs(thread, ["failed"]),
  ),
);

it.effect("leaves an outage of another provider to that provider's own recovery", () =>
  story(
    Story.runningTurn(thread, "long work"),
    Story.emit(apiError("api_error_529")),
    Story.advance("1 hour"),
    Story.runs(thread, ["failed"]),
  ),
);
