import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import { PROVIDER_RETRY_BUDGET_MS } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  CLAUDE_PRE_PROGRESS_CEILING_MS,
  claudeSilenceFailureMessage,
  classifyClaudeSilenceFrame,
  nextClaudeSilenceDeadline,
  retireSilentClaudeQuery,
  offerWithinClaudeBudget,
} from "./claudeSilenceWatch.ts";

const PROMPT_UUID = "00000000-0000-4000-8000-0000000000aa";
const frame = (value: Record<string, unknown>) => value as unknown as SDKMessage;
const classify = (value: Record<string, unknown>, ownPromptStarted = false) =>
  classifyClaudeSilenceFrame({ message: frame(value), promptUuid: PROMPT_UUID, ownPromptStarted });

describe("classifyClaudeSilenceFrame", () => {
  it("treats a request going out as a fresh budget", () => {
    assert.equal(
      classify({ type: "system", subtype: "status", status: "requesting" }),
      "request_sent",
    );
    assert.equal(classify({ type: "command_lifecycle", state: "started" }, true), "request_sent");
  });

  it("does not let frames that only prove the CLI is alive end the watch", () => {
    const routine = [
      { type: "system", subtype: "init" },
      { type: "system", subtype: "hook_started", hook_id: "h" },
      { type: "system", subtype: "hook_progress", hook_id: "h" },
      { type: "system", subtype: "commands_changed" },
      { type: "command_lifecycle", state: "queued", command_uuid: PROMPT_UUID },
      { type: "rate_limit_event" },
      // An ordinary status carries no request: a mode change, an idle report.
      { type: "system", subtype: "status", status: null, permissionMode: "default" },
      { type: "system", subtype: "status", status: null },
    ];
    for (const entry of routine) {
      assert.equal(classify(entry), "pre_progress", JSON.stringify(entry));
    }
  });

  it("does not let the prompt echoed back end the watch", () => {
    const echo = {
      type: "user",
      parent_tool_use_id: null,
      message: { role: "user", content: "hi" },
    };
    assert.equal(classify({ ...echo, isReplay: true, uuid: "other" }), "pre_progress");
    assert.equal(classify({ ...echo, uuid: PROMPT_UUID }), "pre_progress");
  });

  it("ends the watch for real progress", () => {
    const progress = [
      { type: "assistant", parent_tool_use_id: null, message: { content: [] } },
      { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } },
      { type: "result", subtype: "success" },
      // A tool answered, so the turn is working, not waiting.
      {
        type: "user",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t", content: "" }],
        },
        isReplay: true,
      },
      // A user frame that is neither the prompt echo nor a tool result: a steer, a hook notice.
      {
        type: "user",
        parent_tool_use_id: null,
        message: { role: "user", content: "x" },
        uuid: "z",
      },
      // The retry budget owns what follows an API retry.
      { type: "system", subtype: "api_retry", attempt: 1 },
      // A compaction is silent for as long as its summary takes.
      { type: "system", subtype: "status", status: "compacting" },
      { type: "system", subtype: "status", status: null, compact_result: "success" },
      { type: "system", subtype: "task_started", task_id: "forked", spawn_depth: 1 },
    ];
    for (const entry of progress) assert.equal(classify(entry), "progress", JSON.stringify(entry));
  });

  it("ignores frames of subagents and of background tasks from earlier turns", () => {
    const ignored = [
      { type: "assistant", parent_tool_use_id: "toolu_sub", message: { content: [] } },
      { type: "stream_event", parent_tool_use_id: "toolu_sub", event: {} },
      { type: "user", parent_tool_use_id: "toolu_sub", message: { role: "user", content: [] } },
      { type: "system", subtype: "task_progress", task_id: "earlier" },
      { type: "system", subtype: "task_notification", task_id: "earlier", status: "completed" },
      { type: "system", subtype: "task_started", task_id: "nested", spawn_depth: 2 },
    ];
    for (const entry of ignored) assert.equal(classify(entry), "ignored", JSON.stringify(entry));
  });
});

