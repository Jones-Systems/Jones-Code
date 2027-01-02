// oxlint-disable effecttsgo/node-builtin-import -- Only the synthetic fixture's owned directories are moved to simulate native removal and lost replies.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AuthAdministrativeScopes } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as TestClock from "effect/testing/TestClock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as Config from "../../config.ts";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as Sessions from "../../orchestration-v2/ProviderSessionManager.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as Settings from "../../serverSettings.ts";
import { checkoutOwedListing } from "./CheckoutOwed.ts";
import { storageCleanupThreadIdle } from "../../storageCleanup.ts";
import * as Git from "../../vcs/GitVcsDriver.ts";
import type { UserInputRequestRecordCommand } from "../orchestration/userInputRequestRecord.ts";
import * as Agent from "./AgentProposal.ts";
import { make } from "./AgentRetirement.ts";
import { completeConsumers, exactIntent, ownedFixture } from "./Conformance.testkit.ts";
import { events, withProjectRegistration } from "./EventIntegration.ts";
import * as Filesystem from "./Filesystem.ts";
import { policyIO } from "./LinuxInfrastructureEvidence.testkit.ts";
import { NativeObservations, nativeProcesses } from "./NativeObservations.ts";
import { nativeServices, nativeWorkloads } from "./NativeConsumers.ts";
import { attest, binding } from "./OutputAttestation.ts";
import * as OwnerAction from "./OwnerAction.ts";
import { qualify } from "./Qualification.ts";
import * as Removal from "./ReadOnlyRemoval.ts";
import * as Receipts from "./Receipts.ts";
import { finishInterrupted } from "./RetirementExecutor.ts";
import * as Reservation from "./Reservation.ts";
import { readReservation } from "./Reservation.ts";
import { participantGuard } from "./ParticipantGuard.ts";
import { fixtureSql } from "./Retirement.testkit.ts";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Expose the native ESM functions to scoped spies for case-insensitive directory identity and filesystem call counts.
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeFSP>()),
}));

const caller = ThreadId.make("caller");
const threadId = ThreadId.make("candidate");
const projectId = ProjectId.make("project");
const providerInstanceId = ProviderInstanceId.make("synthetic");
const scope: McpThreadInvocationScope = {
  registryIssued: true,
  requestNamespace: "credential",
  issuedAt: 0,
  client: undefined,
  environmentId: EnvironmentId.make("local"),
  thread: { threadId: caller, providerSessionId: "credential", providerInstanceId },
  capabilities: new Set(["worktree", "orchestration"]),
};
const owner: AuthenticatedSession = {
  sessionId: AuthSessionId.make("owner"),
  subject: "desktop-bootstrap",
  method: "bearer-access-token",
  scopes: AuthAdministrativeScopes,
};

const unexpectedPort = () => {
  throw new Error("unexpected remote operation");
};

type OwnedFixture = Awaited<ReturnType<typeof ownedFixture>>;
type GitHook = (
  cwd: string,
  args: readonly string[],
  timeout: number | undefined,
  run: (cwd: string, args: readonly string[], timeout?: number) => Promise<Buffer>,
) => Promise<Buffer>;
let templateFixture: OwnedFixture;
let sharedSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
const gitHooks = new Map<string, GitHook>();

const runSpawnerGit = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  maxBytes?: number,
): Promise<Buffer> =>
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Promise-returning Filesystem.git and fixture command callbacks must bridge into the test-scoped proxy ChildProcessSpawner.
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make("git", args, { env, extendEnv: false, stdin: "ignore" }),
        );
        const [stdoutChunks, stderrChunks, exitCode] = yield* Effect.all(
          [Stream.runCollect(child.stdout), Stream.runCollect(child.stderr), child.exitCode],
          { concurrency: "unbounded" },
        );
        const stdout = Buffer.concat(Array.from(stdoutChunks));
        if (maxBytes !== undefined && stdout.length > maxBytes) {
          return { ok: false as const, error: new Error("git maxBuffer exceeded") };
        }
        if (exitCode !== 0) {
          const stderr = Buffer.concat(Array.from(stderrChunks)).toString("utf8");
          return {
            ok: false as const,
            error: Object.assign(new Error(`Command failed: git ${args.join(" ")}\n${stderr}`), {
              code: exitCode,
              stdout,
              stderr,
            }),
          };
        }
        return { ok: true as const, stdout };
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: `${timeoutMs} millis`,
        orElse: () =>
          Effect.succeed({
            ok: false as const,
            error: Object.assign(new Error(`Command timed out: git ${args.join(" ")}`), {
              killed: true,
              signal: "SIGTERM",
            }),
          }),
      }),
    ),
  ).then((result) => {
    if (!result.ok) throw result.error;
    return result.stdout;
  });

const runGitViaSpawner = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  cwd: string,
  args: readonly string[],
  timeout = 10000,
): Promise<Buffer> => {
  const timeoutMs = Filesystem.subprocessTimeout(timeout);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  };
  for (const key of Object.keys(env))
    if (
      /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(
        key,
      )
    )
      delete env[key as keyof typeof env];
  return runSpawnerGit(
    spawner,
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.quotePath=false",
      "-C",
      cwd,
      ...args,
    ],
    env,
    timeoutMs,
    32 * 1024 * 1024,
  );
};

const command = (cwd: string, args: string[]): Promise<string> => {
  const protocol =
    args[0] === "clone" || args[0] === "fetch" || args[0] === "push"
      ? { GIT_ALLOW_PROTOCOL: "file" }
      : { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    ...protocol,
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_CONFIG_COUNT: "0",
  };
  return runSpawnerGit(sharedSpawner, ["-C", cwd, ...args], env, 10000).then((stdout) =>
    stdout.toString("utf8").trim(),
  );
};

beforeAll(() =>
  Effect.gen(function* () {
    sharedSpawner =
      (yield* HostProcess.Platform) === "linux"
        ? yield* Layer.build(
            NodeChildProcessSpawner.layerProxyProcess({
              executable: yield* HostProcess.ExecutablePath,
              env: {
                ...(yield* HostProcess.Environment),
                ELECTRON_RUN_AS_NODE: "1",
                NODE_OPTIONS: undefined,
                WATCH_REPORT_DEPENDENCIES: undefined,
              },
            }).pipe(Layer.provide(NodeServices.layer)),
          ).pipe(
            Effect.map((ctx) => Context.get(ctx, ChildProcessSpawner.ChildProcessSpawner)),
            Effect.catch(() =>
              Layer.build(NodeServices.layer).pipe(
                Effect.map((ctx) => Context.get(ctx, ChildProcessSpawner.ChildProcessSpawner)),
              ),
            ),
          )
        : Context.get(
            yield* Layer.build(NodeServices.layer),
            ChildProcessSpawner.ChildProcessSpawner,
          );
    const launcherGit = (cwd: string, args: readonly string[], timeout?: number) =>
      runGitViaSpawner(sharedSpawner, cwd, args, timeout);
    const gitSpy = vi.spyOn(Filesystem, "git").mockImplementation((cwd, args, timeout) => {
      const hook = gitHooks.get(cwd);
      return hook ? hook(cwd, args, timeout, launcherGit) : launcherGit(cwd, args, timeout);
    });
    const identity = yield* Effect.promise(() => Reservation.holderIdentity());
    const identitySpy = vi.spyOn(Reservation, "holderIdentity").mockResolvedValue(identity);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        gitHooks.clear();
        identitySpy.mockRestore();
        gitSpy.mockRestore();
      }),
    );
    templateFixture = yield* Effect.acquireRelease(Effect.promise(ownedFixture), (f) =>
      Effect.promise(f.release),
    );
    // Warm the process-level in-memory SQLite migration template before concurrent fan-out.
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
  }),
);

async function cloneFixture(): Promise<OwnedFixture> {
  const base = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-swl-j2-")),
  );
  try {
    const repo = NodePath.join(base, "repo");
    const worktree = NodePath.join(base, "checkout");
    await Promise.all([
      NodeFSP.cp(templateFixture.repo, repo, { recursive: true }),
      NodeFSP.cp(templateFixture.worktree, worktree, { recursive: true }),
    ]);
    const gitDir = NodePath.join(repo, ".git", "worktrees", "checkout");
    await Promise.all([
      NodeFSP.writeFile(NodePath.join(worktree, ".git"), `gitdir: ${gitDir}\n`),
      NodeFSP.writeFile(NodePath.join(gitDir, "gitdir"), `${NodePath.join(worktree, ".git")}\n`),
    ]);
    const expected = await binding(worktree);
    const ownerStat = await NodeFSP.lstat(base);
    const release = async () => {
      const current = await NodeFSP.lstat(base);
      if (
        current.isSymbolicLink() ||
        current.dev !== ownerStat.dev ||
        current.ino !== ownerStat.ino
      )
        throw new Error("fixture_owner_changed:" + base);
      await NodeFSP.rm(base, { recursive: true, force: true });
      try {
        await NodeFSP.lstat(base);
        throw new Error("fixture_cleanup_unproved:" + base);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      }
    };
    return {
      base,
      repo,
      worktree,
      input: {
        worktree,
        expected,
        projectRoots: [repo],
        durableRepositories: [expected.git_common_dir],
        temporaryRoots: [],
        nativeRecreation: "supported",
        consumers: completeConsumers(),
      },
      release,
    };
  } catch (cause) {
    await NodeFSP.rm(base, { recursive: true, force: true });
    throw cause;
  }
}

