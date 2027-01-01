/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Junction fixtures work without symlink privileges on Windows.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import { vi } from "vite-plus/test";

import { profileCommand } from "../jones/sidebarProfiles/cli.ts";
import { ThreadMessageHeldError } from "../jones/cli/heldMessage.ts";
import { routingCommand } from "../jones/cli/accountRouting.ts";
import * as McpBridge from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  launchModelSelection,
  readLatestMessages,
  resolveProject,
  threadCommand,
  ThreadToolSessionConnector,
  type ThreadTools,
  waitForRun,
} from "./thread.ts";
import { workstreamCommand } from "./workstream.ts";

const authCalls = vi.hoisted(() => {
  const issued: Array<unknown> = [];
  const revoked: Array<string> = [];
  return { issued, revoked };
});

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: (input) =>
        Effect.map(DateTime.now, (expiresAt) => {
          authCalls.issued.push(input);
          return {
            sessionId: AuthSessionId.make("test-session"),
            token: "synthetic-token",
            expiresAt,
          };
        }),
      revokeSession: (sessionId) =>
        Effect.sync(() => {
          authCalls.revoked.push(sessionId);
          return true;
        }),
    }),
  };
});
// Jones: these cases spy on McpBridge, so their connector looks the bridge up at each call.
const spiedToolSession: typeof McpBridge.mcpToolSession = (...args) =>
  McpBridge.mcpToolSession(...args);
const provideToolSession = (call: McpBridge.McpToolSession["call"]) =>
  Effect.provideService(ThreadToolSessionConnector, () => Effect.succeed({ call }));

const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");

