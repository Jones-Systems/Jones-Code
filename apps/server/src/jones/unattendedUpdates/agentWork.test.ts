import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  continuationLayer,
  seedRunningThread,
} from "../../orchestration-v2/ServerUpdateContinuation.testkit.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { readHostWork } from "../updates/hostWork.ts";
import {
  readLastPersonMessageAt,
  readOvernightAgentCount,
  readOvernightWork,
} from "./agentWork.ts";

const projectId = ProjectId.make("project:overnight");
const MINUTE = 60_000;
const now = 1_000 * MINUTE;
const at = "2027-01-01T00:00:00.000Z";
const continuing = { continueThreadsAfterServerUpdate: true };

const read = Effect.gen(function* () {
  const settings = yield* (yield* ServerSettingsService).getSettings;
  return yield* readOvernightWork(yield* readHostWork, settings, now);
});

const subagent = Effect.fn(function* (input: {
  readonly id: string;
  readonly threadId: string;
  readonly runId: string;
  readonly origin?: string;
  readonly status?: string;
  readonly childThreadId?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
      updated_at, payload_json
    ) VALUES (
      ${input.id}, ${input.threadId}, ${input.runId}, 'node', 'codex',
      ${input.childThreadId ?? null}, ${input.origin ?? "provider_native"},
      ${input.status ?? "running"}, ${at}, '{}')`;
});

describe("overnight work", () => {
  it.effect("accepts a running turn that restart continuation would resume", () =>
    Effect.gen(function* () {
      yield* seedRunningThread("resumable", projectId);
      expect(yield* read).toMatchObject({
        activeRuns: 1,
        nativeSubagents: 0,
        startingRuns: 0,
        unresumableRuns: 0,
        lastPersonMessageAt: null,
      });
    }).pipe(Effect.provide(continuationLayer(continuing))),
  );

  it.effect("names a running turn whose native conversation is missing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedRunningThread("resumable", projectId);
      const { threadId } = yield* seedRunningThread("lost", projectId);
      yield* sql`UPDATE orchestration_v2_projection_provider_threads
        SET payload_json = json_set(payload_json, '$.nativeThreadRef', json('null'))
        WHERE thread_id = ${threadId}`;
      expect(yield* read).toMatchObject({ activeRuns: 2, unresumableRuns: 1 });
    }).pipe(Effect.provide(continuationLayer(continuing))),
  );

  it.effect("follows the continuation setting of the thread's own project", () =>
    Effect.gen(function* () {
      yield* seedRunningThread("opted-out", projectId);
      expect(yield* read).toMatchObject({ unresumableRuns: 1 });
    }).pipe(Effect.provide(continuationLayer({ continueThreadsAfterServerUpdate: false }))),
  );

  it.effect("counts a run that has no native turn yet", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { runId } = yield* seedRunningThread("starting", projectId);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'starting'
        WHERE run_id = ${runId}`;
      expect(yield* read).toMatchObject({ activeRuns: 1, startingRuns: 1 });
    }).pipe(Effect.provide(continuationLayer(continuing))),
  );

  it.effect("counts each live native subagent once and no finished or separate one", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seedRunningThread("parent", projectId);
      const child = yield* seedRunningThread("child", projectId);
      const done = yield* seedRunningThread("done", projectId);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'
        WHERE run_id = ${done.runId}`;
      const own = { threadId: parent.threadId, runId: parent.runId };
      yield* subagent({ id: "live", ...own });
      yield* subagent({ id: "finished", ...own, status: "completed" });
      // An app-owned delegate runs in its own thread, which is counted as a run.
      yield* subagent({ id: "delegate", ...own, origin: "app_owned" });
      yield* subagent({ id: "has-run", ...own, childThreadId: child.threadId });
      // A row left open by a turn that already ended.
      yield* subagent({ id: "stale", threadId: done.threadId, runId: done.runId });
      const host = yield* readHostWork;
      expect(yield* read).toMatchObject({ activeRuns: 2, nativeSubagents: 1 });
      expect(yield* readOvernightAgentCount(host)).toBe(3);

      // The background roster names the same agents, so the larger list is the count.
      const tasks = JSON.stringify([
        { id: "live", kind: "subagent" },
        { id: "second", kind: "subagent" },
        { id: "shell", kind: "command" },
      ]);
      yield* sql`UPDATE orchestration_v2_projection_provider_threads
        SET payload_json = json_set(payload_json, '$.pendingBackgroundTasks', json(${tasks}))
        WHERE thread_id = ${parent.threadId}`;
      expect(yield* readOvernightAgentCount(host)).toBe(4);
    }).pipe(Effect.provide(continuationLayer(continuing))),
  );
});

describe("latest message from a person", () => {
  const message = Effect.fn(function* (
    threadId: string,
    id: string,
    minutesAgo: number,
    payload: Record<string, unknown> = {},
    role = "user",
  ) {
    const sql = yield* SqlClient.SqlClient;
    const sentAt = DateTime.formatIso(DateTime.makeUnsafe(now - minutesAgo * MINUTE));
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${id}, ${threadId}, NULL, ${role}, 0, ${sentAt}, ${sentAt},
        ${JSON.stringify({ createdBy: "user", creationSource: "web", ...payload })})`;
  });

  it.effect("ignores agents, scheduled tasks, delegated results and the server", () =>
    Effect.gen(function* () {
      const { threadId } = yield* seedRunningThread("messages", projectId);
      const others: ReadonlyArray<readonly [string, Record<string, unknown>, string?]> = [
        ["agent", { createdBy: "agent", creationSource: "mcp" }],
        ["scheduled", { scheduledTaskId: "task" }],
        ["sent-by-thread", { senderThreadId: "thread:other" }],
        ["server", { createdBy: "system", creationSource: "server" }],
        ["assistant", {}, "assistant"],
      ];
      for (const [id, payload, role] of others) yield* message(threadId, id, 1, payload, role);
      expect(yield* readLastPersonMessageAt(now)).toBeNull();
      yield* message(threadId, "phone", 12, { creationSource: "mobile" });
      yield* message(threadId, "desk", 20);
      expect(yield* readLastPersonMessageAt(now)).toBe(now - 12 * MINUTE);
    }).pipe(Effect.provide(continuationLayer(continuing))),
  );

  it.effect("still reports the message that sits exactly on the 30-minute boundary", () =>
    Effect.gen(function* () {
      const { threadId } = yield* seedRunningThread("boundary", projectId);
      yield* message(threadId, "older", 32);
      expect(yield* readLastPersonMessageAt(now)).toBeNull();
      yield* message(threadId, "boundary", 30);
      expect(yield* readLastPersonMessageAt(now)).toBe(now - 30 * MINUTE);
    }).pipe(Effect.provide(continuationLayer(continuing))),
  );
});
