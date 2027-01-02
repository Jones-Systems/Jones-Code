import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { DEFAULT_UNATTENDED_UPDATES } from "@t3tools/contracts/jones/unattendedUpdates";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import {
  continuationLayer,
  seedRunningThread,
} from "../../orchestration-v2/ServerUpdateContinuation.testkit.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { FleetQuietSignals } from "../fleetUpdates/quietSignals.ts";
import { readHostWork } from "../updates/hostWork.ts";
import {
  readLastPersonMessageAt,
  readOvernightAgentCount,
  readOvernightWork,
} from "./agentWork.ts";
import { makeOvernight, overnightState, type Overnight } from "./overnight.ts";

const MINUTE = 60_000;
const projectId = ProjectId.make("project:overnight");

const opens = Date.parse("2027-01-02T01:00:00.000Z");
const laptop: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("fixture-laptop"),
  label: "Laptop",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "1",
  capabilities: { repositoryIdentity: false },
};
const on = { ...DEFAULT_UNATTENDED_UPDATES, enabled: true, timeZone: "UTC" };

describe("overnight state", () => {
  it("is off by default, and unusable without a zone or a real window", () => {
    expect(overnightState(DEFAULT_UNATTENDED_UPDATES, opens)).toEqual({ kind: "off" });
    expect(overnightState({ ...on, timeZone: null }, opens).kind).toBe("unusable");
    expect(overnightState({ ...on, windowEnd: on.windowStart }, opens).kind).toBe("unusable");
  });

  it("opens and closes with the window", () => {
    expect(overnightState(on, opens - 1).kind).toBe("closed");
    expect(overnightState(on, opens).kind).toBe("open");
    expect(overnightState(on, opens + 240 * MINUTE).kind).toBe("closed");
  });
});

/** The overnight rules over real stores on a host nobody uses. */
const withOvernight = <A, E>(
  body: (
    overnight: Overnight,
  ) => Effect.Effect<A, E, SqlClient.SqlClient | ServerSettingsService | StoreServices>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(opens - 7 * 60 * MINUTE);
    const sql = yield* SqlClient.SqlClient;
    const quiet: FleetQuietSignals = {
      lastInputAt: Effect.succeed(0),
      runningTerminals: Effect.succeed(0),
      work: readHostWork.pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.orElseSucceed(() => "unavailable" as const),
      ),
    };
    const overnight = yield* makeOvernight({ quiet, queuesCarryOver: false });
    // The sampler dates the running build first and then saves the setting it read.
    yield* Effect.promise(() =>
      vi.waitFor(async () => expect((await overnight.store.read()).enabled).toBe(true)),
    );
    return yield* body(overnight);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        continuationLayer({ unattendedUpdates: on, continueThreadsAfterServerUpdate: true }),
        ServerConfig.layerTest(process.cwd(), { prefix: "jones-overnight-" }),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(laptop.environmentId),
          getDescriptor: Effect.succeed(laptop),
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
type StoreServices = Layer.Success<ReturnType<typeof continuationLayer>>;

/** Asks every two minutes until the clock reaches `until`, and returns the last answer. */
const decideUntil = (overnight: Overnight, until: number) =>
  Effect.gen(function* () {
    let decision = yield* overnight.decide;
    while ((yield* Clock.currentTimeMillis) < until) {
      yield* TestClock.adjust("2 minutes");
      decision = yield* overnight.decide;
    }
    return decision;
  });

describe("overnight rules on a real host", () => {
  it.effect("lets a resumable agent restart once the count has settled", () =>
    withOvernight((overnight) =>
      Effect.gen(function* () {
        yield* seedRunningThread("overnight", projectId);
        yield* TestClock.setTime(opens - 10 * MINUTE);
        expect(yield* decideUntil(overnight, opens - 2 * MINUTE)).toMatchObject({
          ready: false,
          agents: 1,
          code: "count-not-settled",
        });
        expect(yield* decideUntil(overnight, opens)).toEqual({ ready: true, agents: 1 });
      }),
    ),
  );

  it.effect("records a skip only while its own window is open", () =>
    withOvernight((overnight) =>
      Effect.gen(function* () {
        const skip = { code: "recent-input", reason: "There was input." };
        const saved = Effect.promise(async () => (await overnight.store.read()).window?.skips);
        yield* TestClock.setTime(opens - 1);
        yield* overnight.noteSkip(skip);
        expect(yield* saved).toBeUndefined();
        yield* TestClock.setTime(opens);
        yield* overnight.noteSkip(skip);
        expect(yield* saved).toMatchObject([skip]);
        const settings = yield* ServerSettingsService;
        yield* settings.updateSettings({ unattendedUpdates: { enabled: false } });
        expect(yield* overnight.state).toEqual({ kind: "off" });
      }),
    ),
  );
});

describe("work on this host", () => {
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
});
