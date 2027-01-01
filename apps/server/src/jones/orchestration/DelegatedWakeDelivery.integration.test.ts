import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ClaudeBackgroundWorkBlocksQueryReplacementError } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";

it.effect(
  "an uncertain steer keeps a visible result across restart until task_status reads it",
  () => {
    const parent = Thread.ref("uncertain-parent");
    const child = Thread.ref("uncertain-child");
    const held = Story.projection(parent, (p) => {
      assert.equal(p.subagents[0]?.result, "SAVED_RESULT");
      assert.equal(p.subagents[0]?.completionDelivery?.state, "claimed");
      assert.lengthOf(
        p.messages.filter((message) => message.delegatedCompletion !== undefined),
        1,
      );
      assert.deepEqual(
        p.turnItems.flatMap((item) =>
          item.type === "system_notice" && item.title === "Delegated result delivery not confirmed"
            ? [item.message]
            : [],
        ),
        ["The delegated task result is saved. The agent can retrieve it with task_status."],
      );
    });
    return Story.make({
      name: "uncertain-result",
      expectedFailedEffects: ["provider-turn.steer"],
    })(
      Story.runningTurn(parent, "delegate a check"),
      Story.when(Thread.delegate(parent, "check", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /check/),
      Story.emit(Provider.assistantMessage(child, "SAVED_RESULT")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: parent, text: /SAVED_RESULT/ }),
      Story.fail(Provider.steerTurn, Provider.steerError("response lost")),
      Story.emit(Provider.turnCompleted(parent)),
      held,
      Story.reconcile("startup"),
      Story.advance("5 minutes"),
      Story.runs(parent, ["completed"]),
      held,
      Story.when(Thread.send(parent, "Read the saved result with task_status")),
      Story.turnStarts(parent, /Read the saved result/),
      Story.when(Thread.acknowledgeDelegated(parent, child)),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.result, "SAVED_RESULT");
        const reader = p.runs[1];
        assert.isDefined(reader);
        assert.deepEqual(p.subagents[0]?.completionDelivery, {
          state: "acknowledged",
          observedByRunId: reader.id,
        });
        assert.isNull(p.runs[0]?.delegatedCompletion?.delivery);
      }),
      Story.reconcile("startup"),
      Story.runs(parent, ["completed", "completed"]),
    );
  },
);

it.effect(
  "an unacknowledged start offers the result once and keeps the claim across restart",
  () => {
    const parent = Thread.ref("uncertain-start-parent");
    const child = Thread.ref("uncertain-start-child");
    const held = Story.projection(parent, (p) => {
      assert.equal(p.subagents[0]?.completionDelivery?.state, "claimed");
      assert.lengthOf(
        p.messages.filter((m) => m.delegatedCompletion !== undefined),
        1,
      );
      assert.lengthOf(
        p.turnItems.filter(
          (i) =>
            i.type === "system_notice" && i.title === "Delegated result delivery not confirmed",
        ),
        1,
      );
    });
    return Story.make({ name: "uncertain-start" })(
      Story.runningTurn(parent, "delegate a check"),
      Story.when(Thread.delegate(parent, "check", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /check/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "SAVED_RESULT")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.startTurn, { threadId: parent, text: /SAVED_RESULT/ }),
      Story.fail(
        Provider.startTurn,
        Provider.startError("ack lost", { refusedBeforePrompt: false }),
      ),
      Story.advance("5 seconds"),
      Story.runs(parent, ["completed", "failed"]),
      held,
      Story.reconcile("startup"),
      Story.advance("5 minutes"),
      Story.runs(parent, ["completed", "failed"]),
      held,
      Story.when(Thread.send(parent, "Check task_status")),
      Story.turnStarts(parent, /Check task_status/),
      Story.when(Thread.acknowledgeDelegated(parent, child)),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "acknowledged");
        assert.equal(p.subagents[0]?.result, "SAVED_RESULT");
      }),
    );
  },
);

it.effect.each([true, false])(
  "a restart continuation needs proof before retrying a missing turn (refused=%s)",
  (refusedBeforePrompt) => {
    const thread = Thread.ref("restart-start");
    return Story.make({ name: "restart-start", continueThreadsAfterServerUpdate: true })(
      Story.runningTurn(thread, "start"),
      Story.reconcile("startup"),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.fail(Provider.startTurn, Provider.startError("start failed", { refusedBeforePrompt })),
      Story.advance("61 seconds"),
      ...(refusedBeforePrompt
        ? [
            Story.turnStarts(thread),
            Story.emit(Provider.turnCompleted(thread)),
            Story.runs(thread, ["cancelled", "failed", "completed"]),
          ]
        : [Story.runs(thread, ["cancelled", "failed"])]),
    );
  },
);

it.effect("an unconfirmed offer of a held result and its sibling repeats neither", () => {
  const parent = Thread.ref("held-parent");
  const child = Thread.ref("held-child");
  const sibling = Thread.ref("held-sibling");
  const refused = [
    Story.call(Provider.startTurn, { threadId: parent, text: /FIRST_RESULT/ }),
    Story.fail(
      Provider.startTurn,
      Provider.startError(new ClaudeBackgroundWorkBlocksQueryReplacementError(), {
        refusedBeforePrompt: true,
      }),
    ),
  ] as const;
  return Story.make({
    name: "held-batch",
    providers: {
      codex: {
        driver: "codex",
        capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
        hasPendingBackgroundWork: Effect.succeed(true),
      },
    },
  })(
    Story.runningTurn(parent, "delegate two checks"),
    Story.when(Thread.delegate(parent, "check", { as: child, completionWake: "always" })),
    Story.turnStarts(child, /check/),
    Story.when(Thread.delegate(parent, "lint", { as: sibling, completionWake: "always" })),
    Story.turnStarts(sibling, /lint/),
    Story.emit(Provider.backgroundTasks(parent, [{ taskId: "build", kind: "command" }])),
    Story.emit(Provider.turnCompleted(parent)),
    Story.emit(Provider.assistantMessage(child, "FIRST_RESULT")),
    Story.emit(Provider.turnCompleted(child)),
    ...refused,
    Story.advance("5 seconds"),
    ...refused,
    Story.advance("30 seconds"),
    ...refused,
    Story.advance("10 minutes"),
    Story.emit(Provider.assistantMessage(sibling, "SECOND_RESULT")),
    Story.emit(Provider.turnCompleted(sibling)),
    Story.call(Provider.startTurn, { threadId: parent, text: /FIRST_RESULT[^]*SECOND_RESULT/ }),
    Story.fail(Provider.startTurn, Provider.startError("lost reply")),
    Story.advance("5 minutes"),
    Story.runs(parent, ["completed", "failed", "failed", "failed", "failed"]),
    Story.projection(parent, (p) => {
      assert.deepEqual(
        p.subagents.map((t) => t.completionDelivery?.state),
        ["claimed", "claimed"],
      );
      assert.lengthOf(
        p.messages.filter((m) => m.delegatedCompletion?.taskIds.length === 2),
        1,
      );
      assert.lengthOf(
        p.turnItems.filter(
          (i) =>
            i.type === "system_notice" && i.title === "Delegated result delivery not confirmed",
        ),
        1,
      );
    }),
  );
});