describe("nextClaudeSilenceDeadline", () => {
  it("starts a phase with one whole budget", () => {
    const deadline = nextClaudeSilenceDeadline({ nowMs: 1_000, phaseStartedAtMs: undefined });
    assert.deepEqual(deadline, {
      phaseStartedAtMs: 1_000,
      delayMs: PROVIDER_RETRY_BUDGET_MS,
      ceilingBound: false,
    });
  });

  it("keeps the phase start when the budget restarts, until the ceiling is the nearer deadline", () => {
    const start = 5_000;
    const early = nextClaudeSilenceDeadline({
      nowMs: start + 2 * PROVIDER_RETRY_BUDGET_MS,
      phaseStartedAtMs: start,
    });
    assert.equal(early.phaseStartedAtMs, start);
    assert.equal(early.delayMs, PROVIDER_RETRY_BUDGET_MS);
    assert.isFalse(early.ceilingBound);

    const late = nextClaudeSilenceDeadline({
      nowMs: start + CLAUDE_PRE_PROGRESS_CEILING_MS - 1_000,
      phaseStartedAtMs: start,
    });
    assert.equal(late.delayMs, 1_000);
    assert.isTrue(late.ceilingBound);
  });

  it("fails at once once the ceiling has passed, however the budget was restarted", () => {
    const start = 0;
    const deadline = nextClaudeSilenceDeadline({
      nowMs: start + CLAUDE_PRE_PROGRESS_CEILING_MS + 60_000,
      phaseStartedAtMs: start,
    });
    assert.equal(deadline.delayMs, 0);
    assert.isTrue(deadline.ceilingBound);
  });

  it("names the bound that was reached", () => {
    assert.include(claudeSilenceFailureMessage(false), "sent nothing for 10 minutes");
    assert.include(claudeSilenceFailureMessage(true), "no progress for 30 minutes");
  });
});

describe("offerWithinClaudeBudget", () => {
  it.effect("reports an offer that returns in time as accepted", () =>
    Effect.gen(function* () {
      const abandoned = yield* offerWithinClaudeBudget(Effect.void);
      assert.isFalse(abandoned);
    }),
  );

  it.effect("abandons an offer that never returns once the budget passes", () =>
    Effect.gen(function* () {
      let interrupted = false;
      const fiber = yield* offerWithinClaudeBudget(
        Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(PROVIDER_RETRY_BUDGET_MS - 1);
      assert.isUndefined(fiber.pollUnsafe(), "abandoned before the budget passed");
      yield* TestClock.adjust(1);
      assert.isTrue(yield* Fiber.join(fiber));
      assert.isTrue(interrupted, "the hung offer was left running");
    }),
  );

  it.effect("passes an offer's own failure through", () =>
    Effect.gen(function* () {
      const failure = yield* offerWithinClaudeBudget(Effect.fail("write failed")).pipe(Effect.flip);
      assert.equal(failure, "write failed");
    }),
  );
});

it.effect("requires a clean query retirement with no user Stop or winning completion", () =>
  Effect.gen(function* () {
    const active = Effect.succeed(true);
    const untouched = Effect.succeed(false);
    const retire = (close: Effect.Effect<void, string>, still = active, stopped = untouched) =>
      retireSilentClaudeQuery(close, 10_000, still, stopped, true);
    assert.isTrue((yield* retire(Effect.void))?.confirmedSilence);
    assert.isFalse((yield* retire(Effect.fail("exit unknown")))?.confirmedSilence);
    assert.isFalse((yield* retire(Effect.void, active, active))?.confirmedSilence);
    assert.deepEqual(yield* retire(Effect.void, untouched), {
      stalled: false,
      retired: true,
      stopped: false,
      confirmedSilence: false,
    });
    assert.isFalse(
      (yield* retireSilentClaudeQuery(Effect.void, 10_000, active, untouched, false))
        .confirmedSilence,
    );
    const waiting = yield* retire(Effect.never).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("10 seconds");
    assert.isFalse((yield* Fiber.join(waiting))?.confirmedSilence);
  }),
);
