import { assert, it } from "@effect/vitest";
import { describeBackgroundBlocker } from "./backgroundBlocker.ts";

type Input = Parameters<typeof describeBackgroundBlocker>[0];
const secret = "PRIVATE prompt or command";

const describeWith = (input: {
  readonly tasks?: ReadonlyArray<object>;
  readonly subagents?: ReadonlyArray<object>;
  readonly turnItems?: ReadonlyArray<object>;
}) =>
  describeBackgroundBlocker({
    session: { id: "session:1", providerInstanceId: "claudeAgent" },
    providerThreads: [
      { id: "owner", providerSessionId: "session:1", pendingBackgroundTasks: input.tasks ?? [] },
      {
        id: "other",
        providerSessionId: "session:2",
        pendingBackgroundTasks: [{ taskId: "elsewhere", kind: "command" }],
      },
    ],
    subagents: input.subagents ?? [],
    turnItems: input.turnItems ?? [],
  } as unknown as Input);

const native = { origin: "provider_native", providerThreadId: "owner", prompt: secret };

it("names the tasks and native subagents that hold the session", () => {
  assert.equal(
    describeWith({
      tasks: [{ taskId: "b12", kind: "command", description: secret }],
      subagents: [
        { ...native, id: "node:1", nativeTaskRef: { nativeId: "agent-7" } },
        { ...native, id: "node:2", nativeTaskRef: null, origin: "app_owned" },
        { ...native, id: "node:3", nativeTaskRef: null, providerThreadId: "other" },
      ],
    }),
    "Blocked by session session:1 (claudeAgent): command b12, subagent agent-7.",
  );
});

it("falls back to a running command, then to the session alone", () => {
  assert.equal(
    describeWith({
      turnItems: [
        { id: "item:1", providerThreadId: "owner", input: secret },
        { id: "item:2", providerThreadId: "other", input: secret },
      ],
    }),
    "Blocked by session session:1 (claudeAgent): command item:1.",
  );
  assert.equal(
    describeWith({}),
    "Blocked by session session:1 (claudeAgent). It lists no task, so it may hold a scheduled wakeup or a result it has not delivered.",
  );
});

it("bounds the list and hides an ID that is not a plain identifier", () => {
  const tasks = ["a", "b", secret, "d", "e"].map((taskId) => ({ taskId, kind: "monitor" }));
  assert.equal(
    describeWith({ tasks }),
    "Blocked by session session:1 (claudeAgent): monitor a, monitor b, an unnamed monitor and 2 more.",
  );
});