const setup = Effect.gen(function* () {
  const { repo, base, worktree, input } = yield* Effect.acquireRelease(
    Effect.promise(cloneFixture),
    (f) => Effect.promise(f.release),
  );
  const fault = { interrupt: false, expireAfterJournal: false, expired: false };
  const clock = yield* Clock.Clock;
  const retirementTime = () =>
    clock.currentTimeMillisUnsafe() + (fault.expired ? Agent.lifetimeMs : 0);
  const retirementClock = {
    ...clock,
    currentTimeMillisUnsafe: retirementTime,
    currentTimeMillis: Effect.sync(retirementTime),
  };
  const db = yield* Effect.acquireRelease(
    Effect.promise(() =>
      fixtureSql(":memory:", async (query, values) => {
        if (!query.startsWith("UPDATE jones_workspace_retirement_receipts SET state=")) return;
        if (fault.interrupt && values[0] !== "intent") throw new Error("lost terminal write");
        if (fault.expireAfterJournal && values[0] === "intent") fault.expired = true;
      }),
    ),
    (fixture) => Effect.sync(() => fixture.close()),
  );
  db.db.exec(`
    CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT,payload_json TEXT,deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs(thread_id TEXT,status TEXT);
    CREATE TABLE scheduled_tasks(task_id TEXT,workspace_strategy_json TEXT,thread_id TEXT,enabled INTEGER,last_run_status TEXT);
    CREATE TABLE scheduled_task_webhook_pending(task_json TEXT,state TEXT);
    CREATE TABLE jones_scheduled_webhook_pending_runs(task_id TEXT);
    CREATE TABLE orchestration_v2_effect_outbox(thread_id TEXT,effect_type TEXT,status TEXT);
    CREATE TABLE projection_projects(workspace_root TEXT,deleted_at TEXT,tracked_folders_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE native_creation_intents(worktree_path TEXT);
    CREATE TABLE jones_native_workspace_admissions(worktree_path TEXT);
  `);
  db.db.prepare("INSERT INTO projection_projects(workspace_root) VALUES (?)").run(repo);
  db.db
    .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,NULL)")
    .run(threadId, JSON.stringify({ worktreePath: worktree, latestRunId: null }));
  const now = DateTime.nowUnsafe();
  const thread = {
    id: threadId,
    projectId,
    branch: "task",
    worktreePath: worktree,
    createdAt: now,
    updatedAt: now,
    latestRunId: null,
    status: "idle",
    activeRunId: null,
    archivedAt: null,
    settledAt: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    deletedAt: null,
  };
  const state = {
    callerPath: repo,
    runId: "run",
    messageId: "prompt",
    source: "web",
    scheduled: false,
    otherPath: null as string | null,
    extraBindings: [] as { threadId: ThreadId; worktreePath: string }[],
    otherThread: null as null | Partial<OrchestrationV2ThreadShell>,
    unreadableThread: false,
    pathListings: Infinity,
    processCwd: null as null | { platform: "linux" | "darwin"; path: string },
    removal: "normal" as "normal" | "deregister" | "missing child" | "redirect",
    attached: true,
    active: false,
    unknown: false,
    serviceProjection: null as null | { platform: "linux" | "darwin"; text: string },
    lost: false,
    partial: false,
    calls: [] as (readonly string[])[],
    thread,
    requests: new Map<string, UserInputRequestRecordCommand>(),
    answers: new Map<string, Record<string, unknown>>(),
  };
  const serviceEvidence = async () => ({
    ...completeConsumers().services,
    status: state.unknown ? ("unavailable" as const) : ("complete" as const),
    paths: state.active ? [worktree] : [],
  });
  const services = Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(Clock.Clock, retirementClock),
    Layer.succeed(SqlClient.SqlClient, db.sql),
    Layer.succeed(Config.ServerConfig, {
      worktreesDir: NodePath.dirname(base),
    } as Config.ServerConfig["Service"]),
    Layer.succeed(NativeObservations, {
      temporaryRoots: [],
      services: serviceEvidence,
      freshServices: async (target, admin) => {
        const projection = state.serviceProjection;
        if (!projection) return serviceEvidence();
        return nativeServices(
          target,
          projection.platform,
          {
            uid: () => 501,
            command: async (_file, args) => {
              if (args.includes("list-units"))
                return "fixture.service loaded inactive dead Fixture\n";
              if (args[0] === "print" && args[1]?.split("/").length === 2)
                return "domain = {\n\tservices = {\n\t\t0 0 fixture.one\n\t}\n}\n";
              return projection.text;
            },
          },
          admin,
        );
      },
      processes: async (target, admin) => {
        const cwd = state.processCwd;
        if (!cwd) return completeConsumers().process;
        return nativeProcesses(
          target,
          cwd.platform,
          policyIO(undefined, {
            readlink: async (path) => (path.endsWith("/cwd") ? cwd.path : "/outside"),
            command: async (_file, args) => {
              if (args.includes("-axo")) return "41 501";
              if (args.includes("-Fpn")) return `p41\nn${cwd.path}\n`;
              return "";
            },
          }),
          admin,
        );
      },
      workloads: nativeWorkloads,
    }),
    Settings.layerTest(),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The pre-sync fixture binds the project only to its disposable repository.
    Layer.mock(Projects.ProjectStoreV2)({
      get: () => Effect.succeedSome({ workspaceRoot: repo } as never),
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Simulate losing the initiating session without starting a provider.
    Layer.mock(Sessions.ProviderSessionManagerV2)({
      isMcpCallerAttached: () => Effect.succeed(state.attached),
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Inject mismatched prompts, bindings and pending cards that normal commands cannot create.
    Layer.mock(Projections.ProjectionStoreV2)({
      getThread: () => Effect.succeed(thread as never),
      getThreadShell: (id) =>
        state.unreadableThread
          ? Effect.fail(new Projections.ProjectionStoreReadError({ threadId: id }))
          : Effect.succeed(
              (id === "other" && state.otherThread ? state.otherThread : thread) as never,
            ),
      getCheckpointContext: () => Effect.succeed({ runs: [], checkpoints: [] } as never),
      getThreadWorktreePaths: (options) =>
        Effect.suspend(() =>
          state.pathListings-- > 0
            ? Effect.succeed([
                { threadId, worktreePath: worktree },
                ...(options?.includeArchived && state.otherPath
                  ? [{ threadId: ThreadId.make("other"), worktreePath: state.otherPath }]
                  : []),
                ...state.extraBindings,
              ])
            : Effect.fail(new Projections.ProjectionStoreReadError({ threadId })),
        ),
      getRunMessage: (_, runId) =>
        Effect.succeed({
          id: runId === state.runId ? state.messageId : "prompt",
          runId,
          threadId: caller,
          nodeId: "root-" + runId,
          role: "user",
          createdBy: "user",
          creationSource: runId === state.runId ? state.source : "web",
          ...(runId === state.runId && state.scheduled ? { scheduledTaskId: "scheduled" } : {}),
        } as never),
      getThreadRecords: () =>
        Effect.succeed({
          thread: { ...thread, id: caller, projectId, worktreePath: state.callerPath },
          runs: [
            {
              id: state.runId,
              threadId: caller,
              userMessageId: state.messageId,
              status: "running",
              rootNodeId: "root-" + state.runId,
              providerInstanceId,
              providerThreadId: "provider",
            },
          ],
          providerThreads: [{ id: "provider", providerSessionId: "session", providerInstanceId }],
        } as never),
      getRuntimeResponseContext: (_, id) => {
        const issued = state.requests.get(id);
        const answers = state.answers.get(id);
        return Effect.succeed(
          (issued
            ? {
                item: {
                  type: "user_input_request",
                  requestId: id,
                  runId: issued.runId,
                  threadId: caller,
                  id,
                  responseMode: "message",
                  questions: [issued.question],
                },
                request: {
                  id,
                  nodeId: id,
                  kind: "user_input",
                  responseCapability: { type: "message" },
                  status: answers ? "resolved" : "pending",
                  answers,
                },
              }
            : {}) as never,
        );
      },
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Capture and replay the synthetic question without delivering it to an owner.
    Layer.mock(Orchestrator.OrchestratorV2)({
      remoteSendReceipts: {
        available: Effect.succeed(false),
        lookup: unexpectedPort,
        withSendCommit: unexpectedPort,
        pruneBefore: unexpectedPort,
        guardPreparation: unexpectedPort,
      },
      followUpCommandOwner: {
        inParentTransaction: unexpectedPort,
        assertParentCaller: unexpectedPort,
        dispatch: unexpectedPort,
      },
      dispatch: (cmd) =>
        Effect.sync(() => {
          if (cmd.type !== "user_input_request.record") throw new Error("unexpected command");
          if (state.requests.has(cmd.requestId)) return { replayed: true } as never;
          state.requests.set(cmd.requestId, cmd);
          return {} as never;
        }),
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Simulate partial effects and lost replies without invoking removal.
    Layer.mock(Git.GitVcsDriver)({
      execute: ({ args }) =>
        Effect.gen(function* () {
          state.calls.push(args);
          if (args.join("|") !== ["worktree", "remove", "--", worktree].join("|"))
            throw new Error("unexpected git action");
          if (state.removal === "missing child")
            yield* Effect.promise(() =>
              NodeFSP.rename(
                NodePath.join(worktree, "build", "bundle.js"),
                NodePath.join(base, "saved-child"),
              ),
            );
          if (state.removal === "deregister")
            yield* Effect.promise(() =>
              NodeFSP.rename(input.expected.git_dir, NodePath.join(base, "admin")),
            );
          if (["missing child", "deregister"].includes(state.removal))
            return { exitCode: 1, stderr: "synthetic refusal" } as never;
          // Move the fixture and its registration out of view. No cleanup command is run.
          yield* Effect.promise(() => NodeFSP.rename(worktree, NodePath.join(base, "saved")));
          if (state.removal === "redirect")
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(input.expected.git_dir, "gitdir"),
                NodePath.join(base, "saved", ".git") + "\n",
              ),
            );
          else if (!state.partial)
            yield* Effect.promise(() =>
              NodeFSP.rename(input.expected.git_dir, NodePath.join(base, "admin")),
            );
          if (state.lost || state.partial)
            return yield* Effect.fail({ message: "lost reply" } as never);
          return { exitCode: 0, stderr: "" } as never;
        }),
    }),
  );
  const settings = yield* OwnerAction.make.pipe(Effect.provide(services));
  const start = make.pipe(Effect.provide(services));
  const service = yield* start;
  const target = { threadId, worktreePath: worktree, clientRequestId: "id" };
  const propose = () => service.request(scope, { ...target, action: "propose" });
  const receipt = (instance = service) => instance.request(scope, { ...target, action: "receipt" });
  const retire = (proposal: Agent.Output, instance = service) =>
    instance
      .request(scope, {
        ...target,
        action: "retire",
        proposalId: proposal.proposalId!,
        expectedFingerprint: proposal.fingerprint!,
      })
      .pipe(Effect.provideService(Clock.Clock, retirementClock));
  const answer = (p: Agent.Output, answer: string, session = owner, replayed = false) => {
    const question = state.requests.get(p.requestId)!.question;
    const answers = { [question.id]: answer };
    state.answers.set(p.requestId, answers);
    return service.answered(
      session,
      {
        type: "runtime-request.respond",
        threadId: caller,
        requestId: p.requestId,
        commandId: CommandId.make("answer"),
        answers,
      },
      replayed,
    );
  };
  return {
    ...state,
    state,
    fault,
    settings,
    bound: input.expected,
    input,
    target,
    db,
    propose,
    receipt,
    retire,
    answer,
    service,
    start,
    repo,
    worktree,
    base,
  };
});

const withOutput = Effect.gen(function* () {
  const f = yield* setup;
  const root = NodePath.join(f.worktree, "build");
  yield* Effect.promise(async () => {
    await NodeFSP.mkdir(root);
    await NodeFSP.writeFile(NodePath.join(root, "bundle.js"), "generated");
    await attest({
      worktree: f.worktree,
      root,
      producer: "fixture",
      status: "succeeded",
      participantGuard,
    });
  });
  const p = yield* f.propose();
  expect(p.state).toBe("proposed");
  expect(p.risk).toContain(root);
  yield* f.answer(p, "Approve");
  return { f, p, root };
});

const bridgePath = (f: { base: string; worktree: string; repo: string }, target = f.worktree) =>
  Effect.promise(async () => {
    const alias = NodePath.join(f.base, "alias");
    await NodeFSP.symlink(target, alias);
    await NodeFSP.symlink(f.repo, NodePath.join(f.worktree, "bridge"));
    await command(f.worktree, ["add", "bridge"]);
    await command(f.worktree, ["commit", "-m", "Tracked link"]);
    return NodePath.join(alias, "bridge");
  });

// Synthetic facts that mean a thread still owes its checkout to a later answer, wake or owner.
const owedSince = DateTime.makeUnsafe(Date.parse("2026-06-10T11:58:00.000Z"));

const ownerRequest = {
  id: RuntimeRequestId.make("user-response:owner-question"),
  kind: "user_input",
  createdAt: owedSince,
  blocking: false,
} as const;

const watchedPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "example/repo",
  number: 7,
  url: "https://github.com/example/repo/pull/7",
  source: "created",
  linkedAt: "2026-06-10T11:00:00.000Z",
  snapshot: null,
  stack: null,
  watch: {
    startedAt: "2026-06-10T11:00:00.000Z",
    headSha: null,
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: "2026-06-10T11:00:00.000Z",
    remarkIds: [],
    conflicting: false,
    wakes: 0,
  },
};

const owedCheckouts = [
  ["an open owner user-response request", { pendingRuntimeRequest: ownerRequest }],
  ["an active pull request watch", { pullRequests: [watchedPullRequest] }],
  ["a pin", { pinnedAt: owedSince }],
] as const satisfies ReadonlyArray<readonly [string, Partial<OrchestrationV2ThreadShell>]>;

const OWED_NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const owedAt = (offsetMs: number) => DateTime.makeUnsafe(OWED_NOW_MS + offsetMs);

// A finished, unsettled, unpinned worktree thread with nothing pending.
const completed = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  ({
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    branch: "feature",
    worktreePath: "/worktrees/feature",
    status: "completed",
    activeRunId: null,
    activityRunStatus: null,
    latestRunId: RunId.make("run-1"),
    latestRunCompletedAt: owedAt(-60_000),
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    pullRequests: [],
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    pinnedAt: null,
    deletedAt: null,
    createdAt: owedAt(-86_400_000),
    updatedAt: owedAt(-60_000),
    ...overrides,
  }) as OrchestrationV2ThreadShell;

describe.concurrent("agent retirement", () => {
  it.effect(
    "binds one card and one unforced execution, and recovers a lost reply by native readback",
    () =>
      Effect.gen(function* () {
        const f = yield* setup;
        const proposed = yield* f.propose();
        expect(proposed).toMatchObject({
          state: "proposed",
          risk: expect.stringContaining(f.worktree),
        });
        expect(yield* f.propose()).toEqual(proposed);
        expect(f.requests.size).toBe(1);
        expect(
          yield* f.service.request(scope, { ...f.target, action: "propose", worktreePath: f.repo }),
        ).toMatchObject({ state: "refused", reasons: ["request_mismatch"] });
        expect(yield* f.retire(proposed)).toMatchObject({
          state: "refused",
          reasons: ["owner_confirmation_required"],
        });
        const forged = {
          ...f.target,
          action: "retire" as const,
          proposalId: proposed.proposalId!,
          expectedFingerprint: proposed.fingerprint!,
          confirmed: true,
        };
        expect(yield* f.service.request(scope, forged)).toMatchObject({
          state: "refused",
          reasons: ["owner_confirmation_required"],
        });
        yield* f.answer(proposed, "Approve");
        expect(yield* f.receipt()).toMatchObject({ state: "approved" });
        expect(yield* f.retire({ ...proposed, fingerprint: "f".repeat(64) })).toMatchObject({
          state: "refused",
        });
        expect(yield* f.retire({ ...proposed, proposalId: "0".repeat(64) })).toMatchObject({
          state: "refused",
        });
        f.state.lost = true;
        const results = yield* Effect.all([f.retire(proposed), f.retire(proposed)], {
          concurrency: 2,
        });
        expect(results.filter((r) => r.state === "retired")).toHaveLength(1);
        expect(f.calls).toEqual([["worktree", "remove", "--", f.worktree]]);
        const receipt = yield* f.receipt(yield* f.start);
        expect(receipt).toMatchObject({
          state: "retired",
          fingerprint: proposed.fingerprint,
          postconditions: {
            checkoutAbsent: true,
            gitRegistrationAbsent: true,
            retainedBranch: "refs/heads/task",
            head: yield* Effect.promise(() => command(f.repo, ["rev-parse", "task"])),
          },
        });
        expect(yield* f.retire(proposed)).toMatchObject({ state: "refused" });
        expect(f.calls).toHaveLength(1);
      }),
  );

  it.effect.each([
    "Deny",
    "Approve with changes",
    "unprivileged",
    "replayed",
    "agent",
    "restart",
  ] as const)("does not grant or reuse %s consent", (mode) =>
    Effect.gen(function* () {
      const f = yield* setup;
      const p = yield* f.propose();
      expect(p.state).toBe("proposed");
      if (mode === "agent")
        f.answers.set(p.requestId, { [f.requests.get(p.requestId)!.question.id]: "Approve" });
      else
        yield* f.answer(
          p,
          mode === "Deny" || mode === "Approve with changes" ? mode : "Approve",
          mode === "unprivileged" ? { ...owner, subject: "mcp-client" } : owner,
          mode === "replayed",
        );
      const service = mode === "restart" ? yield* f.start : f.service;
      expect((yield* f.retire(p, service)).state).toBe(mode === "restart" ? "unknown" : "refused");
      yield* f.answer(p, "Approve", owner, mode === "agent" || mode === "replayed");
      expect((yield* f.retire(p, service)).state).toBe(mode === "restart" ? "unknown" : "refused");
      expect(f.calls).toEqual([]);
    }),
  );

  it.effect.each([
    "unknown",
    "active",
    "claim",
    "ignored",
    "untracked",
    "tracked",
    "branch",
    "head",
    "binding",
    "project root",
    "current",
    "foreign",
    "stale caller",
    "incarnation",
    "locked",
  ] as const)("rechecks %s after consent and consumes the proposal on refusal", (mode) =>
    Effect.gen(function* () {
      const f = yield* setup;
      const p = yield* f.propose();
      expect(p.state).toBe("proposed");
      yield* f.answer(p, "Approve");
      switch (mode) {
        case "unknown":
          f.state.unknown = true;
          break;
        case "incarnation": {
          const previous = NodePath.join(f.base, "original");
          yield* Effect.promise(() => NodeFSP.rename(f.worktree, previous));
          yield* Effect.promise(() => NodeFSP.cp(previous, f.worktree, { recursive: true }));
          break;
        }
        case "locked":
          yield* Effect.promise(() => command(f.repo, ["worktree", "lock", f.worktree]));
          break;
        case "active":
          f.state.active = true;
          break;
        case "claim":
          f.db.db
            .prepare(
              "INSERT INTO jones_workspace_duty_claims VALUES ('claim',?,NULL,'terminal','owner','{}','now',NULL)",
            )
            .run(f.worktree);
          break;
        case "ignored":
          yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(f.worktree, "build")));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(f.worktree, "build", "novel"), "private"),
          );
          break;
        case "tracked":
        case "untracked":
          yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(f.worktree, mode), "new"));
          break;
        case "branch":
          yield* Effect.promise(() => command(f.worktree, ["switch", "-c", "other"]));
          break;
        case "head":
          yield* Effect.promise(() =>
            command(f.worktree, ["commit", "--allow-empty", "-m", "different"]),
          );
          break;
        case "binding":
          f.thread.updatedAt = DateTime.addDuration(f.thread.updatedAt, "1 second");
          break;
        case "project root":
          f.db.db
            .prepare("INSERT INTO projection_projects(workspace_root) VALUES (?)")
            .run(f.worktree);
          break;
        case "current":
          f.state.callerPath = f.worktree;
          break;
        case "foreign":
          f.thread.projectId = ProjectId.make("another");
          break;
        case "stale caller":
          f.state.attached = false;
          break;
      }
      expect((yield* f.retire(p)).state).toBe("refused");
      f.state.active = false;
      f.state.unknown = false;
      f.state.attached = true;
      f.state.callerPath = f.repo;
      f.thread.projectId = projectId;
      expect(yield* f.retire(p)).toMatchObject({
        state: "refused",
        reasons: ["request_already_used"],
      });
      expect(f.calls).toEqual([]);
    }),
  );

  it.effect.each([
    "unknown file",
    "symlink",
    "extra directory",
    "unpaired manifest",
    "oversize",
  ] as const)("withholds the confirmation card for unsafe Git administrative state (%s)", (kind) =>
    Effect.gen(function* () {
      const f = yield* setup;
      const at = (relative: string) => NodePath.join(f.bound.git_dir, relative);
      yield* Effect.promise(async () => {
        if (kind === "unknown file") await NodeFSP.writeFile(at("local-backup.patch"), "keep");
        if (kind === "symlink") {
          await NodeFSP.rename(at("index"), NodePath.join(f.base, "original-index"));
          await NodeFSP.symlink(NodePath.join(f.base, "original-index"), at("index"));
        }
        if (kind === "extra directory") await NodeFSP.mkdir(at("refs/notes"));
        if (kind === "unpaired manifest") {
          await NodeFSP.mkdir(at("workspace-outputs"));
          await NodeFSP.writeFile(
            at("workspace-outputs/fixture-" + "a".repeat(32) + ".manifest.jsonl"),
            "keep",
          );
        }
        if (kind === "oversize") {
          await NodeFSP.writeFile(at("COMMIT_EDITMSG"), "keep");
          await NodeFSP.truncate(at("COMMIT_EDITMSG"), 65537);
        }
      });
      expect((yield* f.propose()).state).toBe("refused");
      expect(f.requests.size).toBe(0);
      expect(f.calls).toEqual([]);
    }),
  );

  it.effect.each(["directory", "file", "symlink", "after approval"] as const)(
    "holds nested Git metadata omitted from the tracked folder listing (%s)",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const src = NodePath.join(f.worktree, "src");
        const nested = NodePath.join(src, ".git");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(src);
          await NodeFSP.writeFile(NodePath.join(src, "file.ts"), "tracked");
          await command(f.worktree, ["add", "src"]);
          await command(f.worktree, ["commit", "-m", "Tracked folder"]);
        });
        const approved = kind === "after approval" ? yield* f.propose() : null;
        if (approved) yield* f.answer(approved, "Approve");
        yield* Effect.promise(async () => {
          if (kind === "file") await NodeFSP.writeFile(nested, "keep");
          else if (kind === "symlink") await NodeFSP.symlink(f.repo, nested);
          else {
            await NodeFSP.mkdir(nested);
            await NodeFSP.writeFile(NodePath.join(nested, "local-backup.patch"), "keep");
          }
        });
        const result = approved ? yield* f.retire(approved) : yield* f.propose();
        expect(result.state).toBe("refused");
        expect(f.requests.size).toBe(approved ? 1 : 0);
        expect(f.calls).toEqual([]);
        expect(yield* Effect.promise(() => Filesystem.exists(nested))).toBe(true);
      }),
  );

  it.effect.each(["empty directory", "bare markers", "external link"] as const)(
    "accounts for checkout entries independently of Git status (%s)",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* setup;
        yield* Effect.promise(async () => {
          const directory = NodePath.join(f.worktree, "build");
          if (kind === "empty directory") await NodeFSP.mkdir(NodePath.join(f.worktree, "unknown"));
          else if (kind === "external link") {
            await NodeFSP.symlink(f.repo, NodePath.join(f.worktree, "tracked-link"));
            await command(f.worktree, ["add", "tracked-link"]);
            await command(f.worktree, ["commit", "-m", "Keep link text"]);
          } else {
            await NodeFSP.mkdir(directory);
            await NodeFSP.writeFile(NodePath.join(directory, "Head"), "saved");
            await NodeFSP.mkdir(NodePath.join(directory, "Objects"));
            await NodeFSP.mkdir(NodePath.join(directory, "Refs"));
            await attest({
              worktree: f.worktree,
              root: directory,
              producer: "fixture",
              status: "succeeded",
              participantGuard,
            });
          }
        });
        expect((yield* f.propose()).state).toBe(kind === "external link" ? "proposed" : "refused");
        expect(f.calls).toEqual([]);
      }),
  );

  it.effect.each(["backup", "nested", "link", "changed log", "last check"] as const)(
    "keeps unapproved linked Git state after consent (%s)",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const p = yield* f.propose();
        yield* f.answer(p, "Approve");
        const admin = f.bound.git_dir;
        const sentinel = NodePath.join(
          admin,
          kind === "nested" ? "refs" : "",
          "local-backup.patch",
        );
        let inserted = false;
        if (kind === "last check") {
          gitHooks.set(f.repo, async (cwd, args, timeout, run) => {
            const result = await run(cwd, args, timeout);
            if (args[0] === "worktree" && args[1] === "list" && !inserted) {
              await NodeFSP.writeFile(sentinel, "keep");
              inserted = true;
            }
            return result;
          });
        }
        try {
          yield* Effect.promise(async () => {
            if (kind === "changed log") {
              const log = NodePath.join(admin, "logs/HEAD");
              const bytes = await NodeFSP.readFile(log, "utf8");
              await NodeFSP.writeFile(log, bytes + bytes);
            } else if (kind === "link") await NodeFSP.symlink(f.repo, sentinel);
            else if (kind !== "last check") await NodeFSP.writeFile(sentinel, "keep");
          });
          const result = yield* f.retire(p);
          if (kind === "last check") expect(inserted).toBe(true);
          expect(f.calls).toEqual([]);
          expect(result.state).toBe("refused");
          if (kind === "backup" || kind === "last check" || kind === "nested")
            expect(yield* Effect.promise(() => NodeFSP.readFile(sentinel, "utf8"))).toBe("keep");
        } finally {
          gitHooks.delete(f.repo);
        }
      }),
  );

  it.effect("keeps an uncertain effect excluded for the original and a different request key", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const p = yield* f.propose();
      yield* f.answer(p, "Approve");
      f.state.partial = true;
      expect(yield* f.retire(p)).toMatchObject({ state: "unknown" });
      expect(yield* f.receipt(yield* f.start)).toMatchObject({ state: "unknown" });
      expect(yield* f.retire(p)).toMatchObject({ state: "unknown" });
      f.target.clientRequestId = "new";
      expect(yield* f.propose()).toMatchObject({
        state: "unknown",
        reasons: ["earlier_retirement_unresolved"],
      });
      expect(f.calls).toHaveLength(1);
    }),
  );

  it.effect(
    "expires one approval and cannot recreate its durable question under the same key",
    () =>
      Effect.gen(function* () {
        const f = yield* setup;
        const p = yield* f.propose();
        yield* f.answer(p, "Approve");
        yield* TestClock.adjust("10 minutes");
        const result = yield* f.retire(p);
        expect(result.state).toBe("unknown");
        expect((yield* f.propose()).state).toBe("unknown");
        expect(f.requests.size).toBe(1);
        expect(f.calls).toEqual([]);
      }),
  );

  it.effect("rejects a foreign capability, a current thread and a changed confirmation card", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const unregistered = { ...scope };
      delete unregistered.registryIssued;
      for (const callerScope of [
        unregistered,
        { ...scope, thread: { ...scope.thread, subagent: true } },
        { ...scope, capabilities: new Set<"worktree">(["worktree"]) },
      ])
        expect(
          yield* f.service.request(callerScope, { ...f.target, action: "propose" }),
        ).toMatchObject({ state: "refused" });
      expect(
        yield* f.service.request(scope, { ...f.target, action: "propose", threadId: caller }),
      ).toMatchObject({ state: "refused", reasons: ["caller_checkout"] });
      expect(f.requests.size).toBe(0);
      const p = yield* f.propose();
      yield* f.answer(p, "Approve");
      const card = f.requests.get(p.requestId)!;
      f.requests.set(p.requestId, {
        ...card,
        question: { ...card.question, question: "Approve something else" },
      });
      expect(yield* f.retire(p)).toMatchObject({ state: "refused", reasons: ["proposal_changed"] });
      expect(f.calls).toEqual([]);
    }),
  );

  it.effect("checks a previous retirement even when it starts after confirmation", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const p = yield* f.propose();
      yield* f.answer(p, "Approve");
      f.target.clientRequestId = "other";
      const other = yield* f.propose();
      yield* f.answer(other, "Approve");
      f.state.partial = true;
      expect((yield* f.retire(other)).state).toBe("unknown");
      f.target.clientRequestId = "id";
      expect(yield* f.retire(p)).toMatchObject({
        state: "unknown",
        reasons: ["earlier_retirement_unresolved"],
      });
      expect(f.calls).toHaveLength(1);
    }),
  );

  it.effect("keeps the exact branch and reads back the recovery ref for an orphaned commit", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const git = (...args: string[]) => Effect.promise(() => command(f.worktree, args));
      const head = yield* git("rev-parse", "HEAD");
      const tree = yield* git("rev-parse", "HEAD^{tree}");
      const tip = yield* git("commit-tree", tree, "-p", head, "-m", "orphan");
      yield* git("update-ref", "HEAD", tip);
      yield* git("update-ref", "HEAD", head);
      const p = yield* f.propose();
      expect(p.risk).toContain("Create 1 recovery");
      yield* f.answer(p, "Approve");
      const result = yield* f.retire(p);
      expect(result.state).toBe("retired");
      const ref = result.postconditions!.recoveryRefs[0]!;
      expect(ref.head).toBe(tip);
      expect(yield* Effect.promise(() => command(f.repo, ["rev-parse", ref.ref]))).toBe(tip);
      expect(yield* Effect.promise(() => command(f.repo, ["rev-parse", "task"]))).toBe(head);
    }),
  );

  it.effect.each([false, true])(
    "binds the ignored output manifest and rechecks it before removal (changed=%s)",
    (changed) =>
      Effect.gen(function* () {
        const { f, p, root } = yield* withOutput;
        const output = NodePath.join(root, "bundle.js");
        if (changed) yield* Effect.promise(() => NodeFSP.writeFile(output, "changed"));
        const result = yield* f.retire(p);
        expect(result.state).toBe(changed ? "refused" : "retired");
        if (!changed)
          expect(result.postconditions).toMatchObject({
            threadId,
            worktreePath: f.worktree,
            removedIgnoredRoots: [root],
            incarnation: expect.stringMatching(/^[0-9a-f]{64}$/u),
          });
        expect(f.calls).toHaveLength(changed ? 0 : 1);
      }),
  );

  it.effect.each(["new file", "same size", "new root", "nested store"] as const)(
    "rechecks physical contents after final registration (%s)",
    (kind) =>
      Effect.gen(function* () {
        const { f, p, root } = yield* withOutput;
        const file =
          kind === "same size"
            ? NodePath.join(root, "bundle.js")
            : NodePath.join(
                kind === "new root"
                  ? NodePath.join(f.worktree, "cache")
                  : kind === "nested store"
                    ? NodePath.join(f.worktree, ".git-hidden", ".git")
                    : root,
                "local-backup.patch",
              );
        let changed = false;
        gitHooks.set(f.repo, async (cwd, args, timeout, run) => {
          const result = await run(cwd, args, timeout);
          if (!changed && args[0] === "worktree" && args[1] === "list") {
            await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
            await NodeFSP.writeFile(file, "hand-edit");
            changed = true;
          }
          return result;
        });
        try {
          const result = yield* f.retire(p);
          expect(changed).toBe(true);
          expect(f.calls).toEqual([]);
          expect(result.state).toBe("refused");
          expect(yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"))).toBe("hand-edit");
        } finally {
          gitHooks.delete(f.repo);
        }
      }),
  );

  it.effect.each([false, true])(
    "retains exclusion after a nonzero exit loses an ignored child (restart=%s)",
    (restart) =>
      Effect.gen(function* () {
        const { f, p } = yield* withOutput;
        f.fault.interrupt = restart;
        f.state.removal = "missing child";
        const result = yield* f.retire(p);
        expect(f.calls).toHaveLength(1);
        if (restart) {
          f.fault.interrupt = false;
          const recovered = yield* finishInterrupted({
            projectRoot: f.repo,
            worktree: f.worktree,
            admit: Effect.void,
            finalizeOutputs: () => Effect.die("unexpected finalization"),
          }).pipe(
            Effect.provide(Receipts.layer),
            Effect.provideService(SqlClient.SqlClient, f.db.sql),
            Effect.result,
          );
          expect(recovered).toMatchObject({ _tag: "Failure", failure: { reason: "retiring" } });
        }
        expect(result.state).toBe("unknown");
        expect((yield* f.receipt(yield* f.start)).state).toBe("unknown");
        expect(
          f.db.db.prepare("SELECT state FROM jones_workspace_retirement_state").get()?.state,
        ).toBe("retiring");
        expect(yield* Effect.promise(() => readReservation(f.bound))).toMatchObject({
          receipt: Agent.identify(scope, { ...f.target, action: "receipt" }).receiptId,
        });
        const settings = yield* f.settings({
          threadId,
          worktreePath: f.worktree,
          action: "propose",
        });
        expect(settings.entries[0]?.retirement).toMatchObject({
          state: "held",
          fingerprint: null,
          reasonCodes: ["earlier_retirement_unresolved"],
        });
        f.target.clientRequestId = "different";
        expect((yield* f.propose()).state).toBe("unknown");
        expect(f.calls).toHaveLength(1);
      }),
  );

  it.effect.each(["assume-unchanged", "skip-worktree"] as const)(
    "checks a literal flagged path against its own blob before a proposal (%s)",
    (flag) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const name = ":(literal)tracked";
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(NodePath.join(f.worktree, name), "distinct\n");
          await command(f.worktree, ["add", "."]);
          await command(f.worktree, ["commit", "-m", "Literal path"]);
          await command(f.worktree, ["update-index", "--" + flag, "--", name]);
          await NodeFSP.copyFile(
            NodePath.join(f.worktree, "tracked"),
            NodePath.join(f.worktree, name),
          );
          expect(await command(f.worktree, ["status", "--porcelain"])).toBe("");
        });
        expect(yield* f.propose()).toMatchObject({ state: "refused", reasons: ["index_flags"] });
        expect(f.requests.size).toBe(0);
        expect(f.calls).toEqual([]);
      }),
  );

  it.effect(
    "accepts unchanged flagged files with literal punctuation, tabs, newlines and link text",
    () =>
      Effect.gen(function* () {
        const f = yield* setup;
        yield* Effect.promise(async () => {
          const name = ":(glob)*[a]?\t雪\n";
          await NodeFSP.writeFile(NodePath.join(f.worktree, name), "distinct\n");
          await NodeFSP.symlink("missing", NodePath.join(f.worktree, "link"));
          await command(f.worktree, ["add", "."]);
          await command(f.worktree, ["commit", "-m", "Unusual flagged names"]);
          await command(f.worktree, [
            "update-index",
            "--assume-unchanged",
            "--",
            name,
            "link",
            "tracked",
          ]);
          await command(f.worktree, ["update-index", "--skip-worktree", "--", ".gitignore"]);
          await NodeFSP.unlink(NodePath.join(f.worktree, ".gitignore"));
        });
        expect((yield* f.propose()).state).toBe("proposed");
      }),
  );

  it.effect.each(["--assume-unchanged", "--skip-worktree"] as const)(
    "accepts a plain file for a flagged link only in legacy cleanup with symlinks disabled (%s)",
    (flag) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const name = ":(literal)tracked";
        const path = NodePath.join(f.worktree, name);
        yield* Effect.promise(async () => {
          await NodeFSP.symlink("tracked", path);
          await command(f.worktree, ["add", "."]);
          await command(f.worktree, ["commit", "-m", "Tracked link"]);
          await command(f.worktree, ["update-index", flag, "--", name]);
          expect((await qualify({ ...f.input, exactBranch: "task" })).outcome).toBe("retirable");
          await NodeFSP.unlink(path);
          await NodeFSP.writeFile(path, "tracked");
          expect((await qualify(f.input)).reasons).toContain("index_flags");
          await command(f.worktree, ["config", "core.symlinks", "false"]);
          expect((await qualify(f.input)).outcome).toBe("retirable");
        });
        expect(yield* f.propose()).toMatchObject({ state: "refused", reasons: ["index_flags"] });
        expect(f.requests.size).toBe(0);
        expect(f.calls).toEqual([]);
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(path, "changed");
          expect((await qualify(f.input)).reasons).toContain("index_flags");
          await NodeFSP.writeFile(path, "tracked");
          await NodeFSP.chmod(path, 0o755);
          expect((await qualify(f.input)).reasons).toContain("index_flags");
        });
      }),
  );

  it.effect.each(["mode", "wrong path", "multiple stages", "invalid bytes"] as const)(
    "withholds a proposal on uncertain flagged index evidence (%s)",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* setup;
        yield* Effect.promise(() =>
          command(f.worktree, ["update-index", "--assume-unchanged", "tracked"]),
        );
        if (kind === "mode")
          yield* Effect.promise(() => NodeFSP.chmod(NodePath.join(f.worktree, "tracked"), 0o755));
        else {
          gitHooks.set(f.worktree, async (cwd, args, timeout, run) => {
            const bytes = await run(cwd, args, timeout);
            if (!args.includes("ls-files") || !args.includes("tracked")) return bytes;
            if (kind === "wrong path")
              return Buffer.from(bytes.toString().replace("tracked", "other"));
            if (kind === "multiple stages")
              return Buffer.concat([bytes, Buffer.from(bytes.toString().replace(" 0\t", " 2\t"))]);
            if (kind === "invalid bytes") return Buffer.concat([bytes, Buffer.from([0xff])]);
            return bytes;
          });
        }
        try {
          expect(yield* f.propose()).toMatchObject({ state: "refused", reasons: ["index_flags"] });
          expect(f.requests.size).toBe(0);
        } finally {
          gitHooks.delete(f.worktree);
        }
      }),
  );

  it.effect.each([
    "archived thread",
    "caller",
    "enabled schedule",
    "bound schedule",
    "running schedule",
    "pending snapshot",
    "pending thread",
    "run",
  ] as const)("protects a linked admin alias before and after approval (%s)", (kind) =>
    Effect.gen(function* () {
      const f = yield* setup;
      const alias = NodePath.join(f.base, "consumer");
      const logs = NodePath.join(f.bound.git_dir, "logs");
      const retarget = (path: string) =>
        Effect.promise(async () => {
          const replacement = NodePath.join(f.base, "replacement");
          await NodeFSP.symlink(path, replacement);
          await NodeFSP.rename(replacement, alias);
        });
      yield* retarget(logs);
      const db = f.db.db;
      const strategy = { type: "existing_worktree", worktreePath: alias };
      if (kind === "bound schedule" || kind === "pending thread" || kind === "run")
        db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES ('bound',?,NULL)").run(
          JSON.stringify({ worktreePath: alias }),
        );
      if (kind === "archived thread") f.state.otherPath = alias;
      else if (kind === "caller") f.state.callerPath = alias;
      else if (kind === "run")
        db.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('bound','running')");
      else if (kind.startsWith("pending")) {
        db.exec("INSERT INTO scheduled_tasks VALUES ('renamed','{}',NULL,0,'completed')");
        db.prepare("INSERT INTO scheduled_task_webhook_pending VALUES (?,'pending')").run(
          JSON.stringify(
            kind === "pending thread"
              ? { threadId: "bound", workspaceStrategy: { type: "root" } }
              : { workspaceStrategy: strategy },
          ),
        );
      } else {
        const bound = kind === "bound schedule";
        const running = kind === "running schedule";
        db.prepare("INSERT INTO scheduled_tasks VALUES ('task',?,?,?,?)").run(
          JSON.stringify(bound ? { type: "root" } : strategy),
          bound ? "bound" : null,
          running ? 0 : 1,
          running ? "running" : "completed",
        );
      }
      expect((yield* f.propose()).state).toBe("refused");
      expect(f.requests.size).toBe(0);
      yield* retarget(f.repo);
      f.target.clientRequestId = "unrelated";
      const proposal = yield* f.propose();
      expect(proposal.state).toBe("proposed");
      yield* f.answer(proposal, "Approve");
      yield* retarget(logs);
      expect((yield* f.retire(proposal)).state).toBe("refused");
      expect(f.calls).toEqual([]);
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "holds an active process in linked admin logs before and after approval (%s)",
    (platform) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const path = NodePath.join(f.bound.git_dir, "logs");
        f.state.processCwd = { platform, path };
        expect(yield* f.propose()).toMatchObject({
          state: "refused",
          reasons: ["active_consumer"],
        });
        expect(f.requests.size).toBe(0);
        f.state.processCwd = { platform, path: f.repo };
        f.target.clientRequestId = "unrelated";
        const proposal = yield* f.propose();
        expect(proposal.state).toBe("proposed");
        yield* f.answer(proposal, "Approve");
        f.state.processCwd = { platform, path };
        expect((yield* f.retire(proposal)).state).toBe("refused");
        expect(f.calls).toEqual([]);
      }),
  );

  it.effect.each(["thread", "claim", "unresolved thread", "unresolved claim"] as const)(
    "refuses a parent symlink or unverifiable path for another %s",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const p = yield* f.propose();
        yield* f.answer(p, "Approve");
        const alias = NodePath.join(f.base, "alias");
        yield* Effect.promise(() =>
          NodeFSP.symlink(kind.startsWith("unresolved") ? alias : f.base, alias),
        );
        const path = NodePath.join(alias, "checkout");
        if (kind.endsWith("claim"))
          f.db.db
            .prepare(
              "INSERT INTO jones_workspace_duty_claims VALUES ('alias',?,NULL,'terminal','owner','{}','now',NULL)",
            )
            .run(path);
        else f.state.otherPath = path;
        expect((yield* f.retire(p)).state).toBe("refused");
        expect(f.calls).toEqual([]);
      }),
  );

  it.effect.each(["primary", "tracked"] as const)(
    "keeps the intermediate checkout of a registered %s folder",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const path = yield* bridgePath(f);
        const proposal = yield* f.propose();
        expect(proposal.state).toBe("proposed");
        yield* f.answer(proposal, "Approve");
        f.db.db
          .prepare(
            "INSERT INTO projection_projects(workspace_root,tracked_folders_json) VALUES (?,?)",
          )
          .run(
            kind === "primary" ? path : f.repo,
            JSON.stringify(kind === "primary" ? [] : [{ path, name: "Tracked" }]),
          );
        expect((yield* f.retire(proposal)).state).toBe("refused");
        expect(f.calls).toEqual([]);
      }),
  );

  it.effect.each(["primary", "tracked"] as const)(
    "keeps an approved checkout when a %s project folder is registered under its alias",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const proposal = yield* f.propose();
        yield* f.answer(proposal, "Approve");
        const alias = NodePath.join(f.base, "registered");
        yield* Effect.promise(() => NodeFSP.symlink(f.worktree, alias));
        const path = kind === "primary" ? NodePath.join(alias, "missing") : alias + "/";
        f.db.db
          .prepare(
            "INSERT INTO projection_projects(workspace_root,tracked_folders_json) VALUES (?,?)",
          )
          .run(
            kind === "primary" ? path : f.repo,
            JSON.stringify(kind === "primary" ? [] : [{ path, name: "Tracked" }]),
          );
        expect((yield* f.retire(proposal)).state).toBe("refused");
        expect(f.calls).toEqual([]);
      }),
  );

  it.effect.each(["primary", "tracked alias", "pending"] as const)(
    "protects a project inside the linked admin directory (%s)",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const proposal = yield* f.propose();
        yield* f.answer(proposal, "Approve");
        const path = NodePath.join(f.bound.git_dir, "logs");
        const alias = NodePath.join(f.base, "admin-alias");
        yield* Effect.promise(() => NodeFSP.symlink(path, alias));
        if (kind === "pending") {
          const store = yield* Receipts.Receipts.pipe(
            Effect.provide(Receipts.layer),
            Effect.provideService(SqlClient.SqlClient, f.db.sql),
          );
          yield* store.claim({
            id: "pending",
            kind: "project-registration",
            owner: "other",
            holder: "{}",
            worktree: path,
          });
        } else {
          f.db.db
            .prepare(
              "INSERT INTO projection_projects(workspace_root,tracked_folders_json) VALUES (?,?)",
            )
            .run(
              kind === "primary" ? path : f.repo,
              JSON.stringify(kind === "primary" ? [] : [{ path: alias, name: "Registered" }]),
            );
        }
        expect((yield* f.retire(proposal)).state).toBe("refused");
        expect(f.calls).toEqual([]);
      }),
  );

  it.effect.each([
    "checkout",
    "admin",
    "bridge",
    "program",
    "spaced program",
    "argument",
    "spaced argument",
    "semicolon argument",
    "admin semicolon argument",
    "unrelated semicolon argument",
    "unrelated spaced argument",
    "ambiguous argument",
    "launchd",
    "loop",
    "unrelated",
  ] as const)("checks projected inactive service dependencies before exact removal (%s)", (kind) =>
    Effect.gen(function* () {
      const f = yield* setup;
      const alias = NodePath.join(
        f.base,
        kind.includes("semicolon")
          ? "service ; archive"
          : kind.includes("spaced")
            ? "service folder"
            : "service",
      );
      const unrelated = kind.startsWith("unrelated");
      let path = alias;
      if (kind === "bridge") path = yield* bridgePath(f);
      else
        yield* Effect.promise(() =>
          NodeFSP.symlink(
            unrelated || kind === "ambiguous argument"
              ? f.repo
              : kind === "loop"
                ? alias
                : kind.startsWith("admin")
                  ? f.bound.git_dir
                  : f.worktree,
            alias,
          ),
        );
      const proposal = yield* f.propose();
      yield* f.answer(proposal, "Approve");
      const options = kind === "ambiguous argument" ? "--quiet ".repeat(513) : "--quiet";
      const exec =
        kind === "program" || kind === "spaced program"
          ? `{ path=${path}/run ; argv[]=${path}/run ; }`
          : kind.endsWith("argument")
            ? `{ path=/bin/tool ; argv[]=/bin/tool --root=${path} ${options} ; }`
            : "";
      f.state.serviceProjection =
        kind === "launchd"
          ? { platform: "darwin", text: `service = {\n working directory = ${path}\n}\n` }
          : {
              platform: "linux",
              text: `Id=fixture.service\nLoadState=loaded\nWorkingDirectory=${exec ? "" : path}\nRootDirectory=\nExecStart=${exec}\nFragmentPath=\n`,
            };
      expect((yield* f.retire(proposal)).state).toBe(unrelated ? "retired" : "refused");
      expect(f.calls).toHaveLength(unrelated ? 1 : 0);
    }),
  );

  it.effect("holds project registration across the settings effect until commit or rollback", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const proposal = yield* f.propose();
      yield* f.answer(proposal, "Approve");
      const at = "2026-03-24T00:00:00.000Z";
      const registration = withProjectRegistration(
        f.db.sql,
        {
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: at,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          eventId: EventId.make("move"),
          type: "project.meta-updated",
          payload: { projectId, workspaceRoot: f.worktree, updatedAt: at },
        },
        Effect.gen(function* () {
          expect((yield* f.retire(proposal)).state).toBe("refused");
          expect(f.calls).toEqual([]);
          return yield* Effect.fail("settings write failed");
        }),
      );
      expect(yield* registration.pipe(Effect.flip)).toBe("settings write failed");
      f.target.clientRequestId = "after-rollback";
      const fresh = yield* f.propose();
      yield* f.answer(fresh, "Approve");
      expect((yield* f.retire(fresh)).state).toBe("retired");
    }),
  );

  it.effect("the project writer excludes primary and tracked aliases during exact retirement", () =>
    Effect.gen(function* () {
      const f = yield* Effect.acquireRelease(Effect.promise(cloneFixture), (fixture) =>
        Effect.promise(fixture.release),
      );
      const alias = NodePath.join(f.base, "registered");
      yield* Effect.promise(() => NodeFSP.symlink(f.worktree, alias));
      const bridge = yield* bridgePath(f);
      const unrelated = NodePath.join(f.base, "unrelated");
      const loop = NodePath.join(f.base, "loop");
      yield* Effect.promise(async () => {
        await NodeFSP.symlink(NodePath.relative(f.base, f.repo), unrelated);
        await NodeFSP.symlink(loop, loop);
      });
      const projects = yield* Projects.make;
      const at = "2026-03-24T00:00:00.000Z";
      const event = {
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: at,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        sequence: 1,
        eventId: EventId.make("create"),
      } as const;
      const create = (workspaceRoot: string) =>
        projects.apply({
          ...event,
          type: "project.created",
          payload: {
            projectId,
            title: "Synthetic",
            workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
      const track = (path: string) =>
        projects.apply({
          ...event,
          sequence: 2,
          eventId: EventId.make("track"),
          type: "project.meta-updated",
          payload: { projectId, trackedFolders: [{ path, name: "Tracked" }], updatedAt: at },
        });
      const store = yield* Receipts.Receipts.pipe(Effect.provide(Receipts.layer));
      const intent = yield* Effect.promise(() => exactIntent(f.input));
      yield* store.begin(intent);
      const admin = NodePath.join(f.input.expected.git_dir, "logs");
      const adminAlias = NodePath.join(f.base, "admin-alias");
      yield* Effect.promise(() => NodeFSP.symlink(admin, adminAlias));
      expect((yield* create(admin).pipe(Effect.result))._tag).toBe("Failure");
      expect((yield* create(alias + "/").pipe(Effect.result))._tag).toBe("Failure");
      expect((yield* create(bridge).pipe(Effect.result))._tag).toBe("Failure");
      expect((yield* create(loop).pipe(Effect.result))._tag).toBe("Failure");
      expect(yield* projects.list()).toHaveLength(0);
      yield* create(f.repo);
      expect((yield* track(adminAlias).pipe(Effect.result))._tag).toBe("Failure");
      expect((yield* track(bridge).pipe(Effect.result))._tag).toBe("Failure");
      expect((yield* track(loop).pipe(Effect.result))._tag).toBe("Failure");
      expect((yield* track(NodePath.join(alias, "nested")).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect((yield* projects.list())[0]?.trackedFolders).toEqual([]);
      yield* track(unrelated);
      expect((yield* projects.list())[0]?.trackedFolders[0]?.path).toBe(unrelated);
      yield* store.finish({ ...intent, state: "not_retired" });
      yield* track(alias);
      expect((yield* projects.list())[0]?.trackedFolders[0]?.path).toBe(alias);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect.each(["removed", "redirected", "historical"] as const)(
    "holds an unresolved duty after its ancestor alias is %s",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const p = yield* f.propose();
        yield* f.answer(p, "Approve");
        const alias = NodePath.join(f.base, "alias");
        yield* Effect.promise(() => NodeFSP.symlink(f.base, alias));
        const store = yield* Receipts.Receipts.pipe(
          Effect.provide(Receipts.layer),
          Effect.provideService(SqlClient.SqlClient, f.db.sql),
        );
        const claim = (id: string, worktree: string) =>
          store.claim({ id, kind: "terminal", worktree, owner: "fixture", holder: "{}" });
        expect((yield* claim("other", f.repo)).status).toBe("bound");
        expect((yield* claim("alias", NodePath.join(alias, "checkout"))).status).toBe("unbound");
        if (kind === "historical")
          f.db.db.exec("DELETE FROM jones_workspace_duty_identity WHERE claim_id='alias'");
        yield* Effect.promise(() => NodeFSP.unlink(alias));
        if (kind === "redirected")
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(alias);
            await NodeFSP.symlink(f.repo, NodePath.join(alias, "checkout"));
          });
        expect((yield* f.retire(p)).state).toBe("refused");
        expect(f.calls).toEqual([]);
        yield* store.releaseClaim("alias");
        f.target.clientRequestId = "released";
        expect((yield* f.propose()).state).toBe("proposed");
      }),
  );

  it.effect(
    "excludes new alias bindings and claims while an exact receipt holds the checkout",
    () =>
      Effect.gen(function* () {
        const f = yield* setup;
        const alias = NodePath.join(f.base, "alias");
        yield* Effect.promise(() => NodeFSP.symlink(f.base, alias));
        const worktree = NodePath.join(alias, "checkout");
        const store = yield* Receipts.Receipts.pipe(
          Effect.provide(Receipts.layer),
          Effect.provideService(SqlClient.SqlClient, f.db.sql),
        );
        const id = Agent.identify(scope, { ...f.target, action: "receipt" }).receiptId;
        yield* store.begin(yield* Effect.promise(() => exactIntent(f.input, id)));
        const registration = yield* store
          .claim({
            id: "registration",
            kind: "project-registration",
            worktree: NodePath.join(f.bound.git_dir, "logs"),
            owner: "other",
            holder: "{}",
          })
          .pipe(Effect.result);
        expect(registration).toMatchObject({ _tag: "Failure", failure: { reason: "retiring" } });
        const claim = yield* store
          .claim({ id: "new", kind: "terminal", worktree, owner: "alias", holder: "{}" })
          .pipe(Effect.result);
        expect(claim).toMatchObject({ _tag: "Failure", failure: { reason: "retiring" } });
        const birth = yield* events(f.db.sql, [
          {
            type: "thread.created",
            threadId: ThreadId.make("new"),
            payload: { worktreePath: worktree },
          } as never,
        ]).pipe(Effect.result);
        expect(birth).toMatchObject({ _tag: "Failure", failure: { reason: "retiring" } });
        expect(yield* store.claims(worktree)).toEqual([]);
        yield* store.writable(f.repo);
        yield* Effect.promise(() =>
          NodeFSP.rename(f.bound.git_dir, NodePath.join(f.base, "saved-admin")),
        );
        expect(yield* store.writable(f.bound.git_dir).pipe(Effect.flip)).toMatchObject({
          reason: "retiring",
        });
        f.db.db
          .prepare("DELETE FROM jones_workspace_retirement_receipts WHERE receipt_id=?")
          .run(id);
        expect(yield* store.writable(f.repo).pipe(Effect.flip)).toMatchObject({
          reason: "binding_changed",
        });
      }),
  );

  it.effect.each(["scheduled", "mcp", "server"] as const)(
    "rejects %s initiating prompts",
    (source) =>
      Effect.gen(function* () {
        const f = yield* setup;
        if (source === "scheduled") f.state.scheduled = true;
        else f.state.source = source;
        expect((yield* f.propose()).state).toBe("refused");
        expect(f.requests.size).toBe(0);
      }),
  );

  it.effect.each([
    "scheduled",
    "new user",
    "other answer",
    "changed origin",
    "agent-sent answer",
    "owner answer",
    "owner answer saved as the server",
  ] as const)("binds approval to the interactive run or its exact queued answer (%s)", (kind) =>
    Effect.gen(function* () {
      const f = yield* setup;
      const p = yield* f.propose();
      yield* f.answer(p, "Approve");
      if (kind !== "changed origin") {
        f.state.runId = "later";
        f.state.messageId = kind.includes("answer")
          ? "async-answer:" + (kind === "other answer" ? "other" : p.requestId)
          : "later";
        f.state.source =
          kind === "agent-sent answer" ? "mcp" : kind.endsWith("as the server") ? "server" : "web";
      }
      f.state.scheduled = kind === "scheduled" || kind === "changed origin";
      const legitimate = kind.startsWith("owner answer");
      expect((yield* f.propose()).state).toBe(legitimate ? "approved" : "refused");
      expect((yield* f.receipt()).state).toBe(legitimate ? "approved" : "refused");
      expect((yield* f.retire(p)).state).toBe(legitimate ? "retired" : "refused");
      expect(f.calls).toHaveLength(legitimate ? 1 : 0);
    }),
  );

  it.effect("rechecks the proposing prompt when the owner answers a pending question", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const p = yield* f.propose();
      f.state.scheduled = true;
      expect((yield* f.propose()).state).toBe("refused");
      yield* f.answer(p, "Approve");
      f.state.scheduled = false;
      expect((yield* f.retire(p)).state).toBe("refused");
      expect(f.calls).toEqual([]);
    }),
  );

  it.effect.each(["duplicate", "redirected backlink", "redirect after removal"] as const)(
    "requires a unique reciprocal registration and original admin absence (%s)",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const p = yield* f.propose();
        yield* f.answer(p, "Approve");
        const admin = f.bound.git_dir;
        if (kind === "redirect after removal") f.state.removal = "redirect";
        else
          yield* Effect.promise(async () => {
            const duplicate = NodePath.join(NodePath.dirname(admin), "conflict");
            await NodeFSP.cp(admin, duplicate, { recursive: true });
            if (kind === "duplicate")
              await NodeFSP.writeFile(NodePath.join(duplicate, "HEAD"), "ref: refs/heads/main\n");
            else
              await NodeFSP.writeFile(
                NodePath.join(admin, "gitdir"),
                NodePath.join(f.base, "other", ".git") + "\n",
              );
          });
        const result = yield* f.retire(p);
        const invoked = kind === "redirect after removal";
        expect(result.state).toBe(invoked ? "unknown" : "refused");
        expect(f.calls).toHaveLength(invoked ? 1 : 0);
        if (invoked) expect((yield* f.receipt(yield* f.start)).state).toBe("unknown");
      }),
  );

  it.effect("checks expiry after the durable restore plan and before the first recovery ref", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const git = (...args: string[]) => Effect.promise(() => command(f.worktree, args));
      const head = yield* git("rev-parse", "HEAD");
      const tip = yield* git(
        "commit-tree",
        yield* git("rev-parse", "HEAD^{tree}"),
        "-p",
        head,
        "-m",
        "orphan",
      );
      yield* git("update-ref", "HEAD", tip);
      yield* git("update-ref", "HEAD", head);
      const p = yield* f.propose();
      expect(p.risk).toContain("Create 1 recovery");
      yield* f.answer(p, "Approve");
      f.fault.expireAfterJournal = true;
      const result = yield* f.retire(p);
      expect(f.fault.expired).toBe(true);
      expect(yield* git("for-each-ref", "--format=%(refname)", "refs/retired-worktrees/")).toBe("");
      expect(result.state).toBe("refused");
      expect(f.calls).toEqual([]);
    }),
  );

  it.effect("stops at expiry between recovery refs and keeps the first effect excluded", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const git = (...args: string[]) => Effect.promise(() => command(f.worktree, args));
      const head = yield* git("rev-parse", "HEAD");
      const tree = yield* git("rev-parse", "HEAD^{tree}");
      for (const name of ["one", "two"]) {
        const tip = yield* git("commit-tree", tree, "-p", head, "-m", name);
        yield* git("update-ref", "HEAD", tip);
      }
      yield* git("update-ref", "HEAD", head);
      const p = yield* f.propose();
      expect(p.risk).toContain("Create 2 recovery");
      yield* f.answer(p, "Approve");
      const hook: GitHook = async (cwd, args, timeout, run) => {
        const result = await run(cwd, args, timeout);
        if (args[0] === "update-ref") f.fault.expired = true;
        return result;
      };
      gitHooks.set(f.repo, hook);
      gitHooks.set(f.worktree, hook);
      try {
        expect((yield* f.retire(p)).state).toBe("unknown");
        expect(
          (yield* git("for-each-ref", "--format=%(refname)", "refs/retired-worktrees/")).split(
            "\n",
          ),
        ).toEqual([expect.stringMatching(/\/0$/u)]);
        expect(f.calls).toEqual([]);
        expect((yield* f.receipt(yield* f.start)).state).toBe("unknown");
        expect(yield* Effect.promise(() => readReservation(f.bound))).not.toBeNull();
      } finally {
        gitHooks.delete(f.repo);
        gitHooks.delete(f.worktree);
      }
    }),
  );

  it("requires one unambiguous approval for the exact question", () => {
    expect(Agent.isApproval({ q: ["Approve"] }, "q")).toBe(true);
    expect(Agent.isApproval({ q: { answers: ["Approve"] } }, "q")).toBe(true);
    expect(Agent.isApproval({ q: ["Approve", "Deny"] }, "q")).toBe(false);
    expect(Agent.isApproval({ q: "Approve", other: "Approve" }, "q")).toBe(false);
    expect(Agent.isApproval({ other: "Approve" }, "q")).toBe(false);
  });

  it.effect.each(owedCheckouts)(
    "holds a completed thread's checkout while the thread holds %s",
    ([_name, owed]) =>
      Effect.gen(function* () {
        const f = yield* setup;
        const finished = {
          status: "completed",
          latestRunId: "finished",
          latestRunCompletedAt: DateTime.nowUnsafe(),
        };
        Object.assign(f.thread, finished, owed);
        expect(yield* f.propose()).toMatchObject({
          state: "refused",
          reasons: ["active_consumer"],
        });
        expect(f.requests.size).toBe(0);
        Object.assign(f.thread, finished, {
          pendingRuntimeRequest: null,
          pullRequests: [],
          pinnedAt: null,
        });
        f.target.clientRequestId = "unrelated";
        expect((yield* f.propose()).state).toBe("proposed");
      }),
  );
});

