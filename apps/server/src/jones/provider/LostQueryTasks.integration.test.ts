import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { ProviderEventBuilder } from "../../../testkit/story/ProviderEvents.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import { lostQueryTasks } from "./LostQueryTasks.ts";

const command = (taskId: string) => ({ taskId, kind: "command", awaited: true }) as const;

it.effect.each([
  "restart",
  "Stop",
  "Stop after follow-up",
  "two lost",
  "one still running",
] as const)("the lost query hands its wait to the continuation before dispatch: %s", (scenario) => {
  const parent = Thread.ref("waiting-parent");
  const child = Thread.ref("query-child");
  const later = scenario === "Stop after follow-up";
  const taskIndex = later ? 1 : 0;
  const lost = scenario === "two lost" ? [command("build"), command("lint")] : [command("build")];
  const live = scenario === "one still running" ? [command("tests")] : [];
  const loss: ProviderEventBuilder = {
    _tag: "ProviderEventBuilder",
    label: "query process lost its commands",
    threadId: child,
    build: (turn) =>
      Effect.succeed({
        events: [
          {
            type: "background_work.lost",
            driver: turn.driver,
            threadId: turn.threadId,
            providerThreadId: turn.providerThreadId,
            tasks: lost,
          },
        ],
        ingested: (event) => event.type === "run.background-work-cancelled",
      }),
  };
  return Story.make({
    name: "lost-query",
    deferEffectsAfter: loss,
    continueThreadsAfterServerUpdate: true,
    useProductionThreadManagement: true,
  })(
    Story.runningTurn(parent, "coordinate"),
    Story.when(Thread.delegate(parent, "build", { as: child, completionWake: "always" })),
    Story.turnStarts(child, /build/),
    Story.emit(Provider.turnCompleted(parent)),
    ...(later
      ? [
          Story.emit(Provider.assistantMessage(child, "READY")),
          Story.emit(Provider.turnCompleted(child)),
          Story.turnStarts(parent, /READY/),
          Story.emit(Provider.turnCompleted(parent)),
          Story.when(Thread.send(child, "build and wait")),
          Story.turnStarts(child, "build and wait"),
        ]
      : []),
    Story.emit(Provider.backgroundTasks(child, [...lost, ...live])),
    Story.emit(Provider.assistantMessage(child, "INTERIM")),
    Story.emit(Provider.turnCompleted(child)),
    ...(later
      ? [
          Story.when(Thread.send(child, "one more note")),
          Story.turnStarts(child, "one more note"),
          Story.emit(Provider.assistantMessage(child, "NOTED")),
          Story.emit(Provider.turnCompleted(child)),
          Story.turnStarts(parent, /NOTED/),
          Story.emit(Provider.turnCompleted(parent)),
        ]
      : []),
    Story.emit(loss),
    // This is the first observable commit, with the continuation still unclaimed.
    Story.events(child, (events) => {
      const note = events.findIndex((event) => event.type === "run.background-work-cancelled");
      assert.isAtLeast(note, 0);
      const roster = events[note + 1];
      assert.equal(roster?.type, "provider-thread.updated");
    }),
    Story.projection(child, (p) => {
      assert.deepEqual(
        p.runs.at(-1)?.restartCancelledBackgroundWork?.map((work) => work.id),
        lost.map((t) => t.taskId),
      );
      assert.deepEqual(
        p.providerThreads.flatMap(
          (t) => t.pendingBackgroundTasks?.map((task) => task.taskId) ?? [],
        ),
        live.map((t) => t.taskId),
      );
      assert.lengthOf(p.runs, later ? 3 : 1);
    }),
    Story.projection(parent, (p) => assert.isNull(p.subagents[taskIndex]?.result)),
    ...(scenario === "Stop" || later
      ? [
          Story.when(Thread.stop(parent)),
          Story.call(Provider.interruptTurn, { threadId: parent }),
          Story.succeed(Provider.interruptTurn),
          Story.reconcile("startup"),
          Story.runs(child, later ? ["completed", "completed", "completed"] : ["completed"]),
          Story.runs(parent, later ? ["completed", "completed", "completed"] : ["completed"]),
          Story.projection(parent, (p) => {
            assert.equal(p.subagents[taskIndex]?.status, "interrupted");
            assert.equal(
              p.subagents[taskIndex]?.result,
              "Child task interrupted before its lost background work could resume.",
            );
            assert.equal(p.subagents[taskIndex]?.completionDelivery?.state, "disposed");
          }),
        ]
      : [
          scenario === "restart" ? Story.reconcile("startup") : Story.advance("1 second"),
          Story.turnStarts(child, scenario === "two lost" ? /build[\s\S]*lint/ : /build/),
          Story.projection(parent, (p) => assert.isNull(p.subagents[taskIndex]?.result)),
          ...(live.length ? [Story.emit(Provider.backgroundTasks(child, []))] : []),
          Story.emit(Provider.assistantMessage(child, "FINAL")),
          Story.emit(Provider.turnCompleted(child)),
          Story.turnStarts(parent, /FINAL/),
          Story.emit(Provider.turnCompleted(parent)),
          Story.runs(parent, ["completed", "completed"]),
          Story.projection(parent, (p) => assert.equal(p.subagents[taskIndex]?.result, "FINAL")),
        ]),
    Story.events(parent, (events) => {
      assert.isFalse(
        events.some(
          (event) => event.type === "subagent.updated" && event.payload.result === "INTERIM",
        ),
      );
    }),
  );
});

it("keeps a replacement command with the same task ID", () => {
  const previous = { ...command("job"), nativeItemId: "old" };
  const replacement = { ...command("job"), nativeItemId: "new" };
  const { lostTasks, capturedTasks } = lostQueryTasks([replacement], [previous]);
  assert.deepEqual(lostTasks, []);
  assert.equal(capturedTasks.size, 0);
});