const listKeepsDelegatedThreads = (knowsFilter: boolean, expectedCalls: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const item = (id: string) => ({
      threadId: id,
      projectId,
      title: id,
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const root = item("root");
    const delegated = {
      ...item("delegated"),
      delegatedFrom: { environmentId: "env-1", threadId: "remote", title: "Remote" },
    };
    const subagent = { ...item("child"), parentThreadId: "root", relationshipToParent: "subagent" };
    let calls = 0;
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, args) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list") {
          calls += 1;
          if (!knowsFilter && "excludeLocalSubagents" in args)
            return Effect.succeed({
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Invalid parameters for tool 't3_thread_list': Unknown argument "excludeLocalSubagents". Accepted arguments: projectId, includeSubagents, cursor, limit.`,
                },
              ],
            });
          const all = args.includeSubagents
            ? args.excludeLocalSubagents === true
              ? [root, delegated]
              : [root, subagent, delegated]
            : [root];
          const cursor = Number(args.cursor);
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: all.slice(cursor, cursor + 2),
              nextCursor: cursor + 2 < all.length ? cursor + 2 : null,
              total: all.length,
            },
          });
        }
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      threadId: string;
    }>;
    assert.deepStrictEqual(
      listed.map((entry) => entry.threadId),
      ["root", "delegated"],
    );
    assert.equal(calls, expectedCalls);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

it.effect("list skips pages of local subagents and keeps delegated threads", () =>
  listKeepsDelegatedThreads(true, 1),
);

it.effect("list asks once more without the filter when an older server refuses it", () =>
  listKeepsDelegatedThreads(false, 3),
);

it.effect("list --json lists every pull request linked to a thread, not the 5-entry preview", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-prs-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const numbers = [1, 2, 3, 4, 5, 6, 7, 8];
    const entry = (number: number) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source: "agent",
      state: "open",
      watching: false,
      watchStartedAt: null,
    });
    // The server previews at most 5 open pull requests in thread results.
    const thread = {
      threadId: "thread-1",
      projectId,
      title: "Stack",
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      pullRequests: numbers.slice(0, 5).map(entry),
      pullRequestCount: numbers.length,
      openPullRequestCount: numbers.length,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [thread],
              nextCursor: null,
              total: 1,
            },
          });
        if (tool === "list_thread_pull_requests")
          return Effect.succeed({
            structuredContent: {
              pullRequests: numbers.map(entry),
              chains: [],
              nextCursor: null,
              total: numbers.length,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      pullRequests?: Array<{ number: number }>;
    }>;
    assert.deepStrictEqual(
      (listed[0]?.pullRequests ?? []).map((pr) => pr.number).toSorted((a, b) => a - b),
      numbers,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list shows that a thread is waiting for an answer, not only that it is running", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const asking = {
      threadId: "asking",
      projectId,
      title: "Free disk space",
      createdBy: "user",
      creationSource: "mcp",
      status: "running",
      latestRunId: "run-1",
      providerInstanceId: "claudeAgent",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 1,
      waitingForInput: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [asking],
              nextCursor: null,
              total: 1,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const line = String(
      (yield* TestConsole.logLines).find((entry) => String(entry).startsWith("asking")),
    );
    assert.match(line, /input|answer|question/i);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("send answers the question a thread waits on instead of queuing behind it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-send-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
    let requestIds = ["request-1"];
    let questions: ReadonlyArray<Record<string, unknown>> = [];
    const withSession = provideToolSession((tool, args) => {
      calls.push({ tool, args });
      if (tool === "t3_thread_send") {
        return Effect.succeed({
          structuredContent: {
            threadId,
            messageId: "message-1",
            runId,
            status: "queued",
            delivery: "queued",
          },
        });
      }
      if (tool !== "t3_pending_request") return Effect.die(`unexpected ${tool} call`);
      const action = (args as { readonly action: string }).action;
      return Effect.succeed({
        structuredContent:
          action === "list"
            ? { requestIds }
            : action === "read"
              ? { requestId: "request-1", questions }
              : { sequence: 7 },
      });
    });
    const send = (message: string, ...flags: ReadonlyArray<string>) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        threadId,
        message,
        "--base-dir",
        baseDir,
        ...flags,
      ]).pipe(withSession);
    const fixed = {
      id: "color",
      allowCustomAnswer: false,
      options: [
        { label: "Blue", value: "blue" },
        { label: '" blue "', value: " blue " },
      ],
    };
    for (const { question, message, answer } of [
      { question: { id: "color", options: [] }, message: " blue ", answer: " blue " },
      { question: fixed, message: "Blue", answer: "blue" },
      { question: { ...fixed, allowCustomAnswer: true }, message: "Blue", answer: "blue" },
      // Provider values that differ only in whitespace stay distinct.
      { question: fixed, message: " blue ", answer: " blue " },
      { question: { ...fixed, multiSelect: true }, message: "blue", answer: ["blue"] },
      {
        question: { ...fixed, multiSelect: true, allowCustomAnswer: true },
        message: "Blue",
        answer: ["blue"],
      },
    ]) {
      questions = [question];
      yield* send(message);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "respond",
        threadId,
        requestId: "request-1",
        answers: { color: answer },
      });
    }
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Answered.");

    const unanswered = `Thread ${threadId} is waiting on a question this message does not answer. Answer it in T3 Code.`;
    for (const { pending, message, detail } of [
      {
        pending: [
          { id: "color", options: [] },
          { id: "size", options: [] },
        ],
        message: "blue",
        detail: `Thread ${threadId} is waiting on 2 questions. Answer them in T3 Code.`,
      },
      { pending: [fixed], message: "red", detail: unanswered },
      { pending: [fixed], message: "blue ", detail: unanswered },
      {
        pending: [{ ...fixed, multiSelect: true, minSelections: 2 }],
        message: "blue",
        detail: unanswered,
      },
      {
        pending: [{ ...fixed, multiSelect: true, minSelections: 2, allowCustomAnswer: true }],
        message: "blue",
        detail: unanswered,
      },
    ]) {
      questions = pending;
      const error = yield* Effect.flip(send(message));
      assert.strictEqual(error.message, detail);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "read",
        threadId,
        requestId: "request-1",
      });
    }

    // An answer would continue the session --fresh asks to leave.
    questions = [{ id: "color", options: [] }];
    const refused = yield* Effect.flip(send("blue", "--fresh"));
    assert.match(refused.message, /waiting on a question.*--fresh/);
    assert.deepStrictEqual(calls.at(-1)?.args, { action: "list", threadId });

    requestIds = [];
    yield* send("Start over", "--fresh");
    assert.deepStrictEqual(calls.at(-1), {
      tool: "t3_thread_send",
      args: { threadId, message: "Start over", mode: "queue", freshContext: true },
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list resolves external tracked folders without overriding registered projects", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-tracked-path-" });
    const baseDir = path.join(root, "state");
    const primary = path.join(root, "primary");
    const external = path.join(root, "shared");
    const cwd = path.join(external, "src");
    const unrelated = path.join(root, "shared-copy");
    yield* fs.makeDirectory(primary);
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* fs.makeDirectory(unrelated);
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });

    const first = {
      id: ProjectId.make("primary-project"),
      title: "Primary project",
      workspaceRoot: primary,
      trackedFolders: [{ path: external, name: "Shared" }],
    };
    const other = {
      ...first,
      id: ProjectId.make("other-project"),
      title: "Other project",
      workspaceRoot: unrelated,
    };
    const registered = {
      id: ProjectId.make("shared-project"),
      title: "Shared project",
      workspaceRoot: external,
    };
    let projects: ReadonlyArray<typeof first | typeof registered> = [first];
    const calls: unknown[] = [];
    const list = (project?: string) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "list",
        "--json",
        "--base-dir",
        baseDir,
        ...(project === undefined ? [] : ["--project", project]),
      ]).pipe(
        provideToolSession((tool, args) => {
          if (tool === "t3_project_list")
            return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
          if (tool === "t3_thread_list") {
            calls.push(args.projectId);
            return Effect.succeed({
              structuredContent: {
                projectId: args.projectId,
                currentThreadId: null,
                threads: [],
                nextCursor: null,
                total: 0,
              },
            });
          }
          return Effect.die(`unexpected ${tool} call`);
        }),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
      );

    yield* list();
    yield* list(path.join(external, "src", "not-created.ts"));
    assert.deepStrictEqual(calls, [first.id, first.id]);
    const notFound = yield* Effect.flip(list(unrelated));
    assert.include(notFound.message, "No T3 Code project matches");

    projects = [first, other];
    const ambiguous = yield* Effect.flip(list());
    assert.include(ambiguous.message, "Primary project (primary-project)");
    assert.include(ambiguous.message, "Other project (other-project)");
    assert.include(ambiguous.message, "Pass a project id instead.");

    projects = [first, { ...other, trackedFolders: [{ path: cwd, name: "Nested" }] }];
    yield* list();
    projects = [first, other, registered];
    yield* list();
    assert.deepStrictEqual(calls, [first.id, first.id, other.id, registered.id]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);

it.effect(
  "profile commands target one environment and guard edits with the user's sequence or a fresh read",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-profile-cli-" });
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const environmentId = "remote";
      const list = { environmentId, sequence: 4, profiles: [] };
      const receipt = {
        environmentId,
        sequence: 5,
        outcome: "applied",
        profiles: [],
        memberships: [],
      };
      const calls: unknown[] = [];
      let legacyProfileServer = false;
      const run = (args: string[]) =>
        Command.runWith(profileCommand, { version: "0.0.0" })([
          ...args,
          "--environment-id",
          environmentId,
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          provideToolSession((tool, input) => {
            calls.push([tool, input]);
            const icon = input?.icon;
            const profiles =
              icon !== undefined && !legacyProfileServer
                ? [
                    {
                      id: "work",
                      name: "Work",
                      color: null,
                      orderKey: "n",
                      icon,
                      createdAt: "2026-12-27T10:00:00.000Z",
                      updatedAt: "2026-12-27T10:00:00.000Z",
                      deletedAt: null,
                      rev: 1,
                      origin: "env:remote",
                    },
                  ]
                : [];
            return Effect.succeed({
              structuredContent: tool === "t3_profiles_list" ? list : { ...receipt, profiles },
            });
          }),
        );
      yield* run(["list"]);
      assert.equal((yield* TestConsole.logLines).at(-1), JSON.stringify(list));
      yield* run(["create", " Work ", "--id", "work", "--color", "#aabbcc", "--icon", "bot"]);
      yield* run(["rename", "work", "Office"]);
      yield* run(["recolor", "work", "none"]);
      yield* run(["icon", "work", "emoji:🌳"]);
      yield* run(["icon", "work", "none"]);
      yield* run(["reorder", "work", "2"]);
      yield* run(["assign", "work", "--workstream", "a", "--thread", "one", "--thread", "two"]);
      yield* run(["unassign", "--workstream", "a", "--expected-sequence", "7"]);
      yield* run(["delete", "work", "--expected-sequence", "8"]);
      assert.equal((yield* TestConsole.logLines).at(-1), JSON.stringify(receipt));
      const read = ["t3_profiles_list", { environmentId }];
      const update = { environmentId, expectedSequence: 4, id: "work" };
      assert.deepEqual(calls, [
        read,
        [
          "t3_profile_create",
          {
            environmentId,
            id: "work",
            name: "Work",
            color: "#AABBCC",
            icon: { kind: "lucide", name: "bot" },
          },
        ],
        read,
        ["t3_profile_update", { ...update, name: "Office" }],
        read,
        ["t3_profile_update", { ...update, color: null }],
        read,
        ["t3_profile_update", { ...update, icon: { kind: "emoji", emoji: "🌳" } }],
        read,
        ["t3_profile_update", { ...update, icon: null }],
        read,
        ["t3_profile_update", { ...update, position: 2 }],
        read,
        [
          "t3_profile_members_set",
          {
            environmentId,
            expectedSequence: 4,
            profileId: "work",
            workstreamIds: ["a"],
            threadIds: ["one", "two"],
          },
        ],
        [
          "t3_profile_members_set",
          {
            environmentId,
            expectedSequence: 7,
            profileId: null,
            workstreamIds: ["a"],
            threadIds: [],
          },
        ],
        ["t3_profile_update", { ...update, expectedSequence: 8, delete: true }],
      ]);
      legacyProfileServer = true;
      const failed = yield* run(["create", "Work", "--id", "work", "--icon", "bot"]).pipe(
        Effect.flip,
      );
      assert.include(failed.message, "This server did not save the profile icon");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

it.effect(
  "workstream commands share the scoped owner session and preserve remote tool arguments",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workstream-cli-" });
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const environmentId = "remote-environment";
      const read = {
        threadId,
        workstreamId: "old",
        workstreamName: "Old",
        revision: 7,
        alwaysShow: true,
      };
      const receipt = { commandId: "server-command", accepted: true };
      const calls: Array<{
        readonly tool: string;
        readonly args: Readonly<Record<string, unknown>>;
      }> = [];
      const sessions: Array<McpBridge.McpToolSessionOptions> = [];
      const port: McpBridge.McpToolSession = {
        call: (tool, args) => {
          calls.push({ tool, args });
          return Effect.succeed({
            structuredContent: tool === "t3_thread_workstream_read" ? read : receipt,
          });
        },
      };
      using session = vi.spyOn(McpBridge, "mcpToolSession").mockImplementation((options) => {
        sessions.push(options);
        return Effect.succeed(port);
      });
      const issuedBefore = authCalls.issued.length;
      const revokedBefore = authCalls.revoked.length;
      const cases = [
        {
          command: ["list"],
          expected: [{ tool: "t3_workstreams_list", args: { environmentId } }],
        },
        {
          command: ["create", "  New  ", "--id", "stable-workstream"],
          expected: [
            {
              tool: "t3_workstream_create",
              args: { id: "stable-workstream", name: "New", environmentId },
            },
          ],
        },
        {
          command: ["rename", "stable-workstream", "  Renamed  "],
          expected: [
            {
              tool: "t3_workstream_update",
              args: { id: "stable-workstream", name: "Renamed", environmentId },
            },
          ],
        },
        {
          command: ["recolor", "stable-workstream", "#aabbcc"],
          expected: [
            {
              tool: "t3_workstream_update",
              args: { id: "stable-workstream", color: "#AABBCC", environmentId },
            },
          ],
        },
        {
          command: ["reorder", "stable-workstream", "order-key"],
          expected: [
            {
              tool: "t3_workstream_update",
              args: { id: "stable-workstream", orderKey: "order-key", environmentId },
            },
          ],
        },
        {
          command: ["delete", "stable-workstream"],
          expected: [
            {
              tool: "t3_workstream_update",
              args: { id: "stable-workstream", delete: true, environmentId },
            },
          ],
        },
        {
          command: ["assign", threadId, "--workstream-id", "stable-workstream"],
          expected: [
            { tool: "t3_thread_workstream_read", args: { threadId, environmentId } },
            {
              tool: "t3_thread_workstream_set",
              args: {
                threadId,
                environmentId,
                workstreamId: "stable-workstream",
                expectedRevision: 7,
              },
            },
          ],
        },
        {
          command: ["unassign", threadId],
          expected: [
            { tool: "t3_thread_workstream_read", args: { threadId, environmentId } },
            {
              tool: "t3_thread_workstream_set",
              args: { threadId, environmentId, workstreamId: null, expectedRevision: 7 },
            },
          ],
        },
        {
          command: ["read", threadId],
          expected: [{ tool: "t3_thread_workstream_read", args: { threadId, environmentId } }],
        },
        {
          command: ["always-show", threadId],
          expected: [
            {
              tool: "t3_thread_always_show",
              args: { threadId, alwaysShow: true, environmentId },
            },
          ],
        },
        {
          command: ["always-show", threadId, "on"],
          expected: [
            {
              tool: "t3_thread_always_show",
              args: { threadId, alwaysShow: true, environmentId },
            },
          ],
        },
        {
          command: ["always-show", threadId, "off"],
          expected: [
            {
              tool: "t3_thread_always_show",
              args: { threadId, alwaysShow: false, environmentId },
            },
          ],
        },
        {
          command: ["always-show", threadId, "false"],
          expected: [
            {
              tool: "t3_thread_always_show",
              args: { threadId, alwaysShow: false, environmentId },
            },
          ],
        },
      ];
      for (const entry of cases) {
        const before = calls.length;
        yield* Command.runWith(workstreamCommand, { version: "0.0.0" })([
          ...entry.command,
          "--json",
          "--base-dir",
          baseDir,
          "--environment-id",
          environmentId,
        ]);
        assert.deepStrictEqual(calls.slice(before), entry.expected);
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          JSON.stringify(entry.command[0] === "read" ? read : receipt),
        );
        assert.strictEqual(authCalls.revoked.length - revokedBefore, sessions.length);
      }
      assert.strictEqual(session.mock.calls.length, cases.length);
      assert.deepStrictEqual(
        sessions,
        cases.map(() => ({
          endpoint: "http://127.0.0.1:3773/mcp",
          authorization: "Bearer synthetic-token",
          clientName: "t3-thread-cli",
        })),
      );
      assert.deepStrictEqual(
        authCalls.issued.slice(issuedBefore),
        cases.map(() => ({
          label: "t3 thread cli",
          access: "full-access",
          peerLink: false,
          client: { deviceType: "bot" },
        })),
      );
      assert.deepStrictEqual(
        authCalls.revoked.slice(revokedBefore),
        cases.map(() => "test-session"),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
          Layer.succeed(ThreadToolSessionConnector, spiedToolSession),
        ),
      ),
    ),
);

it.effect("workstream failures and interruption revoke the issued session without replay", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workstream-failure-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const bridgeError = new McpBridge.AcpMcpBridgeError({ message: "synthetic connection loss" });
    const outcomes = [
      { effect: Effect.fail(bridgeError), tag: "ThreadServerUnreachableError" },
      {
        effect: Effect.succeed({
          isError: true,
          content: [{ type: "text", text: "not permitted" }],
        }),
        tag: "ThreadToolFailedError",
      },
      {
        effect: Effect.succeed({ structuredContent: { revision: "invalid" } }),
        tag: "ThreadToolFailedError",
      },
    ];
    for (const outcome of outcomes) {
      const revokedBefore = authCalls.revoked.length;
      const call = vi.fn<McpBridge.McpToolSession["call"]>(() => outcome.effect);
      using session = vi
        .spyOn(McpBridge, "mcpToolSession")
        .mockReturnValue(Effect.succeed({ call }));
      const error = yield* Command.runWith(workstreamCommand, { version: "0.0.0" })([
        "assign",
        threadId,
        "--workstream-id",
        "stable-workstream",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      assert.strictEqual(error._tag, outcome.tag);
      assert.strictEqual(session.mock.calls.length, 1);
      assert.strictEqual(call.mock.calls.length, 1);
      assert.strictEqual(authCalls.revoked.length, revokedBefore + 1);
      assert.strictEqual(authCalls.revoked.at(-1), "test-session");
    }
    {
      const revokedBefore = authCalls.revoked.length;
      using session = vi
        .spyOn(McpBridge, "mcpToolSession")
        .mockReturnValue(Effect.fail(bridgeError));
      const error = yield* Command.runWith(workstreamCommand, { version: "0.0.0" })([
        "list",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ThreadServerUnreachableError");
      assert.strictEqual(session.mock.calls.length, 1);
      assert.strictEqual(authCalls.revoked.length, revokedBefore + 1);
    }
    {
      const revokedBefore = authCalls.revoked.length;
      const call = vi.fn<McpBridge.McpToolSession["call"]>(() => Effect.interrupt);
      using session = vi
        .spyOn(McpBridge, "mcpToolSession")
        .mockReturnValue(Effect.succeed({ call }));
      const exit = yield* Command.runWith(workstreamCommand, { version: "0.0.0" })([
        "list",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.exit);
      assert.isTrue(Exit.hasInterrupts(exit));
      assert.strictEqual(session.mock.calls.length, 1);
      assert.strictEqual(call.mock.calls.length, 1);
      assert.strictEqual(authCalls.revoked.length, revokedBefore + 1);
    }
    {
      const issuedBefore = authCalls.issued.length;
      const error = yield* Command.runWith(workstreamCommand, { version: "0.0.0" })([
        "always-show",
        threadId,
        "maybe",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ThreadUsageError");
      assert.strictEqual(authCalls.issued.length, issuedBefore);
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        Layer.succeed(ThreadToolSessionConnector, spiedToolSession),
      ),
    ),
  ),
);

it.effect(
  "start resolves home-relative project paths while preserving ids and relative paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-thread-project-path-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const home = path.join(root, "home");
      const homeId = ProjectId.make("00000000-0000-4000-8000-000000000001");
      const cwd = path.join(root, "current");
      const workspaceRoot = path.join(home, "My Project");
      const aliasRoot = path.join(home, "My Project Alias");
      const nestedRoot = path.join(workspaceRoot, "nested");
      const linkedModels = path.join(workspaceRoot, "src", "models");
      const outsideDir = path.join(root, "outside");
      const baseDir = path.join(root, "state");
      yield* fs.makeDirectory(nestedRoot, { recursive: true });
      yield* fs.makeDirectory(linkedModels, { recursive: true });
      yield* fs.makeDirectory(outsideDir);
      yield* fs.makeDirectory(cwd);
      yield* Effect.promise(() => NodeFSP.symlink(workspaceRoot, aliasRoot, "junction"));
      yield* Effect.promise(() =>
        NodeFSP.symlink(linkedModels, path.join(cwd, "models"), "junction"),
      );
      yield* Effect.promise(() =>
        NodeFSP.symlink(outsideDir, path.join(cwd, "outside"), "junction"),
      );
      const projects = [
        { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
        { id: homeId, title: "Home", workspaceRoot: home },
        { id: ProjectId.make("alias-project"), title: "Alias", workspaceRoot: aliasRoot },
        { id: ProjectId.make("intended-project"), title: "Intended", workspaceRoot },
        { id: ProjectId.make("nested-project"), title: "Nested", workspaceRoot: nestedRoot },
        {
          id: ProjectId.make("absent-project"),
          title: "Absent",
          workspaceRoot: path.join(aliasRoot, "absent"),
        },
        {
          id: ProjectId.make("physical-absent-project"),
          title: "Physical absent",
          workspaceRoot: path.join(workspaceRoot, "absent"),
        },
        {
          id: ProjectId.make("outside-absent-project"),
          title: "Outside absent",
          workspaceRoot: path.join(cwd, "outside", "absent"),
        },
        { id: ProjectId.make("~/literal-id"), title: "Exact id", workspaceRoot: cwd },
      ];
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const withSession = provideToolSession((tool, args) => {
        switch (tool) {
          case "t3_project_list":
            return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
          case "t3_thread_launch":
            return Effect.succeed({
              structuredContent: { threadId, projectId: args.projectId, runId: null },
            });
          default:
            return Effect.die(`unexpected ${tool} call`);
        }
      });

      for (const [identifier, expectedProjectId] of [
        ["intended-project", "intended-project"],
        [`${homeId}\r`, homeId],
        ["~/literal-id", "~/literal-id"],
        [workspaceRoot, "intended-project"],
        [path.relative(cwd, workspaceRoot), "intended-project"],
        [aliasRoot, "alias-project"],
        [path.join(aliasRoot, "nested"), "nested-project"],
        [path.join(aliasRoot, "nested", "not-created", "plan.ts"), "nested-project"],
        [path.join(aliasRoot, "not-created", "plan.ts"), "alias-project"],
        [path.join(aliasRoot, "absent", "plan.ts"), "absent-project"],
        [path.join(aliasRoot, "absent"), "absent-project"],
        [path.join(workspaceRoot, "absent", "plan.ts"), "physical-absent-project"],
        [path.join(cwd, "outside", "absent", "new.ts"), "outside-absent-project"],
        [path.join(cwd, "models"), "intended-project"],
        [path.join(cwd, "models", "new.ts"), "intended-project"],
        [".", "current-project"],
        ["~/My Project", "intended-project"],
        ["~", homeId],
        ["~/My Project/nested", "nested-project"],
        ["~/My Project/missing", "intended-project"],
      ] as const) {
        yield* Command.runWith(threadCommand, { version: "0.0.0" })([
          "start",
          identifier,
          "Inspect this project",
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          withSession,
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.WorkingDirectory, cwd),
        );
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          JSON.stringify({ threadId, projectId: expectedProjectId, runId: null }),
          identifier,
        );
      }

      const outsideError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        path.join(cwd, "outside", "new.ts"),
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        withSession,
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(outsideError._tag, "ThreadProjectNotFoundError");

      const unknownIdError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        "00000000-0000-4000-8000-000000000000",
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        withSession,
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(unknownIdError._tag, "ThreadProjectNotFoundError");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

it.effect.each([
  { supported: true, familyOnly: false },
  { supported: false, familyOnly: false },
  { supported: true, familyOnly: true },
  { supported: false, familyOnly: true },
])(
  "gates Auto launches on the destination capability ($supported, family=$familyOnly)",
  ({ supported, familyOnly }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-auto-" });
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const projectId = ProjectId.make("auto-project");
      const threadId = ThreadId.make("auto-thread");
      const modelSelection = { instanceId: "codex-winner", model: "gpt-6.2-sol" };
      const call = vi.fn<McpBridge.McpToolSession["call"]>((tool) => {
        switch (tool) {
          case "orchestrator_capabilities":
            return Effect.succeed({
              structuredContent: {
                features: {
                  ...(supported || familyOnly ? { accountAutoRouting: true } : {}),
                  ...(supported && familyOnly ? { accountRoutingFamilyLaunch: true } : {}),
                },
              },
            });
          case "t3_project_list":
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: projectId, title: "Auto", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          case "t3_thread_launch":
            return Effect.succeed({
              structuredContent: { threadId, projectId, runId: null, modelSelection },
            });
          default:
            return Effect.die(`unexpected tool ${tool}`);
        }
      });
      using session = vi
        .spyOn(McpBridge, "mcpToolSession")
        .mockReturnValue(Effect.succeed({ call }));
      const launch = Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        projectId,
        "Inspect the project",
        ...(familyOnly ? ["--family", "codex"] : ["--provider", "codex-representative"]),
        "--model",
        modelSelection.model,
        ...(familyOnly ? ["--worktree", "main"] : ["--account-routing", "auto"]),
        "--json",
        "--base-dir",
        baseDir,
      ]);
      if (!supported) {
        const error = yield* Effect.flip(launch);
        assert.include(error.message, "does not support Auto account routing");
        assert.deepEqual(call.mock.calls, [["orchestrator_capabilities", {}]]);
      } else {
        yield* launch;
        assert.deepEqual(
          call.mock.calls.map(([tool]) => tool),
          ["orchestrator_capabilities", "t3_project_list", "t3_thread_launch"],
        );
        assert.deepEqual(call.mock.calls[2]?.[1], {
          projectId,
          title: "Inspect the project",
          message: "Inspect the project",
          ...(familyOnly
            ? {
                workspaceStrategy: { type: "worktree", baseRef: "main" },
                modelSelection: { family: "codex", model: modelSelection.model },
              }
            : {
                workspaceStrategy: { type: "root" },
                accountRouting: { mode: "auto" },
                modelSelection: { instanceId: "codex-representative", model: modelSelection.model },
              }),
        });
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          JSON.stringify({ threadId, projectId, runId: null, modelSelection }),
        );
      }
      assert.strictEqual(session.mock.calls.length, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
          Layer.succeed(ThreadToolSessionConnector, spiedToolSession),
        ),
      ),
    ),
);

it.effect("passes the policy revision and burn-down rule through the running server", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-routing-test-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const status = {
      family: "codex",
      epoch: 2,
      activeRule: null,
      revision: 2,
      policy: null,
      latches: [],
    };
    const call = vi.fn<McpBridge.McpToolSession["call"]>(() =>
      Effect.succeed({ structuredContent: status }),
    );
    using _session = vi
      .spyOn(McpBridge, "mcpToolSession")
      .mockReturnValue(Effect.succeed({ call }));
    yield* Command.runWith(routingCommand, { version: "0.0.0" })([
      "burn",
      "codex",
      "codex-account",
      "--expected-revision",
      "1",
      "--on-complete",
      "hold",
      "--base-dir",
      baseDir,
    ]);
    assert.deepEqual(call.mock.calls, [
      [
        "t3_account_routing_update",
        {
          family: "codex",
          expectedRevision: 1,
          action: {
            type: "burn",
            account: "codex-account",
            label: "Account burn-down",
            onComplete: "hold",
          },
        },
      ],
    ]);
    assert.equal((yield* TestConsole.logLines).at(-1), JSON.stringify(status));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        Layer.succeed(ThreadToolSessionConnector, spiedToolSession),
      ),
    ),
  ),
);

it.effect("start requires a provider and model for Auto", () =>
  Effect.gen(function* () {
    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "start",
      ".",
      "Inspect the project",
      "--account-routing",
      "auto",
    ]).pipe(Effect.flip);
    assert.strictEqual(error._tag, "ThreadUsageError");
    assert.strictEqual(error.message, "--account-routing auto needs --provider and --model.");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))),
);

it.effect("does not sign in to whatever took over a dead server's port", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-dead-server-" });
    const state = yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
      state: { ...state, pid: 4_194_305 },
    });
    using session = vi
      .spyOn(McpBridge, "mcpToolSession")
      .mockReturnValue(Effect.die("no session should open"));
    const issuedBefore = authCalls.issued.length;

    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.flip);

    assert.strictEqual(error._tag, "ThreadServerNotRunningError");
    assert.strictEqual(session.mock.calls.length, 0);
    const workstreamError = yield* Command.runWith(workstreamCommand, { version: "0.0.0" })([
      "list",
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.flip);
    assert.strictEqual(workstreamError._tag, "ThreadServerNotRunningError");
    assert.strictEqual(session.mock.calls.length, 0);
    assert.strictEqual(authCalls.issued.length, issuedBefore);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        Layer.succeed(ThreadToolSessionConnector, spiedToolSession),
      ),
    ),
  ),
);

/** Answers each tool call with the next scripted response for that tool. */
const scriptedTools = (script: Record<string, Array<unknown>>) => {
  const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
  const call = ((tool: string, args: unknown) => {
    calls.push({ tool, args });
    const next = script[tool]?.shift();
    return next === undefined ? Effect.die(`unscripted ${tool} call`) : Effect.succeed(next);
  }) as ThreadTools["call"];
  return { tools: { call } satisfies ThreadTools, calls };
};

it.effect("--wait follows the sent run to its continuation's terminal status", () =>
  Effect.gen(function* () {
    const continuation = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "running", timedOut: true },
        { threadId, runId: continuation, status: "failed", timedOut: false },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 0 } }],
    });

    const outcome = yield* waitForRun(tools, threadId, runId);

    assert.deepStrictEqual(outcome, { type: "ended", runId: continuation, status: "failed" });
    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000 },
      ],
    );
  }),
);

/** The reads that ask whether a run after `runId` holds a message someone sent. */
const laterRunReads = (
  laterRun: RunId,
  items: ReadonlyArray<{ readonly runId: RunId; readonly type: string }>,
) => [
  {
    recentRuns: [
      { runId, ordinal: 1 },
      { runId: laterRun, ordinal: 2 },
    ],
  },
  { thread: {}, items, nextPosition: null, hasMore: false },
];

it.effect("--wait lasts until background work the agent waits on wakes it and that run ends", () =>
  Effect.gen(function* () {
    const wakeRun = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "completed", timedOut: false },
        {
          threadId,
          runId,
          status: "completed",
          timedOut: false,
          resultRun: { runId: wakeRun, status: "completed" },
          // The wake run submits the result the first run owes, which the server stores there.
          output: { head: "abc" },
        },
      ],
      // The wake run starts from a notification, which the messages view leaves out.
      t3_thread_read: laterRunReads(wakeRun, []),
    });

    const outcome = yield* waitForRun(tools, threadId, runId, true);

    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000, untilDelegatedWorkSettled: true },
      ],
    );
    assert.deepStrictEqual(outcome, {
      type: "ended",
      runId: wakeRun,
      status: "completed",
      output: { head: "abc" },
    });
  }),
);

it.effect(
  "--wait waits out the moment between background work ending and its wake run starting",
  () =>
    Effect.gen(function* () {
      const wakeRun = RunId.make("run-2");
      const ownOnly = { recentRuns: [{ runId, ordinal: 1, status: "completed" }] };
      const withWake = (status: string) => [
        {
          recentRuns: [
            { runId, ordinal: 1, status: "completed" },
            { runId: wakeRun, ordinal: 2, status },
          ],
        },
        { thread: {}, items: [], nextPosition: null, hasMore: false },
      ];
      const { tools } = scriptedTools({
        t3_thread_wait: [
          { threadId, runId, status: "completed", timedOut: false },
          { threadId, runId, status: "completed", timedOut: true },
          // The work ended, and the run it wakes is not recorded yet.
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId, status: "completed" },
          },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: wakeRun, status: "completed" },
          },
        ],
        t3_thread_read: [
          ownOnly,
          { thread: { pendingRequestCount: 0 } },
          ownOnly,
          ...withWake("running"),
          ...withWake("completed"),
        ],
      });

      const fiber = yield* Effect.forkChild(waitForRun(tools, threadId, runId, true));
      yield* TestClock.adjust("500 millis");

      assert.deepStrictEqual(yield* Fiber.join(fiber), {
        type: "ended",
        runId: wakeRun,
        status: "completed",
      });
    }),
);

it.effect("--wait stops when the thread waits for an answer instead of polling forever", () =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "queued", timedOut: true },
        { threadId, runId, status: "queued", timedOut: true },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 1 } }],
    });

    assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId), { type: "needs_input" });
  }),
);

it.effect("Jones: send --wait --json prints the hold and exits with 2", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-held-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const heldAt = "2026-11-10T00:00:00.000Z";
    const threadRead = {
      thread: {
        threadId,
        projectId: "project-1",
        title: "Held",
        createdBy: "user",
        creationSource: "web",
        status: "queued",
        latestRunId: runId,
        activeRunId: null,
        providerInstanceId: "codex",
        model: "test",
        runtimeMode: "full-access",
        interactionMode: "default",
        linkedPullRequest: null,
        titleRegeneration: null,
        branch: null,
        worktreePath: null,
        parentThreadId: null,
        relationshipToParent: null,
        runCount: 1,
        itemCount: 0,
        pendingRequestCount: 0,
        archived: false,
        settled: false,
        settledAt: null,
        snoozed: false,
        snoozedUntil: null,
        createdAt: heldAt,
        updatedAt: heldAt,
      },
      recentRuns: [],
      items: [],
      nextPosition: null,
      hasMore: false,
    };
    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "send",
      threadId,
      "Go on",
      "--wait",
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(ThreadToolSessionConnector, () =>
        Effect.succeed({
          call: (tool) =>
            tool === "t3_pending_request"
              ? Effect.succeed({ structuredContent: { requestIds: [] } })
              : tool === "t3_thread_send"
                ? Effect.succeed({
                    structuredContent: {
                      threadId,
                      messageId: "message-1",
                      runId,
                      status: "queued",
                      delivery: "queued",
                    },
                  })
                : tool === "t3_thread_wait"
                  ? Effect.succeed({
                      structuredContent: {
                        threadId,
                        runId,
                        status: "queued",
                        timedOut: true,
                        queueHold: { reason: "stop", heldAt },
                      },
                    })
                  : tool === "t3_thread_read"
                    ? Effect.succeed({ structuredContent: threadRead })
                    : Effect.die(`unexpected ${tool} call`),
        }),
      ),
      Effect.flip,
    );
    assert.instanceOf(error, ThreadMessageHeldError);
    assert.equal((error as ThreadMessageHeldError)[Runtime.errorExitCode], 2);
    assert.include((error as ThreadMessageHeldError).message, "the thread was stopped");
    assert.deepStrictEqual(JSON.parse(String((yield* TestConsole.logLines).at(-1))), {
      threadId,
      runId,
      status: "held",
      reply: null,
      error: null,
      hold: { reason: "stop", heldAt },
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("start sends each --option as a typed model option", () =>
  Effect.gen(function* () {
    const selection = yield* launchModelSelection({
      provider: Option.some("codex"),
      model: Option.some("gpt-6.1-sol"),
      option: ["reasoningEffort=high", " fastMode = false ", "note=a=b"],
    });

    assert.deepStrictEqual(selection, {
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
        { id: "note", value: "a=b" },
      ],
    });
  }),
);

it.effect("start --local asks for the project folder and rejects worktree flags", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-start-local-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("sample");
    const strategies: Array<unknown> = [];
    const start = (...flags: ReadonlyArray<string>) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        projectId,
        "Fix it",
        ...flags,
        "--base-dir",
        baseDir,
      ]).pipe(
        provideToolSession((tool, args) => {
          if (tool === "t3_project_list") {
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: projectId, title: "Sample", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          }
          if (tool !== "t3_thread_launch") return Effect.die(`unexpected ${tool} call`);
          strategies.push(args.workspaceStrategy);
          return Effect.succeed({ structuredContent: { threadId, projectId, runId } });
        }),
      );

    yield* start();
    yield* start("--local");
    yield* start("--worktree", "main", "--branch", "fix");
    const launched = [
      undefined,
      { type: "root" },
      { type: "worktree", baseRef: "main", branch: "fix" },
    ];
    assert.deepStrictEqual(strategies, launched);

    for (const flags of [
      ["--worktree", "main"],
      ["--branch", "fix"],
    ]) {
      const error = yield* Effect.flip(start("--local", ...flags));
      assert.strictEqual(error.message, "--local can't be combined with --worktree or --branch.");
    }
    assert.deepStrictEqual(strategies, launched);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("configure sets the model, then prints what the thread now uses", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-configure-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<unknown> = [];
    let modelSelection: unknown = { instanceId: "codex", model: "gpt-5.4" };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "configure",
      threadId,
      "--provider",
      "codex",
      "--model",
      "gpt-5.5",
      "--option",
      "reasoningEffort=high",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, args) => {
        if (tool !== "t3_thread_configure") return Effect.die(`unexpected ${tool} call`);
        calls.push(args);
        const input = args as { readonly modelSelection?: unknown };
        if (input.modelSelection !== undefined) {
          modelSelection = input.modelSelection;
          return Effect.succeed({ structuredContent: { sequence: 3 } });
        }
        return Effect.succeed({
          structuredContent: {
            threadId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
      }),
    );
    assert.deepStrictEqual(calls, [
      {
        threadId,
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5.5",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      },
      { threadId },
    ]);
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "codex/gpt-5.5  reasoningEffort=high");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("settle and unsettle organize the named thread and report its new state", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-settle-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<unknown> = [];
    const run = Command.runWith(threadCommand, { version: "0.0.0" });
    const toolSession = provideToolSession((tool, args) => {
      if (tool !== "t3_thread_organize") return Effect.die(`unexpected ${tool} call`);
      calls.push(args);
      return Effect.succeed({ structuredContent: { sequence: calls.length } });
    });
    yield* run(["settle", threadId, "--base-dir", baseDir]).pipe(toolSession);
    yield* run(["unsettle", threadId, "--json", "--base-dir", baseDir]).pipe(toolSession);
    assert.deepStrictEqual(calls, [
      { threadId, action: "settle" },
      { threadId, action: "unsettle" },
    ]);
    assert.deepStrictEqual((yield* TestConsole.logLines).slice(-2), [
      "Settled.",
      JSON.stringify({ threadId, settled: false }),
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("show counts the replacement reply even when a withdrawn draft sorts last", () =>
  Effect.gen(function* () {
    const message = { type: "assistant_message", status: "completed", text: "" };
    const items = [
      { ...message, position: 0 },
      { ...message, position: 1, status: "cancelled", text: "Partial" },
      { ...message, position: 2, text: "Recovered" },
      { ...message, position: 3, status: "cancelled" },
    ];
    const { tools } = scriptedTools({
      t3_thread_read: [{ thread: { itemCount: items.length } }, { items, hasMore: false }],
    });
    const { messages } = yield* readLatestMessages(tools, threadId, 3);
    assert.deepStrictEqual(
      messages.map((item) => item.text),
      ["", "Partial", "Recovered"],
    );
  }),
);

/** Serves t3_thread_read pages the way the server does: positions count every item, and a cursorless read is the newest page. */
const timelineTools = (types: ReadonlyArray<string>) => {
  const items = types.map((type, position) => ({ position, itemId: `item-${position}`, type }));
  const served: Array<number> = [];
  const call = ((_tool: string, input: unknown) => {
    const args = input as { readonly afterPosition?: number; readonly limit: number };
    const isMessage = (item: (typeof items)[number]) =>
      ["user_message", "assistant_message", "proposed_plan"].includes(item.type);
    if (args.afterPosition === undefined) {
      const page = items.filter(isMessage).slice(-args.limit);
      served.push(page.length);
      return Effect.succeed({
        thread: { itemCount: items.length },
        items: page,
        nextPosition: null,
        hasMore: false,
      });
    }
    // Scanning one match past the page keeps reads of huge fixtures linear.
    const matching: typeof items = [];
    for (let position = args.afterPosition + 1; position < items.length; position++) {
      const item = items[position]!;
      if (isMessage(item)) {
        matching.push(item);
        if (matching.length > args.limit) break;
      }
    }
    const page = matching.slice(0, args.limit);
    served.push(page.length);
    return Effect.succeed({
      thread: { itemCount: items.length },
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: matching.length > page.length,
    });
  }) as ThreadTools["call"];
  const latest = (count: number) =>
    items
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .slice(-count)
      .map((item) => item.itemId);
  return { tools: { call } satisfies ThreadTools, served, latest };
};

const tail = (tools: number) => [...Array<string>(tools).fill("tool_call"), "assistant_message"];

it.effect("show reads the end of a long thread, not its whole history", () =>
  Effect.gen(function* () {
    const { tools, served, latest } = timelineTools([
      ...Array.from({ length: 1000 }, (_, index) =>
        index % 2 === 0 ? "user_message" : "assistant_message",
      ),
      ...Array.from({ length: 10 }, () => tail(30)).flat(),
      "proposed_plan",
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.isBelow(
      served.reduce((sum, count) => sum + count, 0),
      100,
    );
  }),
);

it.effect("show widens back to the first item when the thread has fewer messages", () =>
  Effect.gen(function* () {
    const { tools, latest } = timelineTools([
      "user_message",
      ...Array.from({ length: 4 }, () => tail(150)).flat(),
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.lengthOf(messages, 5);
  }),
);

const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
  assert.strictEqual(Number(exitCode), 0, `git ${args.join(" ")}`);
});

const commitAll = (cwd: string) =>
  Effect.andThen(
    git(cwd, ["add", "."]),
    git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--quiet",
      "-m",
      "initial",
    ]),
  );

it.live("resolves a path inside a git worktree of the project's repository to that project", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-worktree-" });
    const repo = path.join(root, "sample");
    const worktree = path.join(root, "worktrees", "sample", "t3-8ff64c24");
    const feature = path.join(root, "wt", "feature");
    const featureWorktree = path.join(root, "worktrees", "feature", "t3-1a2b3c4d");
    yield* fileSystem.makeDirectory(path.join(repo, "pkg"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(repo, "pkg", "index.ts"), "export {};\n");
    yield* git(repo, ["init", "--quiet", "-b", "main"]);
    yield* commitAll(repo);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "t3/8ff64c24", worktree]);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "feature", feature]);
    yield* git(feature, ["worktree", "add", "--quiet", "-b", "t3/1a2b3c4d", featureWorktree]);

    const project = (id: string, workspaceRoot: string) => ({
      id: ProjectId.make(id),
      title: path.basename(workspaceRoot),
      workspaceRoot,
    });
    const sample = project("project-sample", repo);
    const featureProject = project("project-feature", feature);
    const resolveFrom = (
      projects: ReadonlyArray<ReturnType<typeof project>>,
      workingDirectory: string,
      identifier = ".",
    ) =>
      resolveProject(
        scriptedTools({ t3_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(Effect.provideService(HostProcess.WorkingDirectory, workingDirectory));

    assert.deepStrictEqual(yield* resolveFrom([sample], worktree), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], worktree, "pkg/index.ts"), sample);
    const worktreeAlias = path.join(root, "worktree-alias");
    yield* Effect.promise(() => NodeFSP.symlink(worktree, worktreeAlias, "junction"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample], worktreeAlias, "pkg/not-created/yet.ts"),
      sample,
    );
    assert.deepStrictEqual(yield* resolveFrom([featureProject], featureWorktree), featureProject);
    const ambiguous = yield* Effect.flip(resolveFrom([sample, featureProject], featureWorktree));
    assert.strictEqual(ambiguous._tag, "ThreadUsageError");
    assert.include(ambiguous.message, "sample (project-sample)");
    assert.include(ambiguous.message, "feature (project-feature)");

    const aliasRoot = path.join(root, "sample-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, aliasRoot, "junction"));
    const alias = project("project-alias", aliasRoot);
    const nested = project("project-nested", path.join(repo, "pkg"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample, alias, nested], path.join(worktree, "pkg")),
      nested,
    );
    const aliased = yield* Effect.flip(resolveFrom([sample, alias], worktree));
    assert.strictEqual(aliased._tag, "ThreadUsageError");
    assert.include(aliased.message, "sample (project-sample)");
    assert.include(aliased.message, "sample-alias (project-alias)");

    const otherRoot = path.join(root, "other-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, otherRoot, "junction"));
    const other = project("project-other", otherRoot);
    for (const file of ["pkg/index.ts", "pkg/new.ts"]) {
      const error = yield* Effect.flip(resolveFrom([alias, other], repo, file));
      assert.strictEqual(error._tag, "ThreadUsageError");
      assert.include(error.message, "sample-alias (project-alias)");
      assert.include(error.message, "other-alias (project-other)");
    }

    // A moved checkout stays listed as prunable, even once its old path exists again.
    yield* fileSystem.rename(feature, path.join(root, "moved-feature"));
    yield* fileSystem.makeDirectory(feature);
    assert.deepStrictEqual(yield* resolveFrom([sample, featureProject], featureWorktree), sample);

    // An inherited relative GIT_DIR resolves against Git's cwd, where no repository is.
    vi.stubEnv("GIT_DIR", ".git");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