describe("storage cleanup idleness for a checkout its thread still owes", () => {
  it("keeps a plain completed, unpinned thread with nothing pending eligible", () => {
    expect(storageCleanupThreadIdle(completed(), OWED_NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(true);
  });

  it.each(owedCheckouts)("is not idle while the thread holds %s", (_name, owed) => {
    expect(storageCleanupThreadIdle(completed(owed), OWED_NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(
      false,
    );
  });

  it("lists every reason, and a deleted thread owes nothing", () => {
    expect(checkoutOwedListing(completed({ settledAt: owedSince }))).toEqual({
      checkoutOwed: false,
      checkoutOwedReasons: [],
    });
    // Unsettled alone is advisory: the plain completed thread above stays eligible.
    expect(checkoutOwedListing(completed())).toEqual({
      checkoutOwed: true,
      checkoutOwedReasons: ["unsettled"],
    });
    expect(
      checkoutOwedListing(
        completed({
          pendingRuntimeRequest: ownerRequest,
          pullRequests: [watchedPullRequest],
          pinnedAt: owedSince,
          runningSubagentCount: 1,
          blockedOnThreadWait: true,
        }),
      ).checkoutOwedReasons,
    ).toEqual([
      "pending_input",
      "pr_watch",
      "pinned",
      "live_or_queued_work",
      "pending_dependency",
      "unsettled",
    ]);
    expect(checkoutOwedListing(completed({ pinnedAt: owedSince, deletedAt: owedSince }))).toEqual({
      checkoutOwed: false,
      checkoutOwedReasons: [],
    });
  });

  it("does not count a watch on a dismissed stack link", () => {
    expect(
      storageCleanupThreadIdle(
        completed({ pullRequests: [{ ...watchedPullRequest, source: "stack-dismissed" }] }),
        OWED_NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(true);
  });
});

describe.concurrent("Settings Retire for a checkout a thread still needs", () => {
  const needs = [
    ["thread is waiting for an answer", { pendingRuntimeRequest: ownerRequest }],
    ["thread is watching a pull request", { pullRequests: [watchedPullRequest] }],
    ["thread is pinned", { pinnedAt: owedSince }],
    ["thread is waiting on another thread", { blockedOnThreadWait: true }],
    ["thread is running or has pending work", { runningSubagentCount: 1 }],
  ] as const satisfies ReadonlyArray<readonly [string, Partial<OrchestrationV2ThreadShell>]>;
  const nothingNeeded = {
    pendingRuntimeRequest: null,
    pullRequests: [],
    pinnedAt: null,
    blockedOnThreadWait: false,
    runningSubagentCount: 0,
  };
  type Fixture = Effect.Success<typeof setup>;
  const propose = (f: Fixture) => f.settings({ action: "propose" });
  const retire = (f: Fixture, fingerprint: string) =>
    f.settings({
      action: "retire",
      threadId,
      worktreePath: f.worktree,
      expectedFingerprint: fingerprint,
      coveredPaths: [],
    });
  const proposed = Effect.fn(function* (f: Fixture) {
    Object.assign(f.thread, { title: "Candidate" });
    const entry = (yield* propose(f)).entries[0]!;
    expect(entry.retirement).toMatchObject({ state: "proposed" });
    return entry.retirement!.fingerprint!;
  });
  const keptEntry = (reason: string, keptFor: object) => ({
    counts: { removed: 0, kept: 1, failed: 0 },
    entries: [
      {
        outcome: "kept",
        reason: reason.charAt(0).toUpperCase() + reason.slice(1),
        threadId,
        retirement: { keptFor: [keptFor] },
      },
    ],
  });

  it.effect.each(needs)("keeps it while the %s, then offers it again", ([reason, need]) =>
    Effect.gen(function* () {
      const f = yield* setup;
      const fingerprint = yield* proposed(f);
      Object.assign(f.thread, need);
      const kept = keptEntry(reason, { threadId, title: "Candidate", reason });
      const listed = yield* propose(f);
      expect(listed).toMatchObject(kept);
      expect(listed.entries[0]!.retirement).toMatchObject({ state: "held", fingerprint: null });
      expect(yield* retire(f, fingerprint)).toMatchObject(kept);
      expect(f.calls).toEqual([]);
      Object.assign(f.thread, nothingNeeded);
      expect(yield* proposed(f)).toBe(fingerprint);
    }),
  );

  it.effect("still retires a checkout whose thread has an open pull request nobody watches", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const { watch: _, ...unwatched } = watchedPullRequest;
      Object.assign(f.thread, { pullRequests: [unwatched] });
      const report = yield* retire(f, yield* proposed(f));
      expect(report.entries).toMatchObject([{ outcome: "removed" }]);
      expect(f.calls).toHaveLength(1);
    }),
  );

  it.effect.each(["same path", "folder inside", "link to it", "intermediate symlink"] as const)(
    "keeps it for another thread bound by the %s",
    (binding) =>
      Effect.gen(function* () {
        const f = yield* setup;
        let path = f.worktree;
        if (binding === "intermediate symlink") path = yield* bridgePath(f);
        else if (binding === "folder inside") path = NodePath.join(f.worktree, "nested");
        else if (binding === "link to it") {
          const link = NodePath.join(f.base, "alias");
          yield* Effect.promise(() => NodeFSP.symlink(f.worktree, link));
          path = link;
        }
        const fingerprint = yield* proposed(f);
        f.state.otherPath = path;
        f.state.otherThread = completed({ title: "Other", pinnedAt: owedSince });
        const kept = keptEntry("thread is pinned", {
          threadId: "other",
          title: "Other",
          reason: "thread is pinned",
        });
        const { entries } = yield* f.settings({ action: "propose", threadId });
        expect(entries).toMatchObject(kept.entries);
        expect(yield* retire(f, fingerprint)).toMatchObject(kept);
        expect(f.calls).toEqual([]);
      }),
  );

  it.effect.each(["thread", "folder"] as const)("keeps it when a bound %s cannot be read", (what) =>
    Effect.gen(function* () {
      const f = yield* setup;
      const fingerprint = yield* proposed(f);
      if (what === "thread") f.state.unreadableThread = true;
      else {
        const dangling = NodePath.join(f.base, "dangling");
        yield* Effect.promise(() => NodeFSP.symlink(NodePath.join(f.base, "gone"), dangling));
        f.state.otherPath = dangling;
      }
      const kept =
        what === "thread"
          ? keptEntry("thread could not be read", { threadId, title: null })
          : keptEntry("thread's folder could not be checked", { threadId: "other", title: null });
      const { entries } = yield* f.settings({ action: "propose", threadId });
      expect(entries).toMatchObject(kept.entries);
      expect(yield* retire(f, fingerprint)).toMatchObject(kept);
      expect(f.calls).toEqual([]);
    }),
  );

  it.effect("keeps it when the threads bound to it cannot be listed", () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const fingerprint = yield* proposed(f);
      for (const run of [propose(f), retire(f, fingerprint)]) {
        // The report's own listing succeeds; the check's listing does not.
        f.state.pathListings = 1;
        expect((yield* run).entries).toMatchObject([
          { outcome: "kept", retirement: { reasonCodes: ["checkout_need_unavailable"] } },
        ]);
      }
      expect(f.calls).toEqual([]);
    }),
  );
});

// Tests below spy on shared module exports (Removal.*, NodeFSP.*) and must run sequentially.
describe("agent retirement (spied)", () => {
  it.effect("keeps a deregistered agent intent out of Settings residue removal after restart", () =>
    Effect.gen(function* () {
      const { f, p, root } = yield* withOutput;
      f.fault.interrupt = true;
      f.state.removal = "deregister";
      expect((yield* f.retire(p)).state).toBe("unknown");
      f.fault.interrupt = false;
      const changed = NodePath.join(root, "new.txt");
      yield* Effect.promise(() => NodeFSP.writeFile(changed, "new work"));
      const id = Agent.identify(scope, { ...f.target, action: "receipt" }).receiptId;
      const chmod = vi
        .spyOn(Removal, "makeRootsWritable")
        .mockResolvedValue({ changed: 0, skipped: [] });
      const remove = vi.spyOn(Removal, "removeTree").mockResolvedValue({ removed: 0 });
      try {
        const request = { threadId, worktreePath: f.worktree };
        const proposal = yield* f.settings({ ...request, action: "propose" });
        const result = yield* f.settings({
          ...request,
          action: "retire",
          expectedFingerprint: id,
          coveredPaths: [],
        });
        expect(chmod).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(proposal.entries[0]?.retirement?.fingerprint).toBeNull();
        expect(result.entries[0]?.retirement?.state).toBe("held");
        expect(yield* Effect.promise(() => NodeFSP.readFile(changed, "utf8"))).toBe("new work");
        expect(yield* Effect.promise(() => readReservation(f.bound))).toMatchObject({
          receipt: id,
        });
        expect((yield* f.receipt(yield* f.start)).state).toBe("unknown");
      } finally {
        chmod.mockRestore();
        remove.mockRestore();
      }
    }),
  );

  describe("Settings Retire for a checkout a thread still needs (spied)", () => {
    type Fixture = Effect.Success<typeof setup>;
    const propose = (f: Fixture) => f.settings({ action: "propose" });
    const retire = (f: Fixture, fingerprint: string) =>
      f.settings({
        action: "retire",
        threadId,
        worktreePath: f.worktree,
        expectedFingerprint: fingerprint,
        coveredPaths: [],
      });
    const proposed = Effect.fn(function* (f: Fixture) {
      Object.assign(f.thread, { title: "Candidate" });
      const entry = (yield* propose(f)).entries[0]!;
      expect(entry.retirement).toMatchObject({ state: "proposed" });
      return entry.retirement!.fingerprint!;
    });
    const keptEntry = (reason: string, keptFor: object) => ({
      counts: { removed: 0, kept: 1, failed: 0 },
      entries: [
        {
          outcome: "kept",
          reason: reason.charAt(0).toUpperCase() + reason.slice(1),
          threadId,
          retirement: { keptFor: [keptFor] },
        },
      ],
    });

    it.effect(
      "keeps a differently cased intermediate checkout on a case-insensitive filesystem",
      () =>
        Effect.gen(function* () {
          const f = yield* setup;
          const upper = NodePath.join(f.base, "CHECKOUT");
          const path = yield* bridgePath(f, upper);
          if (!(yield* Effect.promise(() => Filesystem.exists(upper)))) {
            // On a case-sensitive host the same spelling can name a genuinely different directory.
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(upper);
              await NodeFSP.symlink(f.repo, NodePath.join(upper, "bridge"));
            });
            expect(
              yield* Effect.promise(() => Filesystem.dependsOnCheckout(path, [f.worktree])),
            ).toBe(false);
          }
          f.state.otherPath = path;
          f.state.otherThread = completed({ title: "Other", pinnedAt: owedSince });
          // Both spellings now identify one directory. The final realpath is still the outside repo.
          const lstat = NodeFSP.lstat;
          const stat = vi
            .spyOn(NodeFSP, "lstat")
            .mockImplementation((name, options) =>
              lstat(name === upper ? f.worktree : name, options),
            );
          try {
            const report = yield* f.settings({ action: "propose", threadId });
            expect(report).toMatchObject(
              keptEntry("thread is pinned", { threadId: "other", title: "Other" }),
            );
            expect(
              yield* Effect.promise(() => Filesystem.dependsOnCheckout(path, [f.worktree])),
            ).toBe(true);
          } finally {
            stat.mockRestore();
          }
        }),
    );

    it.effect("walks each distinct binding once across a bulk proposal", () =>
      Effect.gen(function* () {
        const f = yield* setup;
        Object.assign(f.thread, { pinnedAt: owedSince });
        const alias = NodePath.join(f.base, "alias");
        yield* Effect.promise(() => NodeFSP.symlink(f.worktree, alias));
        f.state.otherPath = alias;
        f.state.extraBindings.push({ threadId: ThreadId.make("duplicate"), worktreePath: alias });
        for (let i = 0; i < 8; i++) {
          const worktreePath = NodePath.join(f.base, `checkout-${i}`);
          yield* Effect.promise(() => NodeFSP.mkdir(worktreePath));
          f.state.extraBindings.push({ threadId: ThreadId.make(`thread-${i}`), worktreePath });
        }
        const readlink = vi.spyOn(NodeFSP, "readlink");
        const realpath = vi.spyOn(NodeFSP, "realpath");
        try {
          const { entries } = yield* propose(f);
          expect(entries[0]?.retirement?.keptFor?.map((t) => t.threadId)).toEqual([
            threadId,
            "other",
            "duplicate",
          ]);
          expect(entries.slice(2).map((entry) => entry.retirement?.keptFor?.length)).toEqual(
            Array(8).fill(1),
          );
          expect(readlink.mock.calls.filter(([path]) => path === alias)).toHaveLength(1);
          // Allow one root lookup and up to two physical path checks per binding, including links.
          expect(realpath.mock.calls.length).toBeLessThanOrEqual(3 * entries.length);
        } finally {
          realpath.mockRestore();
          readlink.mockRestore();
        }
      }),
    );

    it.effect.each(["the same thread", "another thread"] as const)(
      "looks again right before removal and keeps it when %s is pinned meanwhile",
      (who) =>
        Effect.gen(function* () {
          const f = yield* setup;
          const fingerprint = yield* proposed(f);
          // The last step before Git removes the checkout.
          const lastStep = vi.spyOn(Removal, "makeRootsWritable").mockImplementation(async () => {
            if (who === "the same thread") Object.assign(f.thread, { pinnedAt: owedSince });
            else {
              f.state.otherPath = f.worktree;
              f.state.otherThread = completed({ title: "Other", pinnedAt: owedSince });
            }
            return { changed: 0, skipped: [] };
          });
          try {
            const report = yield* retire(f, fingerprint);
            expect(lastStep).toHaveBeenCalledOnce();
            expect(f.calls).toEqual([]);
            expect(report).toMatchObject(
              keptEntry("thread is pinned", {
                threadId: who === "the same thread" ? threadId : "other",
              }),
            );
            expect(yield* Effect.promise(() => readReservation(f.bound))).toBeNull();
          } finally {
            lastStep.mockRestore();
          }
        }),
    );
  });
});
