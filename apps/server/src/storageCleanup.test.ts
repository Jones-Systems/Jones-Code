/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases in this upstream suite were written with service mocks before this rule */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- routes Linux test execFile spawns through the suite proxy process.
import type * as NodeChildProcess from "node:child_process";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { GitCommandError } from "@t3tools/contracts/git";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { vi } from "vite-plus/test";
import * as Sqlite from "./persistence/Sqlite.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import {
  CheckpointScopeId,
  EventId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  CommandId,
  trimAsciiWhitespace,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type WorktreeKeepWhen,
  type StorageCleanupSettings,
  ServerSettingsError,
  type StorageCleanupReportEntry,
} from "@t3tools/contracts/settings";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "./config.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Settings from "./serverSettings.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { ServerActivation } from "./serverActivation.ts";
import { withTurnStartLease } from "./workspace/workspaceLease.ts";
import { assert, beforeAll, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { storageCleanupPullRequestMerged, storageCleanupThreadIdle } from "./storageCleanup.ts";
import { NativeObservations } from "./jones/workspaceRetirement/NativeObservations.ts";
import { LifecycleRegistry } from "./jones/workspaceLifecycle/RegistryCli.ts";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Receipts from "./orchestration-v2/CommandReceiptStore.ts";
import { runMigrations } from "./persistence/Migrations.ts";
import { makeDeletionAdmission } from "./jones/cleanup/DeletionAdmission.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as SupersededTerminalTrace from "./jones/orchestration/SupersededTerminalTrace.ts";
import { ReadPriority } from "@t3tools/shared/jones/sqliteReadPriority";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;
const encodeCleanupAppThreadJson = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2AppThread),
);

// Route Linux execFile calls inside the worker through the suite-scoped proxy spawner so
// concurrent cleanup tests do not fork the Vitest worker and contend on kernel page tables.
const proxyExecFileRef = vi.hoisted(() => ({
  run: undefined as
    | ((
        file: string,
        args: ReadonlyArray<string>,
        options: NodeChildProcess.ExecFileOptions,
        callback: (
          error: NodeChildProcess.ExecFileException | null,
          stdout: string | Buffer,
          stderr: string | Buffer,
        ) => void,
      ) => void)
    | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const { promisify } = await import("node:util");
  const execFile = ((file: string, ...rest: Array<unknown>) => {
    const proxyRun = proxyExecFileRef.run;
    if (proxyRun === undefined) {
      return (actual.execFile as (...args: Array<unknown>) => unknown)(file, ...rest);
    }
    const [argsOrOptionsOrCb, optionsOrCb, maybeCb] = rest;
    let args: ReadonlyArray<string> = [];
    let options: NodeChildProcess.ExecFileOptions = {};
    let callback:
      | ((
          error: NodeChildProcess.ExecFileException | null,
          stdout: string | Buffer,
          stderr: string | Buffer,
        ) => void)
      | undefined;
    if (Array.isArray(argsOrOptionsOrCb)) {
      args = argsOrOptionsOrCb as ReadonlyArray<string>;
      if (typeof optionsOrCb === "function") {
        callback = optionsOrCb as typeof callback;
      } else {
        options = (optionsOrCb as NodeChildProcess.ExecFileOptions | undefined) ?? {};
        if (typeof maybeCb === "function") callback = maybeCb as typeof callback;
      }
    } else if (typeof argsOrOptionsOrCb === "function") {
      callback = argsOrOptionsOrCb as typeof callback;
    } else if (argsOrOptionsOrCb !== undefined && argsOrOptionsOrCb !== null) {
      options = argsOrOptionsOrCb as NodeChildProcess.ExecFileOptions;
      if (typeof optionsOrCb === "function") callback = optionsOrCb as typeof callback;
    } else if (typeof optionsOrCb === "function") {
      callback = optionsOrCb as typeof callback;
    } else if (optionsOrCb !== undefined && optionsOrCb !== null) {
      options = optionsOrCb as NodeChildProcess.ExecFileOptions;
      if (typeof maybeCb === "function") callback = maybeCb as typeof callback;
    }
    if (callback === undefined || options.signal !== undefined || options.shell) {
      return (actual.execFile as (...args: Array<unknown>) => unknown)(file, ...rest);
    }
    proxyRun(file, args, options, callback);
    return undefined;
  }) as typeof actual.execFile;
  Object.defineProperty(execFile, promisify.custom, {
    value: (...args: Array<unknown>) => {
      const { promise, resolve, reject } = Promise.withResolvers<{
        stdout: string | Buffer;
        stderr: string | Buffer;
      }>();
      const child = (execFile as (...callArgs: Array<unknown>) => unknown)(
        ...args,
        (
          error: NodeChildProcess.ExecFileException | null,
          stdout: string | Buffer,
          stderr: string | Buffer,
        ) => {
          if (error !== null) {
            Object.assign(error, { stdout, stderr });
            reject(error);
          } else {
            resolve({ stdout, stderr });
          }
        },
      );
      return Object.assign(promise, { child });
    },
  });
  return { ...actual, execFile };
});

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

describe("V2 storage cleanup eligibility", () => {
  const candidate = () => shell({ branch: "feature", worktreePath: "/worktrees/feature" });

  it("allows an idle worktree and rejects the project checkout", () => {
    expect(storageCleanupThreadIdle(candidate(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(true);
    expect(storageCleanupThreadIdle(shell(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(false);
  });

  it.each(["running"] as const)("retains a worktree while its thread is %s", (status) => {
    expect(
      storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS, DEFAULT_SERVER_SETTINGS),
    ).toBe(false);
  });

  it.each(["completed"] as const)("retains %s while background work is pending", (status) => {
    expect(
      storageCleanupThreadIdle(
        {
          ...candidateWithStatus(status),
          pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
        },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it.each(["completed"] as const)("retains %s while a runtime request is pending", (status) => {
    expect(
      storageCleanupThreadIdle(
        {
          ...candidateWithStatus(status),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-1"),
            kind: "command",
            createdAt: at(0),
          },
        },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it("retains an active run even if the shell status is idle", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), activeRunId: RunId.make("run") },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it("retains a queued prompt before the new run has been projected", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), latestUserMessageAt: at(-1_000) },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it.each([
    { name: "snoozed until a future reset", snooze: true, resetIn: DAY_MS, idle: false },
    { name: "set to auto-resume", autoResume: true, resetIn: DAY_MS, idle: false },
    { name: "with recovery turned off", resetIn: DAY_MS, idle: true },
    { name: "auto-resuming after the reset", autoResume: true, resetIn: -1_000, idle: false },
    { name: "snoozed past its reset", snooze: true, resetIn: -1_000, idle: true },
    {
      name: "settled with an auto-resume pending",
      autoResume: true,
      settled: true,
      resetIn: -1_000,
      idle: true,
    },
    { name: "not yet armed by the recovery worker", armed: false, resetIn: DAY_MS, idle: false },
    {
      name: "not yet armed, auto-resume after reset",
      armed: false,
      autoResumeSetting: true,
      resetIn: -1_000,
      idle: false,
    },
    {
      name: "never armed because its reset is days overdue",
      armed: false,
      autoResumeSetting: true,
      resetIn: -5 * DAY_MS,
      idle: true,
    },
    {
      name: "not armed with recovery settings off",
      armed: false,
      settingsOff: true,
      resetIn: DAY_MS,
      idle: true,
    },
    ...(["missing", "expired"] as const).flatMap((providerReset) => [
      {
        name: `with the provider reset ${providerReset} and an armed retry`,
        providerReset,
        autoResume: true,
        resetIn: 120_000,
        idle: false,
      },
      {
        name: `with the provider reset ${providerReset} and a cancelled retry`,
        providerReset,
        resetIn: 120_000,
        idle: true,
      },
    ]),
  ])(
    "treats a usage-limited thread $name as idle: $idle",
    ({
      autoResume = false,
      snooze = false,
      armed = true,
      autoResumeSetting = false,
      settled,
      settingsOff,
      providerReset,
      resetIn,
      idle,
    }: {
      autoResume?: boolean;
      snooze?: boolean;
      armed?: boolean;
      autoResumeSetting?: boolean;
      settled?: boolean;
      settingsOff?: boolean;
      providerReset?: "missing" | "expired";
      resetIn: number;
      idle: boolean;
    }) => {
      const runId = RunId.make("run-1");
      const resetAt = DateTime.formatIso(at(resetIn));
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus("failed"),
            latestRunId: runId,
            lastErrorClass: "usage_limit",
            usageLimitResetAt:
              providerReset === "missing"
                ? null
                : providerReset === "expired"
                  ? DateTime.formatIso(at(-11 * DAY_MS))
                  : resetAt,
            settledOverride: settled ? "settled" : null,
            limitRecovery: armed ? { runId, resetAt, autoResume, snooze } : null,
          },
          NOW_MS,
          { autoResumeLimitedThreads: autoResumeSetting, snoozeLimitedThreads: !settingsOff },
        ),
      ).toBe(idle);
    },
  );

  function candidateWithStatus(status: OrchestrationV2ThreadShell["status"]) {
    return { ...candidate(), status };
  }
});

describe("merged pull request cleanup", () => {
  const HEAD_SHA = "a".repeat(40);
  const integrated = {
    branch: "feature",
    defaultBranch: "main",
    headSha: HEAD_SHA,
    integrated: true,
  };
  const squashed = { ...integrated, integrated: false };
  const pullRequest = (
    overrides: Partial<NonNullable<Parameters<typeof storageCleanupPullRequestMerged>[0]>> = {},
  ) => ({
    state: "merged" as const,
    headRef: "feature",
    baseRef: "main",
    headSha: HEAD_SHA,
    ...overrides,
  });

  it("removes a worktree whose head reached the default branch through a merged pull request", () => {
    expect(storageCleanupPullRequestMerged(pullRequest({ headSha: null }), integrated)).toBe(true);
  });

  it("removes a squash-merged worktree when the pull request names its exact head", () => {
    expect(storageCleanupPullRequestMerged(pullRequest(), squashed)).toBe(true);
  });

  it("removes a squash-merged fork pull request T3 checked out under its own branch name", () => {
    expect(
      storageCleanupPullRequestMerged(pullRequest({ headRef: "contributor/fix" }), {
        ...squashed,
        branch: "t3code/pr-7/contributor/fix",
        checkedOut: true,
      }),
    ).toBe(true);
  });

  it.each([
    ["has a later commit than the merged head", { headSha: "c".repeat(40) }],
    ["was merged into a release branch", { baseRef: "release" }],
    ["belongs to a different branch", { headRef: "other" }],
    ["is still open", { state: "open" }],
  ] as const)("keeps a squash worktree whose pull request %s", (_name, overrides) => {
    expect(storageCleanupPullRequestMerged(pullRequest(overrides), squashed)).toBe(false);
  });

  it("keeps a worktree with no pull request, or one that is not merged", () => {
    expect(storageCleanupPullRequestMerged(null, squashed)).toBe(false);
    expect(storageCleanupPullRequestMerged(null, integrated)).toBe(false);
    expect(storageCleanupPullRequestMerged(pullRequest({ state: "open" }), integrated)).toBe(false);
  });
});

const allocatedBytes = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map((stat) =>
      Option.getOrElse(
        Option.map(stat.blocks, (blocks) => Number(blocks) * 512),
        () => Number(stat.size),
      ),
    ),
  );

const baseCleanupServicesLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const makeCleanupServices = Effect.gen(function* () {
  const base = yield* Layer.build(baseCleanupServicesLayer);
  if ((yield* HostProcess.Platform) !== "linux") return { services: base, proxySpawner: undefined };
  const proxy = yield* Layer.build(
    NodeChildProcessSpawner.layerProxyProcess({
      executable: yield* HostProcess.ExecutablePath,
      env: {
        ...(yield* HostProcess.Environment),
        ELECTRON_RUN_AS_NODE: "1",
        NODE_OPTIONS: undefined,
        WATCH_REPORT_DEPENDENCIES: undefined,
      },
    }).pipe(Layer.provide(Layer.succeedContext(base))),
  ).pipe(Effect.option);
  if (Option.isNone(proxy)) return { services: base, proxySpawner: undefined };
  const proxySpawner = Context.get(proxy.value, ChildProcessSpawner.ChildProcessSpawner);
  return {
    services: Context.add(base, ChildProcessSpawner.ChildProcessSpawner, proxySpawner),
    proxySpawner,
  };
});

const makeProxyExecFileRunner =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  (
    file: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.ExecFileOptions,
    callback: (
      error: NodeChildProcess.ExecFileException | null,
      stdout: string | Buffer,
      stderr: string | Buffer,
    ) => void,
  ) => {
    const cwd =
      options.cwd === undefined
        ? undefined
        : typeof options.cwd === "string"
          ? options.cwd
          : options.cwd.pathname;
    const maxBuffer = options.maxBuffer ?? 1024 * 1024;
    const encoding = options.encoding;
    const collectStream = <E>(stream: Stream.Stream<Uint8Array, E>) =>
      Stream.runFoldEffect(
        stream,
        () => ({ chunks: [] as Array<Buffer>, total: 0 }),
        (acc, chunk) => {
          const nextTotal = acc.total + chunk.byteLength;
          if (nextTotal > maxBuffer) {
            return Effect.fail(
              Object.assign(new Error("maxBuffer length exceeded"), {
                code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
              }),
            );
          }
          acc.chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          acc.total = nextTotal;
          return Effect.succeed(acc);
        },
      ).pipe(Effect.map((acc) => Buffer.concat(acc.chunks, acc.total)));

    const command = ChildProcess.make(file, [...args], {
      ...(cwd === undefined ? {} : { cwd }),
      ...(options.env === undefined ? {} : { env: options.env, extendEnv: false }),
      ...(typeof options.killSignal === "string"
        ? { killSignal: options.killSignal as ChildProcess.Signal }
        : {}),
    });

    const program = Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(command);
        const [stdoutBuf, stderrBuf, exitStatus] = yield* Effect.all(
          [collectStream(handle.stdout), collectStream(handle.stderr), handle.exitStatus],
          { concurrency: "unbounded" },
        );
        return { stdoutBuf, stderrBuf, exitStatus };
      }),
    );

    const timed =
      options.timeout !== undefined && options.timeout > 0
        ? program.pipe(
            Effect.timeoutOrElse({
              duration: options.timeout,
              orElse: () =>
                Effect.fail(
                  Object.assign(new Error(`Command timed out: ${file}`), {
                    killed: true,
                    signal: options.killSignal ?? "SIGTERM",
                    code: null,
                  }),
                ),
            }),
          )
        : program;

    const format = (buf: Buffer): string | Buffer =>
      encoding === "buffer" || encoding === null
        ? buf
        : buf.toString((encoding as BufferEncoding | undefined) ?? "utf8");

    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Node execFile callback bridge to the suite proxy spawner.
    void Effect.runPromiseExit(timed).then((exit) => {
      if (Exit.isSuccess(exit)) {
        const { stdoutBuf, stderrBuf, exitStatus } = exit.value;
        const stdout = format(stdoutBuf);
        const stderr = format(stderrBuf);
        const stdoutText = stdoutBuf.toString("utf8");
        const stderrText = stderrBuf.toString("utf8");
        const cmd = args.length > 0 ? `${file} ${args.join(" ")}` : file;
        if (exitStatus._tag === "Exited" && Number(exitStatus.code) === 0) {
          callback(null, stdout, stderr);
        } else if (exitStatus._tag === "Signaled") {
          const message = stderrText
            ? `Command failed: ${cmd}\n${stderrText}`
            : `Command failed: ${cmd}`;
          const error: NodeChildProcess.ExecFileException = Object.assign(new Error(message), {
            code: null,
            killed: true,
            signal: exitStatus.signal as NodeJS.Signals,
            cmd,
            stdout: stdoutText,
            stderr: stderrText,
          });
          callback(error, stdout, stderr);
        } else {
          const message = stderrText
            ? `Command failed: ${cmd}\n${stderrText}`
            : `Command failed: ${cmd}`;
          const error = Object.assign(new Error(message), {
            code: Number(exitStatus.code),
            killed: false,
            signal: null,
            cmd,
            stdout: stdoutText,
            stderr: stderrText,
          }) as unknown as NodeChildProcess.ExecFileException;
          callback(error, stdout, stderr);
        }
      } else {
        const cause = exit.cause;
        const failReason = cause.reasons.find((reason) => "error" in reason);
        const dieReason = cause.reasons.find((reason) => "defect" in reason);
        const raw =
          failReason !== undefined
            ? failReason.error
            : dieReason !== undefined
              ? dieReason.defect
              : new Error(String(cause));
        const unwrapped =
          PlatformError.isPlatformError(raw) && raw.reason.cause instanceof Error
            ? raw.reason.cause
            : raw;
        const err = (
          unwrapped instanceof Error ? unwrapped : new Error(String(unwrapped))
        ) as NodeChildProcess.ExecFileException;
        callback(err, format(Buffer.alloc(0)), format(Buffer.alloc(0)));
      }
    });
  };

let cleanupServicesLayer: typeof baseCleanupServicesLayer = baseCleanupServicesLayer;

const cleanupTestLayer = Layer.suspend(() =>
  GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-cleanup-" })),
    Layer.provideMerge(cleanupServicesLayer),
  ),
);

// GitCommandError keeps stderr out of its message; a setup step that fails names Git's reason.
const cleanupCommand =
  (git: GitVcsDriver.GitVcsDriver["Service"]) => (cwd: string, args: string[], stdin?: string) =>
    git
      .execute({
        operation: "cleanup-test",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.filterOrFail(
          (result) => result.exitCode === 0,
          (result) =>
            new GitCommandError({
              operation: "cleanup-test",
              command: `git ${args.join(" ")}`,
              cwd,
              detail: `exit ${result.exitCode}: ${result.stderr}`,
            }),
        ),
      );

// Each fixture opens a private in-memory database. The first one runs the migrations
// and snapshots the image; later ones restore a copy of that migrated image without
// repeating migration checks. No fixture shares a connection or rows with another.
const retirementDatabaseLayer = Layer.fresh(
  NodeSqliteClient.layerMemory(
    Layer.effectDiscard(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const migrated = yield* sql`
          SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jones_sql_migrations'
        `;
        if (migrated.length === 0) yield* runMigrations();
      }),
    ),
  ),
);

// Each test copies the template repository and linked worktree with rewritten gitdir links.
let cleanupRepo: string;
let cleanupWorktree: string;
beforeAll(() =>
  Effect.gen(function* () {
    const { services, proxySpawner } = yield* makeCleanupServices;
    cleanupServicesLayer = Layer.succeedContext(services);
    if (proxySpawner !== undefined) {
      proxyExecFileRef.run = makeProxyExecFileRunner(proxySpawner);
    }
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        proxyExecFileRef.run = undefined;
        cleanupServicesLayer = baseCleanupServicesLayer;
      }),
    );
    // Warm both migration templates once before concurrent suites start so workers do not
    // redundantly execute the full migration chain in parallel.
    yield* Effect.scoped(Layer.build(retirementDatabaseLayer));
    yield* Effect.scoped(Layer.build(Sqlite.layerMemory));
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const command = cleanupCommand(yield* GitVcsDriver.GitVcsDriver);
      const templateRoot = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-template-" }),
      );
      cleanupRepo = `${templateRoot}/repo`;
      cleanupWorktree = `${templateRoot}/feature`;
      yield* fs.makeDirectory(cleanupRepo, { recursive: true });
      yield* command(cleanupRepo, ["init", "-b", "main", "--template="]);
      yield* command(cleanupRepo, ["config", "user.email", "cleanup@example.test"]);
      yield* command(cleanupRepo, ["config", "user.name", "Cleanup test"]);
      yield* command(cleanupRepo, ["config", "maintenance.auto", "false"]);
      yield* command(cleanupRepo, ["config", "worktree.useRelativePaths", "false"]);
      yield* fs.writeFileString(`${cleanupRepo}/tracked.txt`, "original\n");
      yield* fs.writeFileString(`${cleanupRepo}/.gitignore`, ".env\ndist/\nnode_modules/\n");
      yield* command(cleanupRepo, ["add", "."]);
      yield* command(cleanupRepo, ["commit", "-m", "initial"]);
      yield* command(cleanupRepo, [
        "-c",
        "worktree.useRelativePaths=false",
        "worktree",
        "add",
        "-b",
        "feature",
        cleanupWorktree,
      ]);
      cleanupWorktree = yield* fs.realPath(cleanupWorktree);
    }).pipe(Effect.provide(cleanupTestLayer));
  }),
);

const cleanupFixture = (
  storageCleanup: StorageCleanupSettings = {
    ...DEFAULT_SERVER_SETTINGS.storageCleanup,
    worktreeAfterDays: 8,
    worktreeOnDelete: true,
  },
  sqlOverride?: SqlClient.SqlClient,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-repo-" }));
    const command = cleanupCommand(git);
    yield* fs.copy(cleanupRepo, repo);
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
    const worktree = `${config.worktreesDir}/feature`;
    yield* fs.copy(cleanupWorktree, worktree);
    const canonicalWorktree = yield* fs.realPath(worktree);
    const replacePath = (text: string, from: string, to: string) =>
      text.replaceAll(from, to).replaceAll(from.replaceAll("\\", "/"), to.replaceAll("\\", "/"));
    const worktreeGitFile = yield* fs.readFileString(`${worktree}/.git`);
    yield* fs.writeFileString(`${worktree}/.git`, replacePath(worktreeGitFile, cleanupRepo, repo));
    const adminGitdirPath = `${repo}/.git/worktrees/feature/gitdir`;
    const adminGitdir = yield* fs.readFileString(adminGitdirPath);
    yield* fs.writeFileString(
      adminGitdirPath,
      replacePath(adminGitdir, cleanupWorktree, canonicalWorktree),
    );
    let settings: import("@t3tools/contracts/settings").ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      storageCleanup,
    };
    let threads = [shell({ branch: "feature", worktreePath: worktree })];
    let deletedThreads: OrchestrationV2ThreadShell[] = [];
    let storedWorktreePaths: string[] = [worktree];
    let projectRoots = [repo];
    let editBeforeRemoval = false;
    let lockBeforeRemoval = false;
    let pendingSettleThreadIds: ReadonlyArray<string> = [];
    let openSessionCwd: string | null = null;
    let sessionLive = true;
    let onLiveCheck: Effect.Effect<void> = Effect.void;
    let scheduledThreadIds: string[] = [];
    let branchPullRequests: Record<string, GitManager.GitBranchPullRequest> = {};
    let duringPullRequestLookup: (cwd: string) => Effect.Effect<unknown> = () => Effect.void;
    let fullStatusCalls = 0;
    let statusCommands = 0;
    let worktreeRemovalCalls = 0;
    const removalArgs: string[][] = [];
    const deletionRefusals: string[] = [];
    let qualifiedDeletions = 0;
    let gitInspections = 0;
    const worktreeListCalls: Array<{
      cwd: string;
      include: Parameters<GitVcsDriver.GitVcsDriver["Service"]["listWorktreePaths"]>[1];
    }> = [];
    let snapshotReads = 0;
    const snapshotReadPriorities: string[] = [];
    let settingsFailure: ServerSettingsError | null = null;
    let settingsReads = 0;
    let threadReadFailure: ThreadId | null = null;
    let projectReadFailure: ProjectId | null = null;
    let findTaskFolder: TaskFolders.TaskFolders["Service"]["find"] = () => Effect.succeed(null);
    let terminals: TerminalSummary[] = [];
    let events: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty;
    const notices: Array<{ threadId: ThreadId; message: string }> = [];
    const threadCommands = yield* ThreadCommandExecutor.make;
    const activated = yield* Deferred.make<void>();
    const lifetime = yield* Effect.scope;
    const fixturePath = yield* Path.Path;
    // The real durable deletion owner shares the retirement database so retained
    // readbacks compare the actual transaction's retiring row. Report metadata
    // queries below retain their lightweight synthetic projection adapter.
    const deletionOwner = yield* Effect.cached(
      Effect.gen(function* () {
        const context = yield* Layer.build(
          Receipts.layer.pipe(
            Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, retirementSql)),
          ),
        );
        return yield* Effect.gen(function* () {
          // retirementSql is migrated when the fixture opens it, below.
          const sql = yield* SqlClient.SqlClient;
          const receipts = yield* Receipts.CommandReceiptStoreV2;
          for (const [index, thread] of deletedThreads.entries()) {
            const timestamp = DateTime.formatIso(thread.createdAt);
            const deletedAt = DateTime.formatIso(thread.deletedAt!);
            const commandId = CommandId.make(`cleanup-delete-${thread.id}`);
            const payload = JSON.stringify({
              id: thread.id,
              projectId: thread.projectId,
              createdAt: timestamp,
              deletedAt,
              worktreePath: thread.worktreePath,
              branch: thread.branch,
            });
            yield* sql`INSERT OR IGNORE INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES(${thread.projectId},'cleanup',${repo},'[]',${timestamp},${timestamp})`;
            yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,deleted_at,payload_json) VALUES(${thread.id},${thread.projectId},'cleanup','codex','local','default',${timestamp},${timestamp},${deletedAt},${payload})`;
            const sequence = index * 2 + 1;
            for (const [offset, eventType, body] of [
              [0, "thread.created", JSON.stringify({ ...JSON.parse(payload), deletedAt: null })],
              [1, "thread.deleted", payload],
            ] as const) {
              yield* sql`INSERT INTO orchestration_events(sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json,application_event_version) VALUES(${sequence + offset},${`cleanup-${eventType}-${thread.id}`},'thread',${thread.id},${offset + 1},${eventType},${deletedAt},${offset ? commandId : null},'client',${body},'{}',2)`;
            }
            yield* receipts.upsert({
              commandId,
              threadId: thread.id,
              commandType: "thread.delete",
              acceptedAt: thread.deletedAt!,
              resultSequence: sequence + 1,
              status: "accepted",
              error: null,
            });
          }
          for (const child of threads.filter((entry) => entry.deletedAt === null)) {
            const payload = yield* encodeCleanupAppThreadJson({
              ...child,
              lastVisitedAt: child.lastVisitedAt ?? null,
            });
            const timestamp = DateTime.formatIso(child.createdAt);
            yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,deleted_at,payload_json) VALUES(${child.id},${child.projectId},${child.title},'codex','local','default',${timestamp},${timestamp},NULL,${payload})`;
          }
          const owner = yield* makeDeletionAdmission;
          return {
            ...owner,
            inspectBindings: () =>
              sql<{
                binding_json: string;
              }>`SELECT binding_json FROM jones_deletion_worktree_admissions ORDER BY effect_id`,
          };
        }).pipe(Effect.provide(context));
      }).pipe(Effect.provideService(Scope.Scope, lifetime)),
    );
    const withDeletionOwner = <A, E>(
      run: (owner: Effect.Success<typeof deletionOwner>) => Effect.Effect<A, E, Path.Path>,
    ) =>
      deletionOwner.pipe(
        Effect.flatMap(run),
        Effect.provideService(Path.Path, fixturePath),
        Effect.mapError((cause) => new EventSink.EventSinkWriteError({ eventCount: 0, cause })),
      );
    // Synthetic policy fixture: the scoped common store is declared durable and
    // has no external workloads/output obligations. Real filesystem, Git removal,
    // retirement transactions, claims, receipts and disposal journal still execute.
    const retirementContext = yield* Layer.build(retirementDatabaseLayer);
    const retirementSql = Context.get(retirementContext, SqlClient.SqlClient);
    const synchronizeSettlementFacts = Effect.gen(function* () {
      for (const thread of [...threads, ...deletedThreads]) {
        if (thread.settledAt === null || thread.worktreePath === null) continue;
        const at = DateTime.formatIso(thread.settledAt);
        yield* retirementSql`INSERT OR IGNORE INTO jones_workspace_retirement_intents
          (event_id,thread_id,worktree,settled_at,script_state,script_completed_at,script_exit_code)
          VALUES(${`fixture-settled:${thread.id}:${at}`},${thread.id},${thread.worktreePath},${at},'completed',${at},0)`;
      }
    });
    const reportSql = new Proxy(retirementSql, {
      apply: (target, thisArg, argumentsList) => {
        const [strings] = argumentsList as [TemplateStringsArray | string];
        // An identifier helper call, such as sql(table), builds a fragment for the caller's query.
        if (!Array.isArray(strings))
          return Reflect.apply(sqlOverride ?? target, thisArg, argumentsList);
        const text = strings.join("");
        const candidates = [...threads, ...deletedThreads];
        if (text.includes('AS "threadId", deleted_at IS NOT NULL AS deleted'))
          return Reflect.apply(sqlOverride ?? target, thisArg, argumentsList);
        if (text.includes("retained_checkpoint_threads"))
          return sqlOverride === undefined
            ? Effect.succeed([])
            : Reflect.apply(sqlOverride, thisArg, argumentsList);
        // Upstream cleanup deletes a cleaned scope's checkpoint rows from the database
        // that listed them, guarded by its thread still being deleted.
        if (
          sqlOverride !== undefined &&
          (text.includes("DELETE FROM orchestration_v2_projection_checkpoint") ||
            text.includes("SELECT 1 FROM orchestration_v2_projection_threads t"))
        )
          return Reflect.apply(sqlOverride, thisArg, argumentsList);
        if (text.includes("scheduled_tasks"))
          return Effect.sync(() => scheduledThreadIds.map((threadId) => ({ threadId })));
        if (
          text.includes("FROM orchestration_v2_projection_threads") &&
          text.includes("json_extract(payload_json,'$.worktreePath')")
        ) {
          const [, requestedPath, canonicalPath] = argumentsList;
          return Effect.suspend(() =>
            synchronizeSettlementFacts.pipe(
              Effect.as(
                candidates
                  .filter(
                    (thread) =>
                      (thread.worktreePath === requestedPath ||
                        thread.worktreePath === canonicalPath) &&
                      (!text.includes("deleted_at IS NULL") || thread.deletedAt === null),
                  )
                  .map((thread) => ({
                    thread_id: thread.id,
                    worktree_path: thread.worktreePath,
                    payload_json: JSON.stringify(thread),
                  })),
              ),
            ),
          );
        }
        if (text.includes("SELECT workspace_root FROM projection_projects"))
          return Effect.sync(() => projectRoots.map((workspace_root) => ({ workspace_root })));
        if (text.includes("projection_provider_sessions"))
          return Effect.sync(() =>
            openSessionCwd === null
              ? []
              : [
                  {
                    payload_json: JSON.stringify({
                      id: "session-1",
                      driver: "codex",
                      providerInstanceId: "codex",
                      status: "ready",
                      cwd: openSessionCwd,
                      model: null,
                      capabilities: CodexProviderCapabilities,
                      createdAt: "2026-06-01T12:00:00.000Z",
                      updatedAt: "2026-06-01T12:00:00.000Z",
                      lastError: null,
                    }),
                  },
                ],
          );
        if (text.includes("orchestration_v2_effect_outbox")) return Effect.succeed([]);
        if (text.includes("WHERE t.deleted_at IS NOT NULL"))
          return sqlOverride !== undefined
            ? Reflect.apply(sqlOverride, thisArg, argumentsList)
            : Effect.sync(() =>
                deletedThreads.map((thread) => ({
                  payload_json: JSON.stringify(thread),
                  workspaceRoot: repo,
                })),
              );
        if (text.includes('AS "worktreePath"'))
          // A test that supplies its own database reads the stored threads from it.
          return sqlOverride !== undefined
            ? Reflect.apply(sqlOverride, thisArg, argumentsList)
            : Effect.sync(() =>
                [
                  ...threads.flatMap((thread) => thread.worktreePath ?? []),
                  ...storedWorktreePaths,
                ].map((worktreePath) => ({ worktreePath })),
              );
        return Reflect.apply(target, thisArg, argumentsList);
      },
    });
    const fixtureProbe = async () => ({
      observedAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
      status: "complete" as const,
      paths: [],
      limits: ["isolated synthetic policy fixture"],
    });
    const context = yield* Layer.build(StorageCleanup.layer).pipe(
      Effect.provide(
        Layer.mock(EventSink.EventSinkV2)({
          write: (input) =>
            Effect.sync(() => {
              for (const event of input.events)
                if (event.type === "turn-item.updated" && event.payload.type === "system_notice")
                  notices.push({ threadId: event.threadId, message: event.payload.message });
              return [];
            }),
          supersededTerminalTrace: SupersededTerminalTrace.make(),
          readDeletionWorktreeRemovalStartForTarget: (id, target) =>
            withDeletionOwner((owner) => owner.readTarget(id, target)),
          startDeletionWorktreeRemoval: (input) =>
            withDeletionOwner((owner) =>
              owner.start(input).pipe(
                Effect.tapError((error) =>
                  Effect.sync(() => {
                    deletionRefusals.push(error.reason);
                  }),
                ),
              ),
            ),
          readDeletionWorktreeRemovalStart: (id) => withDeletionOwner((owner) => owner.read(id)),
          checkRetainedDeletionWorktreeRemovalStart: (start, ordinal, rules, live) =>
            withDeletionOwner((owner) => owner.checkRetained(start, ordinal, rules, live)),
          revalidateDeletionWorktreeRemovalStart: (start, ordinal, rules, live) =>
            withDeletionOwner((owner) => owner.revalidate(start, ordinal, rules, live)),
          qualifyDeletionWorktreeRemovalObservation: (observation) =>
            withDeletionOwner((owner) =>
              owner.qualify(observation).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    qualifiedDeletions++;
                  }),
                ),
              ),
            ),
        }),
      ),
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) =>
          Effect.gen(function* () {
            gitInspections++;
            if (input.args[0] === "status") statusCommands++;
            if (input.args[0] === "worktree" && input.args[1] === "remove") {
              worktreeRemovalCalls++;
              removalArgs.push([...input.args]);
            }
            if (lockBeforeRemoval && input.args[0] === "worktree" && input.args[1] === "remove")
              yield* git.execute({
                operation: "cleanup-test-late-lock",
                cwd: repo,
                args: ["worktree", "lock", worktree],
              });
            // Before Git's own clean check: inside `git worktree remove`, or on
            // Windows the same status check the removal makes before deleting.
            if (
              editBeforeRemoval &&
              (input.args.includes("remove") || input.args.includes("--porcelain"))
            )
              yield* fs.writeFileString(`${worktree}/tracked.txt`, "late edit\n");
            return yield* git.execute(input);
          }),
        statusDetailsLocal: (...args) => {
          fullStatusCalls++;
          return git.statusDetailsLocal(...args);
        },
        listWorktreePaths: (cwd, include) => {
          worktreeListCalls.push({ cwd, include });
          return git.listWorktreePaths(cwd, include);
        },
      }),
      Effect.provideService(Settings.ServerSettingsService, {
        getSettings: Effect.suspend(() => {
          settingsReads++;
          return settingsFailure === null ? Effect.succeed(settings) : Effect.fail(settingsFailure);
        }),
        subscribeChanges: Effect.succeed(Stream.empty),
      } as unknown as Settings.ServerSettingsService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        get: (projectId: ProjectId) =>
          Effect.suspend(() =>
            projectId === projectReadFailure
              ? Effect.fail(
                  new ProjectStore.ProjectStoreV2Error({ operation: "get", cause: "synthetic" }),
                )
              : Effect.succeed(
                  Option.fromNullishOr(
                    projectRoots
                      .map((workspaceRoot, index) => ({
                        projectId: ProjectId.make(`project-${index + 1}`),
                        workspaceRoot,
                      }))
                      .find((project) => project.projectId === projectId),
                  ),
                ),
          ),
        list: () => Effect.sync(() => projectRoots.map((workspaceRoot) => ({ workspaceRoot }))),
        listShells: () =>
          Effect.sync(() =>
            projectRoots.map((workspaceRoot, index) => ({
              id: ProjectId.make(`project-${index + 1}`),
              workspaceRoot,
            })),
          ),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getShellSnapshot: (input?: { location?: string }) =>
          Effect.sync(() => {
            snapshotReads++;
            const visible = threads.filter((thread) => thread.deletedAt === null);
            return {
              threads:
                input?.location === "archive"
                  ? []
                  : visible.filter((thread) => thread.archivedAt === null),
              archivedThreads:
                input?.location === "active"
                  ? []
                  : visible.filter((thread) => thread.archivedAt !== null),
            };
          }).pipe(
            Effect.tap(() =>
              ReadPriority.pipe(
                Effect.tap((priority) => Effect.sync(() => snapshotReadPriorities.push(priority))),
              ),
            ),
          ),
        getThreadWorktreePaths: (input?: { includeArchived?: boolean }) =>
          Effect.sync(() =>
            threads.flatMap((thread) =>
              thread.deletedAt === null &&
              (input?.includeArchived === true || thread.archivedAt === null) &&
              thread.worktreePath !== null
                ? [{ threadId: thread.id, worktreePath: thread.worktreePath }]
                : [],
            ),
          ),
        getThread: (threadId: ThreadId) =>
          Effect.suspend(() => {
            if (threadId === threadReadFailure)
              return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
            return Effect.sync(() => {
              const thread = [...threads, ...deletedThreads].find(
                (thread) => thread.id === threadId,
              );
              if (!thread) throw new Error(`Missing synthetic thread ${threadId}`);
              return thread;
            });
          }),
        getCheckpointContext: () => Effect.succeed({ runs: [], checkpoints: [] }),
        getThreadShell: (threadId: ThreadId) =>
          Effect.sync(() => threads.find((thread) => thread.id === threadId) ?? null),
        findThread: (threadId: ThreadId) =>
          Effect.sync(() => threads.find((thread) => thread.id === threadId) ?? null),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        getShellSnapshot: (input?: { threadIds?: ReadonlyArray<ThreadId> }) =>
          Effect.sync(() => ({
            threads: threads.filter((thread) => input?.threadIds?.includes(thread.id) ?? true),
            archivedThreads: [],
          })),
        dispatch: (command: OrchestrationV2ServerCommand) =>
          Effect.sync(() => {
            if (command.type === "thread.metadata.update" && command.branch != null) {
              const branch = command.branch;
              threads = threads.map((thread) =>
                thread.id === command.threadId && thread.branch === command.expectedBranch
                  ? { ...thread, branch }
                  : thread,
              );
            }
            return { sequence: 0, storedEvents: [] };
          }),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(GitWorkflowService.GitWorkflowService, {
        currentBranch: (cwd: string) =>
          command(cwd, ["branch", "--show-current"]).pipe(
            Effect.map((result) => trimAsciiWhitespace(result.stdout) || null),
          ),
      } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
      Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
        isLive: () =>
          Effect.sync(() => sessionLive).pipe(Effect.tap(() => Effect.suspend(() => onLiveCheck))),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        recoverUsageLimitObligations: Effect.void,
        streamReactorEvents: () => Stream.suspend(() => events),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Effect.provideService(SqlClient.SqlClient, reportSql),
      Effect.provideService(NativeObservations, {
        services: fixtureProbe,
        processes: fixtureProbe,
        workloads: () => Effect.promise(fixtureProbe),
        temporaryRoots: [],
      }),
      Effect.provideService(LifecycleRegistry, {
        resume: () => Effect.die("Cleanup fixtures must not resume or register a workspace"),
        show: (path) =>
          Effect.succeed({
            worktree: path,
            generation: null,
            binding: null,
            assessment: null,
            disposition: "unknown",
            assessment_status: "absent",
            stored_readiness: null,
            physical_readiness: "unknown",
            binding_evidence: "caller_asserted",
            authority_effect: "none",
          }),
        outputs: () => Effect.succeed([]),
      }),
      Effect.provideService(GitManager.GitManager, {
        invalidateStatus: () => Effect.void,
        branchPullRequest: (input: { cwd: string; branch: string }) =>
          Effect.andThen(
            duringPullRequestLookup(input.cwd),
            Effect.sync(
              () =>
                branchPullRequests[`${input.cwd}#${input.branch}`] ??
                branchPullRequests[input.branch] ??
                null,
            ),
          ),
        commitPullRequest: (input: { commit: string }) =>
          Effect.sync(
            () =>
              Object.values(branchPullRequests).find(
                (pullRequest) => pullRequest.headSha === input.commit,
              ) ?? null,
          ),
      } as unknown as GitManager.GitManager["Service"]),
      Effect.provideService(TerminalManager.TerminalManager, {
        listMetadata: Effect.sync(() => terminals),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(PendingSettleScripts.PendingSettleScripts, {
        has: (threadId) => pendingSettleThreadIds.includes(threadId),
        isQueued: () => false,
        track: () => (effect) => effect,
        unstarted: [],
        enqueue: () => Effect.succeed(false),
        settle: () => Effect.void,
        isPersisted: () => Effect.succeed(false),
      }),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, threadCommands),
      Effect.provideService(ServerActivation, Deferred.await(activated)),
      Effect.provideService(TaskFolders.TaskFolders, {
        find: (target: string) => findTaskFolder(target),
        registeredPathReason: () => Effect.succeed(null),
      } as unknown as TaskFolders.TaskFolders["Service"]),
    );
    return {
      service: Context.get(context, StorageCleanup.StorageCleanup),
      repo,
      setTaskFolderLookup: (lookup: typeof findTaskFolder) => {
        findTaskFolder = lookup;
      },
      editBeforeRemoval: () => {
        editBeforeRemoval = true;
      },
      setPendingSettleScripts: (threadIds: ReadonlyArray<string>) => {
        pendingSettleThreadIds = threadIds;
      },
      fs,
      worktree,
      config,
      command,
      enableFiles: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            browserArtifactsAfterDays: 8,
            logsAfterDays: 8,
          },
        };
      },
      failSettings: (error: ServerSettingsError) => {
        settingsFailure = error;
      },
      settingsReads: () => settingsReads,
      failThreadRead: (threadId: ThreadId) => {
        threadReadFailure = threadId;
      },
      failProjectRead: (projectId: ProjectId) => {
        projectReadFailure = projectId;
      },
      retirementRows: Effect.all({
        receipts: retirementSql`SELECT * FROM jones_workspace_retirement_receipts`,
        disposal: retirementSql`SELECT * FROM jones_workspace_disposal_journal`,
      }),
      setSettings: (next: Partial<typeof settings>) => {
        settings = { ...settings, ...next };
      },
      setPolicy: (worktreeKeepWhen: WorktreeKeepWhen) => {
        settings = {
          ...settings,
          storageCleanup: { ...settings.storageCleanup, worktreeKeepWhen },
        };
      },
      disable: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: false,
          },
        };
      },
      setThreads: (next: typeof threads) => {
        threads = next;
      },
      setDuringPullRequestLookup: (next: typeof duringPullRequestLookup) => {
        duringPullRequestLookup = next;
      },
      setBranchPullRequests: (next: typeof branchPullRequests) => {
        branchPullRequests = next;
      },
      threadBranches: () => threads.map((thread) => thread.branch),
      admissionBindings: () => withDeletionOwner((owner) => owner.inspectBindings()),
      setOnLiveCheck: (hook: Effect.Effect<void>) => {
        onLiveCheck = hook;
      },
      setScheduledThreadIds: (next: string[]) => {
        scheduledThreadIds = next;
      },
      setDeletedThreads: (next: OrchestrationV2ThreadShell[]) => {
        deletedThreads = next;
      },
      setStoredWorktreePaths: (paths: string[]) => {
        storedWorktreePaths = paths;
      },
      setProjectRoots: (roots: string[]) => {
        projectRoots = roots;
      },
      setSessionLive: (live: boolean) => {
        sessionLive = live;
      },
      setOpenSessionCwd: (cwd: string | null) => {
        openSessionCwd = cwd;
      },
      openTerminal: (paths: { cwd: string; worktreePath: string | null }) =>
        Effect.sync(() => {
          const terminal: TerminalSummary = {
            threadId: "thread-1",
            terminalId: "terminal-1",
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: "2026-06-10T12:00:00.000Z",
            ...paths,
          };
          terminals = [...terminals, terminal];
        }),
      lockAtRemoval: () => {
        lockBeforeRemoval = true;
      },
      removalArgs: () => removalArgs,
      notices: () => [...notices],
      gitInspections: () => gitInspections,
      worktreeListCalls: () => [...worktreeListCalls],
      fullStatusCalls: () => fullStatusCalls,
      statusCommands: () => statusCommands,
      deletionEvidence: () => ({ worktreeRemovalCalls, deletionRefusals, qualifiedDeletions }),
      snapshotReads: () => snapshotReads,
      snapshotReadPriorities: () => [...snapshotReadPriorities],
      activate: (domainEvents: Stream.Stream<OrchestrationV2DomainEvent>) => {
        events = domainEvents;
        return Deferred.succeed(activated, undefined);
      },
    };
  });
const pausedMeasurementFixture = (storageCleanup?: StorageCleanupSettings) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const measuring = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let measuredPath: string | undefined;
    const fixture = yield* cleanupFixture(storageCleanup).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (directory, options) =>
          Effect.gen(function* () {
            if (directory === measuredPath) {
              yield* Deferred.succeed(measuring, undefined);
              yield* Deferred.await(resume);
            }
            return yield* fs.readDirectory(directory, options);
          }),
      }),
    );
    measuredPath = yield* fs.realPath(fixture.worktree);
    return { ...fixture, measuring, resume };
  });
/** Files named big.bin count as 64 MB, so a folder holding one is worth deleting. */
const withBigFiles = (onWalk: () => Effect.Effect<unknown> = () => Effect.void) =>
  Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
    const fs = yield* FileSystem.FileSystem;
    return yield* effect.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        lstat: (target) =>
          target.endsWith("big.bin")
            ? onWalk().pipe(
                Effect.andThen(fs.lstat(target)),
                Effect.map((info) => ({ ...info, blocks: Option.some(131_072n) })),
              )
            : fs.lstat(target),
      }),
    );
  });
const annexWorktree = Effect.fnUntraced(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
  worktree: string,
) {
  const adminDir = (yield* fixture.command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout;
  yield* fixture.fs.remove(`${worktree}/.git`);
  yield* fixture.fs.symlink(adminDir.trim(), `${worktree}/.git`);
});

const runCleanupTest = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Digest.Digest
    | ServerConfig.ServerConfig
    | GitVcsDriver.GitVcsDriver
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
    | Scope.Scope
  >,
) => effect.pipe(Effect.provide(cleanupTestLayer));

const legacyCheckpointRef = (threadId: string, turn: number) =>
  `refs/t3/checkpoints/${Base64Url.encode(threadId)}/turn/${turn}`;

const checkpointCleanupFixture = Effect.fn("test.checkpointCleanupFixture")(function* (
  sqlOverride?: SqlClient.SqlClient,
  storageCleanup: StorageCleanupSettings = DEFAULT_SERVER_SETTINGS.storageCleanup,
) {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fixture = yield* cleanupFixture(storageCleanup, sqlOverride ?? sql);
  const { repo, worktree, command } = fixture;
  const timestamp = DateTime.formatIso(at(0));
  yield* sql`INSERT INTO projection_projects ${sql.insert({
    project_id: "project-1",
    title: "Checkpoint cleanup",
    workspace_root: repo,
    scripts_json: "[]",
    created_at: timestamp,
    updated_at: timestamp,
    deleted_at: timestamp,
  })}`;
  const addThread = Effect.fn("test.addCheckpointThread")(function* (
    id: string,
    options: { deleted?: boolean; archived?: boolean; source?: string; legacyOnly?: boolean } = {},
  ) {
    const scopeId = CheckpointScopeId.make(`scope:${id}`);
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: id,
      project_id: "project-1",
      title: id,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: timestamp,
      updated_at: timestamp,
      archived_at: options.archived ? timestamp : null,
      deleted_at: options.deleted ? timestamp : null,
      payload_json: JSON.stringify({
        worktreePath: worktree,
        forkedFrom: options.source ? { type: "run", threadId: options.source } : null,
      }),
    })}`;
    if (!options.legacyOnly)
      yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
        scope_id: scopeId,
        thread_id: id,
        node_id: `node:${id}`,
        kind: "root_run",
        ordinal_within_parent: 0,
        advances_app_run_count: 1,
        created_at: timestamp,
        payload_json: JSON.stringify({ cwd: worktree }),
      })}`;
    const refs: string[] = options.legacyOnly
      ? [legacyCheckpointRef(id, 0)]
      : [
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
          `${yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 2 })}-start`,
          `${yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 3 })}-refused-start`,
          legacyCheckpointRef(id, 0),
        ];
    yield* command(
      repo,
      ["update-ref", "--stdin"],
      refs.map((ref) => `create ${ref} HEAD\n`).join(""),
    );
    return refs;
  });
  const listRefs = () =>
    git
      .execute({
        operation: "cleanup-test.list-checkpoints",
        cwd: repo,
        args: ["for-each-ref", "--format=%(refname)", "refs/t3/"],
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim().split("\n").filter(Boolean).sort()));
  return { ...fixture, sql, addThread, listRefs };
});

describe.concurrent("checkpoint ref cleanup", () => {
  it.live("prunes refs owned by deleted threads after their worktree is removed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, command, addThread, listRefs } =
          yield* checkpointCleanupFixture();
        const deleted = yield* addThread("deleted", { deleted: true });
        yield* addThread("imported-deleted", { deleted: true, legacyOnly: true });
        const active = yield* addThread("active");
        const retained = [
          ...active,
          ...(yield* addThread("archived", { archived: true })),
          legacyCheckpointRef("unknown-owner", 0),
        ];
        const fs = yield* FileSystem.FileSystem;
        const indexRoot = CheckpointCaptureIndex.storeRoot(yield* Path.Path, `${repo}/.git`);
        const captureIndexOf = (ref: string) =>
          `${indexRoot}/${CheckpointCaptureIndex.scopeDirectoryPrefix(ref.slice(0, ref.lastIndexOf("/") + 1))}cwd`;
        for (const ref of [deleted.at(-1)!, active.at(-1)!]) {
          yield* fs.makeDirectory(captureIndexOf(ref), { recursive: true });
        }
        yield* command(repo, ["update-ref", retained.at(-1)!, "HEAD"]);
        yield* command(repo, ["pack-refs", "--all"]);
        yield* command(repo, ["worktree", "remove", worktree]);
        const hooks = `${repo}/.git/hooks`;
        yield* fs.makeDirectory(hooks, { recursive: true });
        yield* fs.writeFileString(
          `${hooks}/reference-transaction`,
          `#!/bin/sh\ntouch '${repo}/.git/hook-ran'\n`,
        );
        yield* fs.chmod(`${hooks}/reference-transaction`, 0o755);
        yield* command(repo, ["config", "core.hooksPath", hooks]);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.sort());
        expect(yield* fs.exists(`${repo}/.git/hook-ran`)).toBe(false);
        // A deleted thread's capture index goes with its refs; a live thread keeps its own.
        expect(yield* fs.exists(captureIndexOf(deleted.at(-1)!))).toBe(false);
        expect(yield* fs.exists(captureIndexOf(active.at(-1)!))).toBe(true);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("removes a deleted thread's rewind snapshots only once their folder is gone", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, repo, worktree, command, addThread, listRefs } =
          yield* checkpointCleanupFixture();
        const snapshotsBeside = (ordinalRef: string) => {
          const scope = ordinalRef.slice(0, ordinalRef.lastIndexOf("/ordinal/"));
          return [`${scope}/pre-rewind`, `${scope}/pre-rewind-${"0a".repeat(16)}`];
        };
        const deleted = snapshotsBeside((yield* addThread("deleted", { deleted: true }))[0]!);
        const active = yield* addThread("active");
        const activeSnapshots = snapshotsBeside(active[0]!);
        for (const ref of [...deleted, ...activeSnapshots]) {
          yield* command(repo, ["update-ref", ref, "HEAD"]);
        }
        const scopes = sql<{ readonly threadId: string }>`
          SELECT thread_id AS "threadId" FROM orchestration_v2_projection_checkpoint_scopes
          ORDER BY thread_id
        `.pipe(Effect.map((rows) => rows.map((row) => row.threadId)));
        // The folder may still lack what a failed rewind could not put back.
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...deleted, ...active, ...activeSnapshots].sort());
        expect(yield* scopes).toEqual(["active", "deleted"]);
        yield* command(repo, ["worktree", "remove", worktree]);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...active, ...activeSnapshots].sort());
        expect(yield* scopes).toEqual(["active"]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps deleted fork ancestry while a live or archived descendant needs it", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
        const root = yield* addThread("root", { deleted: true });
        const intermediate = yield* addThread("intermediate", { deleted: true, source: "root" });
        const child = yield* addThread("child", { archived: true, source: "intermediate" });
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...root, ...intermediate, ...child].sort());
        // A damaged fork row no longer names its source, but its transfer does.
        yield* sql`INSERT INTO orchestration_v2_projection_context_transfers ${sql.insert({
          context_transfer_id: "transfer:intermediate",
          source_thread_id: "root",
          target_thread_id: "intermediate",
          type: "fork",
          status: "consumed",
          updated_at: DateTime.formatIso(at(0)),
          payload_json: "{}",
        })}`;
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = '!' || payload_json WHERE thread_id = 'intermediate'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...root, ...intermediate, ...child].sort());
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = substr(payload_json, 2) WHERE thread_id = 'intermediate'`;
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = 'child'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("removes a deleted thread's checkpoint rows once its refs are gone", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread } = yield* checkpointCleanupFixture();
        const ids = ["deleted", "deleted-ancestor", "fork", "active"] as const;
        yield* addThread("deleted", { deleted: true });
        yield* addThread("deleted-ancestor", { deleted: true });
        yield* addThread("fork", { source: "deleted-ancestor" });
        yield* addThread("active");
        for (const id of ids) {
          yield* sql`INSERT INTO orchestration_v2_projection_checkpoints ${sql.insert({
            checkpoint_id: `checkpoint:${id}`,
            thread_id: id,
            scope_id: `scope:${id}`,
            node_id: `node:${id}`,
            ordinal_within_scope: 0,
            status: "ready",
            captured_at: DateTime.formatIso(at(0)),
            payload_json: "{}",
          })}`;
        }
        yield* service.runNow;
        const remaining = (table: "checkpoints" | "checkpoint_scopes") =>
          sql<{ readonly threadId: string }>`
            SELECT DISTINCT thread_id AS "threadId"
            FROM ${sql(`orchestration_v2_projection_${table}`)}
            ORDER BY thread_id
          `.pipe(Effect.map((rows) => rows.map((row) => row.threadId)));
        const kept = ["active", "deleted-ancestor", "fork"];
        expect(yield* remaining("checkpoints")).toEqual(kept);
        expect(yield* remaining("checkpoint_scopes")).toEqual(kept);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps a deinitialized submodule's scope until its refs can be listed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, fs, repo, command, addThread } = yield* checkpointCleanupFixture();
        const source = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-submodule-" });
        yield* command(source, ["clone", "--no-hardlinks", repo, "."]);
        const fileProtocol = ["-c", "protocol.file.allow=always"];
        yield* command(repo, [...fileProtocol, "submodule", "add", source, "nested"]);
        yield* command(repo, ["commit", "-m", "add submodule"]);
        const nested = `${repo}/nested`;
        const scopeId = CheckpointScopeId.make("scope:nested");
        const ref = yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 });
        yield* command(nested, ["update-ref", ref, "HEAD"]);
        yield* addThread("deleted", { deleted: true, legacyOnly: true });
        yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
          scope_id: scopeId,
          thread_id: "deleted",
          node_id: "node:nested",
          kind: "manual",
          ordinal_within_parent: 0,
          advances_app_run_count: 0,
          created_at: DateTime.formatIso(at(0)),
          payload_json: JSON.stringify({ cwd: nested, repositoryPath: nested }),
        })}`;
        const scopes = sql<{ readonly scopeId: string }>`
          SELECT scope_id AS "scopeId" FROM orchestration_v2_projection_checkpoint_scopes
        `.pipe(Effect.map((rows) => rows.map((row) => row.scopeId)));
        // Git now answers from the parent repository, which holds none of the scope's refs.
        yield* command(repo, ["submodule", "deinit", "-f", "nested"]);
        yield* service.runNow;
        expect(yield* scopes).toEqual([scopeId]);
        yield* command(repo, [...fileProtocol, "submodule", "update", "--init", "nested"]);
        expect((yield* command(nested, ["for-each-ref", "refs/t3/"])).stdout).toContain(ref);
        yield* service.runNow;
        expect((yield* command(nested, ["for-each-ref", "refs/t3/"])).stdout).toBe("");
        expect(yield* scopes).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live(
    "prunes many deleted threads' refs in a repository whose ref listing exceeds the output limit",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, command, addThread } = yield* checkpointCleanupFixture();
          for (let i = 0; i < 33; i++) yield* addThread(`deleted-${i}`, { deleted: true });
          const head = (yield* command(repo, ["rev-parse", "HEAD"])).stdout.trim();
          const livePrefix = (yield* checkpointRefForScopeOrdinal({
            scopeId: CheckpointScopeId.make("scope:live"),
            ordinalWithinScope: 0,
          })).slice(0, -1);
          yield* command(repo, ["pack-refs", "--all"]);
          const packedRefs = `${repo}/.git/packed-refs`;
          const packed = (yield* fs.readFileString(packedRefs)).replace(/^#.*\n/, "");
          const live = Array.from({ length: 250_000 }, (_, n) => `${head} ${livePrefix}${n}\n`);
          yield* fs.writeFileString(packedRefs, packed + live.join(""));
          yield* service.runNow;
          // Every live ref is under refs/t3/orchestration-v2/, so only deleted threads' refs list here.
          const left = yield* command(repo, ["for-each-ref", "refs/t3/checkpoints/"]);
          expect(left.stdout).toBe("");
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("plans the retained ancestry once and probes deleted threads by key", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<Statement.Statement<unknown>> = [];
        const { service, addThread, listRefs } = yield* checkpointCleanupFixture(
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const statement = Reflect.apply(target, thisArg, args);
              if (Array.isArray(args[0])) statements.push(statement);
              return statement;
            },
          }),
        );
        yield* addThread("root", { deleted: true });
        yield* addThread("intermediate", { deleted: true, source: "root" });
        yield* addThread("child", { source: "intermediate" });
        yield* addThread("deleted", { deleted: true });
        yield* service.runNow;
        expect(yield* listRefs()).not.toHaveLength(0);
        const planOf = (match: (text: string) => boolean) => {
          const statement = statements.find((candidate) => match(candidate.compile()[0]));
          expect(statement).toBeDefined();
          const [text, params] = statement!.compile();
          return sql
            .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
            .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")));
        };
        // A correlated CO-ROUTINE re-runs the recursive CTE once per deleted thread.
        const candidates = yield* planOf((text) => text.includes("retained_checkpoint_threads"));
        expect(candidates).not.toContain("CO-ROUTINE retained_checkpoint_threads");
        // A bare SCAN reads every live thread to find the few deleted ones.
        expect(candidates).not.toMatch(/^SCAN t$/m);
        const batchDelete = yield* planOf((text) =>
          text.includes("DELETE FROM orchestration_v2_projection_checkpoint_scopes"),
        );
        expect(batchDelete).not.toMatch(/SCAN orchestration_v2_projection_threads/);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("reads only deleted threads that still have a worktree, by index", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<Statement.Statement<unknown>> = [];
        const { service, addThread } = yield* checkpointCleanupFixture(
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const statement = Reflect.apply(target, thisArg, args);
              if (Array.isArray(args[0])) statements.push(statement);
              return statement;
            },
          }),
          { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeOnDelete: true },
        );
        yield* addThread("active");
        yield* addThread("deleted", { deleted: true });
        yield* service.runNow;
        const statement = statements.find((candidate) => {
          const text = candidate.compile()[0];
          return (
            text.includes('SELECT t.payload_json, p.workspace_root AS "workspaceRoot"') &&
            text.includes("t.deleted_at IS NOT NULL")
          );
        });
        expect(statement).toBeDefined();
        const [text, params] = statement!.compile();
        const plan = yield* sql
          .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
          .pipe(Effect.map((rows) => rows.map((row) => row.detail)));
        // A bare SCAN reads and decodes every live thread and worktree-less tombstone.
        expect(plan).not.toContain("SCAN t");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live.each(["threads", "checkpoint_scopes"] as const)(
    "cleans other deleted threads when a deleted thread's %s row is damaged",
    (table) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
          const damaged = yield* addThread("damaged", { deleted: true });
          const deleted = yield* addThread("deleted", { deleted: true });
          const active = yield* addThread("active");
          yield* sql`UPDATE ${sql(`orchestration_v2_projection_${table}`)}
            SET payload_json = '' WHERE thread_id = 'damaged'`;
          yield* service.runNow;
          // Whether the damaged thread's own refs go is left open.
          const left = (yield* listRefs()).filter((ref) => !damaged.includes(ref));
          expect(left.filter((ref) => deleted.includes(ref))).toEqual([]);
          expect(left).toEqual(active.toSorted());
          expect(
            yield* sql`SELECT scope_id FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = 'deleted'`,
          ).toEqual([]);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("cleans many deleted checkpoint scopes without removing live refs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, addThread, listRefs } = yield* checkpointCleanupFixture();
        const retained = yield* addThread("active");
        // Each deleted thread has two owned ref prefixes; exceed the targeted query limit.
        for (let index = 0; index < 33; index++) {
          yield* addThread(`deleted-${index}`, { deleted: true });
        }
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.toSorted());
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
});

const submoduleCleanupFixture = () =>
  Effect.gen(function* () {
    const fixture = yield* cleanupFixture();
    const { command, repo, worktree } = fixture;
    const submodule = `${worktree}/module`;
    const child = `${submodule}/child`;
    for (const [cwd, name] of [
      [worktree, "module"],
      [submodule, "child"],
    ] as const) {
      yield* command(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", repo, name]);
      yield* command(`${cwd}/${name}`, ["config", "user.name", "Cleanup test"]);
      yield* command(`${cwd}/${name}`, ["config", "user.email", "cleanup@example.test"]);
    }
    const recordSubmodules = () =>
      Effect.gen(function* () {
        yield* command(submodule, ["commit", "-am", "record child"]);
        yield* command(submodule, ["push", "origin", "HEAD:submodule"]);
        yield* command(worktree, ["commit", "-am", "record module"]);
      });
    yield* recordSubmodules();
    return { ...fixture, submodule, child, recordSubmodules };
  });

describe.concurrent("nested repositories, task folders, and submodules", () => {
  it.live.each(["repository", "uppercase", "bare"] as const)(
    "keeps a worktree holding an ignored nested %s",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
          setPolicy("tracked-changes");
          const nested = `${worktree}/dist/nested`;
          if (kind === "uppercase") {
            yield* command(repo, ["worktree", "add", "-b", "nested", nested]);
          } else {
            yield* command(repo, [
              "clone",
              "--no-hardlinks",
              ...(kind === "bare" ? ["--bare"] : []),
              repo,
              nested,
            ]);
          }
          if (kind === "uppercase") yield* fs.rename(`${nested}/.git`, `${nested}/.GIT`);
          yield* fs.writeFileString(`${nested}/uncommitted.txt`, "irreplaceable work\n");
          expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
          const report = yield* service.runNow;
          expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
            outcome: "kept",
            reason: "Contains a nested Git repository",
          });
          expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe(
            "irreplaceable work\n",
          );
          expect(
            (yield* command(nested, [
              ...(kind === "uppercase"
                ? [
                    `--git-dir=${(yield* fs.readFileString(`${nested}/.GIT`)).trim().slice(8)}`,
                    "--work-tree=.",
                  ]
                : []),
              "-c",
              "safe.bareRepository=all",
              "rev-parse",
              "--is-bare-repository",
            ])).stdout.trim(),
          ).toBe(String(kind === "bare"));
        }),
      ),
  );

  it.live("keeps a worktree whose ignored folder holds a dangling gitfile", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, removalArgs } = yield* cleanupFixture();
        // Packages such as conda-forge's `referencing` ship a test suite's dangling gitlink.
        const gitfile = `${worktree}/dist/suite/.git`;
        const contents = "gitdir: ../.git/modules/x\n";
        yield* fs.makeDirectory(`${worktree}/dist/suite`, { recursive: true });
        yield* fs.writeFileString(gitfile, contents);
        const [entry] = (yield* service.runNow).entries;
        expect(entry, entry?.reason).toMatchObject({
          path: worktree,
          outcome: "kept",
          retirement: {
            state: "not_retired",
            reasonCodes: expect.arrayContaining(["nested_repository"]),
            receiptId: null,
          },
        });
        expect(yield* fs.readFileString(gitfile)).toBe(contents);
        expect(removalArgs()).toEqual([]);
      }),
    ),
  );

  it.live("removes a clean worktree whose bare-repository fixture is tracked by the parent", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const fixture = `${repo}/test/data/gitdata`;
        yield* fs.makeDirectory(`${fixture}/objects/pack`, { recursive: true });
        yield* fs.makeDirectory(`${fixture}/refs/heads`, { recursive: true });
        yield* fs.writeFileString(`${fixture}/HEAD`, "ref: refs/heads/main\n");
        yield* fs.writeFileString(`${fixture}/objects/pack/fixture.pack`, "pack\n");
        yield* fs.writeFileString(`${fixture}/refs/heads/main`, "0".repeat(40) + "\n");
        yield* command(repo, ["add", "test"]);
        yield* command(repo, ["commit", "-m", "add bare repository test fixture"]);
        yield* command(worktree, ["merge", "--ff-only", "main"]);
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "removed",
        });
      }),
    ),
  );

  it.live(
    "keeps a worktree whose tracked bare-repository fixture holds ignored refs and objects",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
          setPolicy("tracked-changes");
          const fixture = `${repo}/test/data/gitdata`;
          yield* fs.makeDirectory(`${fixture}/objects/pack`, { recursive: true });
          yield* fs.makeDirectory(`${fixture}/refs/heads`, { recursive: true });
          yield* fs.writeFileString(`${fixture}/HEAD`, "ref: refs/heads/main\n");
          yield* fs.writeFileString(`${fixture}/objects/pack/fixture.pack`, "pack\n");
          yield* fs.writeFileString(`${fixture}/refs/heads/main`, "0".repeat(40) + "\n");
          yield* fs.writeFileString(`${fixture}/.gitignore`, "/objects/\n/refs/\n");
          yield* command(repo, ["add", "--force", "test"]);
          yield* command(repo, ["commit", "-m", "add bare repository test fixture"]);
          yield* command(worktree, ["merge", "--ff-only", "main"]);
          const local = `${worktree}/test/data/gitdata`;
          yield* fs.makeDirectory(`${local}/objects/ab`, { recursive: true });
          yield* fs.writeFileString(`${local}/objects/ab/cdef`, "only copy of a commit\n");
          yield* fs.writeFileString(`${local}/refs/heads/private`, "a".repeat(40) + "\n");
          expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
          const report = yield* service.runNow;
          expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
            outcome: "kept",
            reason: "Contains a nested Git repository",
          });
          expect(yield* fs.readFileString(`${local}/refs/heads/private`)).toBe(
            "a".repeat(40) + "\n",
          );
        }),
      ),
  );

  it.live(
    "holds populated and deinitialized nested submodules without removing their metadata or bytes",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const {
            service,
            fs,
            repo,
            worktree,
            submodule,
            child,
            command,
            recordSubmodules,
            removalArgs,
          } = yield* submoduleCleanupFixture();
          yield* command(submodule, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            repo,
            "stored",
          ]);
          yield* recordSubmodules();
          yield* command(submodule, ["submodule", "deinit", "stored"]);
          const admin = (yield* command(worktree, [
            "rev-parse",
            "--absolute-git-dir",
          ])).stdout.trim();
          const moduleAdmin = (yield* command(submodule, [
            "rev-parse",
            "--absolute-git-dir",
          ])).stdout.trim();
          const childAdmin = (yield* command(child, [
            "rev-parse",
            "--absolute-git-dir",
          ])).stdout.trim();
          const original = yield* fs.readFileString(`${child}/tracked.txt`);
          const head = (yield* command(child, ["rev-parse", "HEAD"])).stdout.trim();
          const report = yield* service.runNow;
          expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
            outcome: "kept",
            reason: expect.stringContaining("Populated_submodules, submodule_gitdirs"),
          });
          expect(report.counts).toEqual({ removed: 0, kept: 1, failed: 0 });
          for (const retained of [
            worktree,
            admin,
            moduleAdmin,
            childAdmin,
            `${moduleAdmin}/modules/stored`,
          ])
            expect(yield* fs.exists(retained)).toBe(true);
          expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe(original);
          expect((yield* command(child, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head);
          expect(removalArgs()).toEqual([]);
        }),
      ),
  );

  it.live(
    "keeps a task folder's clean and dirty worktrees together until retirement is proved",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, command, setTaskFolderLookup, setThreads, setPolicy } =
            yield* cleanupFixture().pipe(withBigFiles());
          const trackedRepository = Effect.fnUntraced(function* (name: string) {
            const folder = `${repo}/dist/${name}`;
            yield* fs.makeDirectory(folder, { recursive: true });
            yield* command(folder, ["init", "-b", "main"]);
            yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
            yield* command(folder, ["config", "user.name", "Cleanup test"]);
            yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
            yield* command(folder, ["add", "."]);
            yield* command(folder, ["commit", "-m", "initial"]);
            return { name, path: folder };
          });
          const api = yield* trackedRepository("api");
          const web = yield* trackedRepository("web");
          const context = yield* Layer.build(
            layerTaskFoldersWithGit({
              refreshIndexBeforeReturning: true,
              workspaceRoot: repo,
              trackedFolders: [api, web],
              thread: null,
            }).pipe(Layer.provide(NodeCrypto.layer)),
          );
          const taskFolders = Context.get(context, TaskFolders.TaskFolders);
          const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
          const { taskFolder } = yield* taskFolders.create({
            plan: plan!,
            branch: "task",
            projectStart: { refName: "main", baseRefName: "main" },
            startFromOrigin: false,
            projectCommands: "permitted",
          });
          const root = taskFolder.root;
          setTaskFolderLookup((target) => taskFolders.find(target));
          setThreads([
            shell({ branch: "task", worktreePath: root }),
            shell({
              id: ThreadId.make("thread-recent-checkout"),
              branch: "task",
              worktreePath: `${root}/dist/api`,
              lineage: {
                rootThreadId: ThreadId.make("thread-recent-checkout"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              createdAt: at(-DAY_MS),
              updatedAt: at(-DAY_MS),
            }),
          ]);
          // Jones checks retirement proof for the whole task folder before considering any member.
          const held = {
            path: root,
            outcome: "kept",
            reason:
              "Task folder retirement requires preservation and removal proof for every checkout",
            bytes: null,
          };
          const shared = yield* service.runNow;
          expect(shared.entries.find((entry) => entry.path === root)).toMatchObject(held);
          expect(yield* fs.exists(`${root}/dist/api/tracked.txt`)).toBe(true);

          // A nested worktree's uncommitted work must survive its thread's cleanup.
          yield* fs.writeFileString(`${root}/dist/api/tracked.txt`, "uncommitted\n");
          yield* fs.writeFileString(`${api.path}/.git/info/exclude`, "node_modules/\n");
          yield* fs.makeDirectory(`${root}/dist/api/node_modules`);
          yield* fs.writeFileString(`${root}/dist/api/node_modules/big.bin`, "package\n");
          yield* command(`${root}/dist/web`, ["switch", "-c", "feature/web"]);
          setTaskFolderLookup((target) => taskFolders.find(target));
          setThreads([shell({ branch: "task", worktreePath: root })]);

          const report = yield* service.runNow;

          const assertHeld = (result: typeof report) => {
            expect(result.entries.filter((entry) => entry.path?.startsWith(root))).toEqual([
              expect.objectContaining(held),
            ]);
            expect(result.bytesFreed).toBe(0);
          };
          assertHeld(report);
          expect(yield* fs.readFileString(`${root}/dist/api/tracked.txt`)).toBe("uncommitted\n");
          expect(yield* fs.readFileString(`${root}/dist/api/node_modules/big.bin`)).toBe(
            "package\n",
          );
          expect(yield* fs.readFileString(`${root}/dist/web/tracked.txt`)).toBe("original\n");
          expect(
            (yield* command(`${root}/dist/web`, ["branch", "--show-current"])).stdout.trim(),
          ).toBe("feature/web");
          expect(
            (yield* command(web.path, ["for-each-ref", "refs/t3/removed-worktrees/"])).stdout,
          ).toBe("");
          // The thread is alive, so the record keeps the whole layout for when it resumes.
          expect((yield* taskFolders.find(root))?.repositories).toHaveLength(2);

          const checkout = `${root}/dist/api`;
          yield* command(checkout, ["checkout", "--", "tracked.txt"]);
          setPolicy("tracked-changes");
          yield* fs.writeFileString(`${checkout}/notes.txt`, "untracked\n");
          yield* command(api.path, ["worktree", "lock", checkout]);
          assertHeld(yield* service.runNow);
          expect((yield* command(api.path, ["worktree", "list", "--porcelain"])).stdout).toContain(
            "locked",
          );
          expect(yield* fs.readFileString(`${checkout}/notes.txt`)).toBe("untracked\n");
          yield* command(api.path, ["worktree", "unlock", checkout]);

          // Even when Git could only remove part of the checkout, no removal starts.
          const adminDir = (yield* command(checkout, [
            "rev-parse",
            "--absolute-git-dir",
          ])).stdout.trim();
          const stuck = `${adminDir}/scratch`;
          yield* fs.makeDirectory(stuck);
          yield* fs.writeFileString(`${stuck}/f`, "x\n");
          yield* fs.chmod(stuck, 0o555);
          yield* Effect.addFinalizer(() => fs.chmod(stuck, 0o755).pipe(Effect.ignore));
          assertHeld(yield* service.runNow);
          expect(yield* fs.exists(checkout)).toBe(true);
          assertHeld(yield* service.runNow);
          expect(yield* fs.exists(root)).toBe(true);
          yield* fs.chmod(stuck, 0o755);
          assertHeld(yield* service.runNow);
          expect(yield* fs.readFileString(`${stuck}/f`)).toBe("x\n");
          expect(yield* fs.readFileString(`${checkout}/notes.txt`)).toBe("untracked\n");
          expect(yield* fs.readFileString(`${checkout}/node_modules/big.bin`)).toBe("package\n");
          expect(yield* taskFolders.find(root)).toEqual(taskFolder);
          expect(yield* fs.readFileString(`${api.path}/tracked.txt`)).toBe("original\n");
        }),
      ),
  );

  it.live(
    "retires an eligible ordinary linked checkout with unforced removal and absent root/admin",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const f = yield* cleanupFixture();
          const admin = (yield* f.command(f.worktree, [
            "rev-parse",
            "--absolute-git-dir",
          ])).stdout.trim();
          const report = yield* f.service.runNow;
          expect(report.entries.find((entry) => entry.path === f.worktree)?.outcome).toBe(
            "removed",
          );
          expect(yield* f.fs.exists(f.worktree)).toBe(false);
          expect(yield* f.fs.exists(admin)).toBe(false);
          expect(f.removalArgs()).toEqual([["worktree", "remove", "--", f.worktree]]);
        }),
      ),
  );

  // Upstream removes a merged task folder here. Jones keeps every registered task folder until the
  // retirement path holds preservation and removal proof for each checkout, so a merged pull request
  // alone, with or without an unpushed tracked commit, never lets storage cleanup remove it.
  it.live.each([
    {
      name: "keeps a task folder whose thread's pull request was merged until retirement proof",
      trackedCommit: false,
      gitlink: false,
    },
    {
      name: "keeps a merged task folder whose tracked checkout has an unpushed commit",
      trackedCommit: true,
      gitlink: false,
    },
    {
      name: "keeps a merged task folder whose checkout has files inside another repository's gitlink",
      trackedCommit: false,
      gitlink: true,
    },
  ] as const)("$name", ({ trackedCommit, gitlink }) =>
    runCleanupTest(
      Effect.gen(function* () {
        const {
          service,
          fs,
          repo,
          command,
          setTaskFolderLookup,
          setThreads,
          setBranchPullRequests,
        } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: null,
          worktreeSettledAfterDays: null,
        }).pipe(withBigFiles());
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        const folder = gitlink ? `${repo}/nested` : `${repo}/dist/api`;
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* command(folder, ["init", "-b", "main"]);
        yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
        yield* command(folder, ["config", "user.name", "Cleanup test"]);
        yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
        yield* command(folder, ["add", "."]);
        yield* command(folder, ["commit", "-m", "initial"]);
        if (gitlink) {
          const commit = (yield* command(folder, ["rev-parse", "HEAD"])).stdout.trim();
          yield* command(repo, ["add", "nested"]);
          yield* command(repo, ["update-index", "--add", "--cacheinfo", `160000,${commit},other`]);
          yield* command(repo, ["commit", "-m", "configure nested checkout"]);
          yield* command(repo, ["push", "origin", "main"]);
        }
        const context = yield* Layer.build(
          layerTaskFoldersWithGit({
            refreshIndexBeforeReturning: true,
            workspaceRoot: repo,
            trackedFolders: [{ name: "api", path: folder }],
            thread: null,
          }).pipe(Layer.provide(NodeCrypto.layer)),
        );
        const taskFolders = Context.get(context, TaskFolders.TaskFolders);
        const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
        const { taskFolder } = yield* taskFolders.create({
          plan: plan!,
          branch: "task",
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const root = taskFolder.root;
        const projectCheckout = taskFolder.projectPath;
        if (gitlink) yield* fs.writeFileString(`${projectCheckout}/other/precious.txt`, "local\n");
        if (trackedCommit) {
          const trackedCheckout = taskFolder.repositories[0]!.worktreePath;
          yield* fs.writeFileString(`${trackedCheckout}/tracked.txt`, "unpushed\n");
          yield* command(trackedCheckout, ["commit", "-am", "unpushed"]);
          // Its work is not merged, so cleanup is not due there and its packages stay as well.
          yield* fs.writeFileString(`${folder}/.git/info/exclude`, "node_modules/\n");
          yield* fs.makeDirectory(`${trackedCheckout}/node_modules`);
          yield* fs.writeFileString(`${trackedCheckout}/node_modules/big.bin`, "package\n");
          yield* fs.writeFileString(`${trackedCheckout}/notes.txt`, "local\n");
        }
        // The project's branch was pushed, reviewed and merged.
        yield* fs.writeFileString(`${projectCheckout}/tracked.txt`, "shipped\n");
        yield* command(projectCheckout, ["commit", "-am", "ship"]);
        yield* command(projectCheckout, ["push", "origin", "task"]);
        yield* command(repo, ["merge", "--no-ff", "-m", "merge pull request", "task"]);
        yield* command(repo, ["push", "origin", "main"]);
        setBranchPullRequests({
          task: {
            number: 7,
            title: "Task",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "task",
            headSha: (yield* command(repo, ["rev-parse", "task"])).stdout.trim(),
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        setTaskFolderLookup((target) => taskFolders.find(target));
        setThreads([
          shell({
            branch: "task",
            worktreePath: projectCheckout,
            status: "completed",
            createdAt: at(-3 * DAY_MS),
            latestRunCompletedAt: at(-2 * DAY_MS),
            updatedAt: at(-2 * DAY_MS),
          }),
        ]);

        const report = yield* service.runNow;

        expect(report.entries.find((entry) => entry.path === root)).toMatchObject({
          outcome: "kept",
          reason:
            "Task folder retirement requires preservation and removal proof for every checkout",
        });
        expect(yield* fs.exists(root)).toBe(true);
        if (gitlink)
          expect(yield* fs.readFileString(`${projectCheckout}/other/precious.txt`)).toBe("local\n");
      }),
    ),
  );

  it.live.each(["with", "without"])(
    "keeps files inside an uninitialized gitlink %s .gitmodules",
    (declaration) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          const commit = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
          if (declaration === "with") {
            yield* fs.writeFileString(
              `${worktree}/.gitmodules`,
              '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n',
            );
            yield* command(worktree, ["add", ".gitmodules"]);
          }
          yield* command(worktree, [
            "update-index",
            "--add",
            "--cacheinfo",
            `160000,${commit},lib`,
          ]);
          yield* command(worktree, ["commit", "-m", "record gitlink"]);
          yield* fs.makeDirectory(`${worktree}/lib`);
          const notes = `${worktree}/lib/notes.txt`;
          yield* fs.writeFileString(notes, "local work\n");
          expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");

          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect(yield* fs.readFileString(notes)).toBe("local work\n");
          yield* fs.remove(notes);
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );

  it.live("keeps nested submodule files protected by the current keep rule", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, submodule, child, command, setPolicy } =
          yield* submoduleCleanupFixture();
        setPolicy("tracked-changes");
        yield* fs.writeFileString(`${child}/tracked.txt`, "local edit\n");
        expect(
          (yield* service.runNow).entries.find((entry) => entry.path === worktree),
        ).toMatchObject({ outcome: "kept" });
        expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
        const pause = ["-c", "sequence.editor=echo break >", "rebase", "--autostash", "-i", "HEAD"];
        yield* command(child, pause);
        expect((yield* command(child, ["status", "--porcelain"])).stdout).toBe("");
        expect(
          (yield* service.runNow).entries.find((entry) => entry.path === worktree),
        ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("in progress") });
        yield* command(child, ["rebase", "--abort"]);
        expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
        yield* fs.writeFileString(`${child}/tracked.txt`, "original\n");
        setPolicy("any-local-files");
        yield* fs.writeFileString(`${child}/.env`, "local secret\n");
        expect(
          (yield* service.runNow).entries.find((entry) => entry.path === worktree),
        ).toMatchObject({ outcome: "kept" });
        expect(yield* fs.readFileString(`${child}/.env`)).toBe("local secret\n");

        yield* fs.remove(`${child}/.env`);
        yield* command(submodule, ["submodule", "deinit", "child"]);
        yield* fs.writeFileString(`${child}/.env`, "secret after deinit\n");
        const report = yield* service.runNow;
        expect({
          outcome: report.entries.find((entry) => entry.path === worktree)?.outcome,
          contents: (yield* fs.exists(`${child}/.env`))
            ? yield* fs.readFileString(`${child}/.env`)
            : null,
        }).toEqual({ outcome: "kept", contents: "secret after deinit\n" });

        yield* fs.remove(`${child}/.env`);
        setPolicy("uncommitted-changes");
        yield* fs.writeFileString(`${child}/notes.txt`, "notes after deinit\n");
        const untrackedReport = yield* service.runNow;
        expect({
          outcome: untrackedReport.entries.find((entry) => entry.path === worktree)?.outcome,
          contents: (yield* fs.exists(`${child}/notes.txt`))
            ? yield* fs.readFileString(`${child}/notes.txt`)
            : null,
        }).toEqual({ outcome: "kept", contents: "notes after deinit\n" });
      }),
    ),
  );

  it.live("keeps unpushed submodule history after checkout and deinitialization", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, submodule, child, command, recordSubmodules } =
          yield* submoduleCleanupFixture();
        yield* command(child, ["checkout", "-b", "local-only"]);
        yield* fs.writeFileString(`${child}/tracked.txt`, "unpublished work\n");
        yield* command(child, ["commit", "-am", "local work"]);
        const local = (yield* command(child, ["rev-parse", "HEAD"])).stdout.trim();
        yield* recordSubmodules();
        expect(
          (yield* service.runNow).entries.find((entry) => entry.path === worktree),
        ).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("Populated_submodules, submodule_gitdirs"),
        });
        expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("unpublished work\n");

        yield* command(child, ["checkout", "main"]);
        yield* recordSubmodules();
        expect(
          (yield* service.runNow).entries.find((entry) => entry.path === worktree),
        ).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("Populated_submodules, submodule_gitdirs"),
        });
        const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
        yield* command(submodule, ["submodule", "deinit", "child"]);
        expect(
          (yield* service.runNow).entries.find((entry) => entry.path === worktree),
        ).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("Populated_submodules, submodule_gitdirs"),
        });
        expect(
          (yield* command(worktree, [
            "--git-dir",
            childGit,
            "rev-parse",
            "refs/heads/local-only",
          ])).stdout.trim(),
        ).toBe(local);
        expect(
          (yield* command(worktree, ["--git-dir", childGit, "show", "local-only:tracked.txt"]))
            .stdout,
        ).toBe("unpublished work\n");
        yield* command(worktree, ["--git-dir", childGit, "branch", "-D", "local-only"]);
        expect(
          (yield* service.runNow).entries.find((entry) => entry.path === worktree),
        ).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("Populated_submodules, submodule_gitdirs"),
        });
        expect(
          (yield* command(worktree, ["--git-dir", childGit, "show", `${local}:tracked.txt`]))
            .stdout,
        ).toBe("unpublished work\n");
      }),
    ),
  );

  it.live("keeps submodules when stored repository metadata is malformed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, submodule, child, command, setPolicy } =
          yield* submoduleCleanupFixture();
        setPolicy("tracked-changes");
        const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
        yield* command(submodule, ["submodule", "deinit", "child"]);
        yield* fs.writeFileString(`${childGit}/HEAD`, "not a ref\n");
        yield* fs.writeFileString(`${worktree}/notes.txt`, "keep while the worktree stays\n");
        expect(
          (yield* service.runNow).entries.find((entry) => entry.path === worktree),
        ).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("Populated_submodules, submodule_gitdirs"),
        });
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.readFileString(`${childGit}/HEAD`)).toBe("not a ref\n");
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe(
          "keep while the worktree stays\n",
        );
      }),
    ),
  );
});

describe.concurrent("subagent worktree ownership", () => {
  it.effect.each([
    "child",
    "grandchild",
    "immediate",
    "active-parent",
    "recent-settle",
    "settle-grace",
    "recent-child-activity",
    "running-child",
    "pending-child",
    "running-parent",
    "pending-parent",
    "unsettled-child",
    "pinned-child",
    "fork",
    "missing-parent",
    "cycle",
  ] as const)("checks isolated subagent settlement (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: scenario === "immediate" ? 0 : 8,
      });
      const root = shell({
        settledAt:
          scenario === "active-parent"
            ? null
            : scenario === "recent-settle" || scenario === "settle-grace"
              ? at(-30_000)
              : scenario === "immediate"
                ? at(-120_000)
                : at(-20 * DAY_MS),
        settledOverride: scenario === "active-parent" ? null : "settled",
        updatedAt: scenario === "settle-grace" ? at(-30_000) : at(-10 * DAY_MS),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch: "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : ["grandchild", "running-parent", "pending-parent"].includes(scenario)
                  ? ThreadId.make("middle")
                  : root.id,
          rootThreadId: root.id,
          relationshipToParent: scenario === "fork" ? "fork" : "subagent",
        },
        status: scenario === "running-child" ? "running" : "completed",
        pendingBackgroundTasks:
          scenario === "pending-child" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt: scenario === "recent-child-activity" ? at(-2 * DAY_MS) : null,
        settledOverride: scenario === "unsettled-child" ? "active" : null,
        pinnedAt: scenario === "pinned-child" ? at(-DAY_MS) : null,
      });
      const middle = shell({
        id: ThreadId.make("middle"),
        status: scenario === "running-parent" ? "running" : "idle",
        pendingBackgroundTasks:
          scenario === "pending-parent" ? [{ taskId: "task", kind: "command" }] : [],
        lineage: {
          parentThreadId: root.id,
          rootThreadId: root.id,
          relationshipToParent: "subagent",
        },
      });
      fixture.setThreads([child, middle, root]);
      const report = yield* fixture.service.runNow;
      const removed = ["child", "grandchild", "immediate"].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: child.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? scenario === "immediate"
            ? "Settled for 0 days"
            : "Settled for 20 days"
          : scenario === "settle-grace"
            ? "Settled moments ago"
            : scenario === "recent-settle"
              ? "Settled for 0 of 8 days"
              : scenario === "recent-child-activity"
                ? "Settled for 2 of 8 days"
                : scenario === "running-child" || scenario === "pending-child"
                  ? "Thread is running or has pending work"
                  : scenario === "pinned-child"
                    ? "Thread is pinned"
                    : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each(["merge", "squash"] as const)(
    "removes an isolated subagent worktree whose branch reached the default branch through its parent's merged pull request (%s)",
    (strategy) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "subagent work\n");
        yield* command(worktree, ["commit", "-am", "subagent work"]);
        // The parent merges the subagent's branch into its own and ships one pull request.
        yield* command(repo, ["branch", "parent-branch", "main"]);
        yield* command(repo, ["checkout", "parent-branch"]);
        yield* command(repo, ["merge", "--no-ff", "-m", "merge subagent", "feature"]);
        yield* command(repo, ["checkout", "main"]);
        if (strategy === "merge") {
          yield* command(repo, [
            "merge",
            "--no-ff",
            "-m",
            "merge parent pull request",
            "parent-branch",
          ]);
        } else {
          yield* command(repo, ["merge", "--squash", "parent-branch"]);
          yield* command(repo, ["commit", "-m", "squash parent pull request"]);
        }
        yield* command(repo, ["push", "origin", "main"]);
        const parentHead = (yield* command(repo, ["rev-parse", "parent-branch"])).stdout.trim();
        fixture.setBranchPullRequests({
          "parent-branch": {
            number: 7,
            title: "Parent work",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "parent-branch",
            headSha: parentHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        const parent = shell({
          branch: "parent-branch",
          status: "completed",
          settledAt: at(-DAY_MS),
          createdAt: at(-3 * DAY_MS),
          updatedAt: at(-DAY_MS),
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, parent]);

        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === child.id)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "removes a detached review worktree whose commit is the head of a squash-merged pull request with its branch deleted",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        // Someone else's pull request branch, with two commits so the squash has its own patch id.
        yield* command(repo, ["branch", "pr-branch", "main"]);
        yield* command(repo, ["checkout", "pr-branch"]);
        yield* fs.writeFileString(`${repo}/tracked.txt`, "first\n");
        yield* command(repo, ["commit", "-am", "first"]);
        yield* fs.writeFileString(`${repo}/tracked.txt`, "second\n");
        yield* command(repo, ["commit", "-am", "second"]);
        yield* command(repo, ["push", "origin", "pr-branch"]);
        const prHead = (yield* command(repo, ["rev-parse", "pr-branch"])).stdout.trim();
        // The review worktree checks out the pull request head detached.
        yield* command(worktree, ["checkout", "--detach", prHead]);
        yield* command(repo, ["checkout", "main"]);
        yield* command(repo, ["branch", "-D", "feature"]);
        yield* command(repo, ["merge", "--squash", "pr-branch"]);
        yield* command(repo, ["commit", "-m", "squash pull request"]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["branch", "-D", "pr-branch"]);
        yield* command(repo, ["push", "origin", "--delete", "pr-branch"]);
        yield* command(repo, ["fetch", "--prune", "origin"]);
        fixture.setBranchPullRequests({
          "pr-branch": {
            number: 7,
            title: "Reviewed work",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "pr-branch",
            headSha: prHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        fixture.setThreads([
          shell({
            branch: "t3/review-pr-branch",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            createdAt: at(-3 * DAY_MS),
            updatedAt: at(-DAY_MS),
          }),
        ]);

        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "parent-unsettled",
    "parent-resettled",
    "child-unsettled",
    "intermediate-running",
    "intermediate-pending",
  ] as const)("cancels inherited settlement during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 0,
        });
        const root = shell({ settledAt: at(-20 * DAY_MS), settledOverride: "settled" });
        const middle = shell({
          id: ThreadId.make("middle"),
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: fixture.worktree,
          lineage: {
            parentThreadId: middle.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, middle, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          { ...child, settledOverride: change === "child-unsettled" ? "active" : null },
          {
            ...middle,
            status: change === "intermediate-running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "intermediate-pending" ? [{ taskId: "task", kind: "command" }] : [],
          },
          change === "child-unsettled" || change.startsWith("intermediate-")
            ? root
            : {
                ...root,
                settledAt: change === "parent-resettled" ? at(0) : null,
                settledOverride: change === "parent-resettled" ? "settled" : "active",
                updatedAt: at(0),
              },
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Parent settlement changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );

  it.effect.each([
    "idle",
    "grandchild",
    "branchless",
    "branchless-running",
    "null-branch",
    "stale-branch",
    "isolated-owner",
    "fork-owner",
    "missing-parent",
    "cycle",
    "two-tops",
    "wrong-root",
    "running",
    "pending",
    "unrelated",
    "fork",
    "side-chat",
    "recent-activity",
    "recent-inactive",
    "recent-grace",
    "recent-settle",
    "child-settled-now",
    "child-settled-only",
  ] as const)("checks the whole owner group (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: scenario === "recent-inactive" ? null : 8,
          worktreeAfterDays: scenario === "recent-inactive" ? 8 : null,
        },
      });
      const root = shell({
        branch: ["branchless", "branchless-running"].includes(scenario) ? null : "feature",
        worktreePath: fixture.worktree,
        settledAt: scenario === "child-settled-only" ? null : at(-20 * DAY_MS),
        ...(scenario === "isolated-owner" || scenario === "fork-owner"
          ? {
              lineage: {
                parentThreadId: ThreadId.make("ancestor"),
                rootThreadId: ThreadId.make("ancestor"),
                relationshipToParent:
                  scenario === "fork-owner" ? ("fork" as const) : ("subagent" as const),
              },
            }
          : {}),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch:
          scenario === "null-branch"
            ? null
            : scenario === "stale-branch"
              ? "t3/15a6e5ae"
              : "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : scenario === "two-tops"
                  ? null
                  : root.id,
          rootThreadId:
            scenario === "wrong-root" ? ThreadId.make("other-root") : root.lineage.rootThreadId,
          relationshipToParent:
            scenario === "fork" || scenario === "side-chat"
              ? "fork"
              : scenario === "unrelated"
                ? null
                : "subagent",
          ...(scenario === "side-chat" ? { sideChat: true } : {}),
        },
        status: ["running", "branchless-running"].includes(scenario) ? "running" : "completed",
        pendingBackgroundTasks: scenario === "pending" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt:
          scenario === "recent-activity" || scenario === "recent-inactive"
            ? at(-2 * DAY_MS)
            : scenario === "recent-grace"
              ? at(-30_000)
              : null,
        settledAt: scenario === "child-settled-only" ? at(-20 * DAY_MS) : null,
      });
      const grandchild = {
        ...child,
        id: ThreadId.make("grandchild"),
        lineage: { ...child.lineage, parentThreadId: child.id },
      };
      fixture.setThreads(
        scenario === "grandchild"
          ? [grandchild, child, root]
          : scenario === "isolated-owner" || scenario === "fork-owner"
            ? [child, root, shell({ id: ThreadId.make("ancestor") })]
            : [child, root],
      );
      if (scenario === "recent-settle" || scenario === "child-settled-now")
        fixture.setThreads([
          {
            ...child,
            settledAt: scenario === "recent-settle" ? at(0) : at(-20 * DAY_MS),
            updatedAt: at(0),
          },
          root,
        ]);
      const report = yield* fixture.service.runNow;
      const removed = ["idle", "grandchild", "isolated-owner", "fork-owner", "side-chat"].includes(
        scenario,
      );
      const shared = [
        "unrelated",
        "fork",
        "missing-parent",
        "cycle",
        "two-tops",
        "wrong-root",
      ].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: shared ? child.id : root.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? "Settled for 20 days"
          : ["running", "pending", "branchless-running"].includes(scenario)
            ? "Thread is running or has pending work"
            : shared
              ? "Shared by 2 threads"
              : scenario === "null-branch" || scenario === "stale-branch"
                ? "A subagent thread's branch differs from this worktree's branch"
                : scenario === "recent-activity"
                  ? "Settled for 2 of 8 days"
                  : scenario === "recent-inactive"
                    ? "Inactive for 2 of 8 days"
                    : ["recent-grace", "recent-settle", "child-settled-now"].includes(scenario)
                      ? "Settled moments ago"
                      : scenario === "branchless"
                        ? "Thread has no branch"
                        : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "running",
    "pending",
    "activity",
    "unrelated",
    "settled",
    "resettled",
    "null-branch",
    "stale-branch",
  ] as const)("cancels removal when a child changes during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const root = shell({ branch: "feature", worktreePath: fixture.worktree });
        const child = {
          ...root,
          id: ThreadId.make("child"),
          settledAt: change === "resettled" ? at(-20 * DAY_MS) : null,
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent" as const,
          },
        };
        fixture.setThreads([child, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          root,
          {
            ...child,
            branch:
              change === "null-branch"
                ? null
                : change === "stale-branch"
                  ? "t3/15a6e5ae"
                  : child.branch,
            settledAt: change === "settled" ? at(-20 * DAY_MS) : child.settledAt,
            updatedAt: change === "settled" || change === "resettled" ? at(0) : child.updatedAt,
            status: change === "running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "pending" ? [{ taskId: "task", kind: "command" }] : [],
            latestRunCompletedAt: change === "activity" ? at(-DAY_MS) : null,
          },
          ...(change === "unrelated" ? [shell({ ...root, id: ThreadId.make("other") })] : []),
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
});

describe.concurrent("deleted thread worktrees", () => {
  const parent = (worktreePath: string) =>
    shell({ branch: "feature", worktreePath, deletedAt: at(-DAY_MS) });
  // Deleting the parent leaves its native subagent thread in the projection.
  const subagent = (
    owner: OrchestrationV2ThreadShell,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shell({
      id: ThreadId.make("child"),
      title: "Subagent",
      branch: "feature",
      worktreePath: owner.worktreePath,
      status: "completed",
      createdBy: "agent",
      creationSource: "provider",
      lineage: {
        rootThreadId: owner.id,
        parentThreadId: owner.id,
        relationshipToParent: "subagent",
      },
      ...overrides,
    });

  it.effect.each(["no subagents", "native subagent", "a live thread in a subdirectory"] as const)(
    "cleans up a deleted thread's worktree with %s",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        const shared = scenario === "a live thread in a subdirectory";
        if (shared) {
          const checkoutPath = `${fixture.worktree}/packages/app`;
          yield* fixture.fs.makeDirectory(checkoutPath, { recursive: true });
          yield* fixture.fs.writeFileString(`${checkoutPath}/app.txt`, "app\n");
          yield* fixture.command(fixture.worktree, ["add", "packages/app"]);
          yield* fixture.command(fixture.worktree, ["commit", "-m", "add app"]);
          const id = ThreadId.make("subdirectory-thread");
          fixture.setThreads([
            shell({
              id,
              worktreePath: checkoutPath,
              lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
            }),
          ]);
        } else {
          fixture.setThreads(scenario === "native subagent" ? [subagent(owner)] : []);
        }
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
          outcome: shared ? "kept" : "removed",
          reason: shared ? "Shared by 2 threads" : "Thread was deleted",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(shared);
        if (!shared) {
          expect(fixture.deletionEvidence()).toEqual({
            worktreeRemovalCalls: 1,
            deletionRefusals: [],
            qualifiedDeletions: 1,
          });
        }
      }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );

  it.effect("inspects a dirty worktree shared by deleted threads once per sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const owner = parent(fixture.worktree);
      fixture.setThreads([]);
      fixture.setDeletedThreads([owner, subagent(owner, { deletedAt: at(-DAY_MS) })]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "uncommitted\n");

      const report = yield* fixture.service.runNow;
      expect(fixture.statusCommands()).toBe(1);
      expect(report.entries.filter((entry) => entry.path === fixture.worktree)).toMatchObject([
        { outcome: "kept", reason: "Has uncommitted changes (1 file)" },
        { outcome: "kept", reason: "Has uncommitted changes (1 file)" },
      ]);

      yield* fixture.command(fixture.worktree, ["restore", "tracked.txt"]);
      yield* fixture.service.runNow;
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  // Releases one stopped-session event after the startup sweep and returns the snapshot reads it caused.
  const stopSessionAfterStartupSweep = (
    fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
    threadId: ThreadId,
    beforeStop: Effect.Effect<void> = Effect.void,
    cwd = fixture.worktree,
  ) =>
    Effect.gen(function* () {
      const startupSwept = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      const stopped: OrchestrationV2DomainEvent = {
        id: EventId.make("event:session-stopped"),
        type: "provider-session.updated",
        threadId,
        occurredAt: at(0),
        payload: {
          id: ProviderSessionId.make("session-1"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "stopped",
          cwd,
          model: null,
          capabilities: CodexProviderCapabilities,
          createdAt: at(-DAY_MS),
          updatedAt: at(0),
          lastError: null,
        },
      };
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(startupSwept)).pipe(
          Stream.flatMap(() => Stream.make(stopped)),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      yield* beforeStop;
      const readsBefore = fixture.snapshotReads();
      yield* Deferred.succeed(startupSwept, undefined);
      yield* Deferred.await(delivered);
      yield* fixture.service.drain;
      return fixture.snapshotReads() - readsBefore;
    });

  it.effect("does not sweep when a live thread's session stops and no deleted worktree waits", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const reads = yield* stopSessionAfterStartupSweep(fixture, ThreadId.make("thread-1"));
      expect(reads, "a live thread's stopped session re-read every thread").toBe(0);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("keeps a deleted No project thread's scratch folder without ownership evidence", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
        worktreeKeepWhen: "tracked-changes",
      });
      const scratchRoot = `${fixture.config.baseDir}/scratch`;
      const folder = `${scratchRoot}/quiet-otter`;
      yield* fixture.fs.makeDirectory(folder, { recursive: true });
      yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
      fixture.setProjectRoots([scratchRoot]);
      fixture.setStoredWorktreePaths([]);
      fixture.setThreads([]);
      fixture.setDeletedThreads([
        shell({ worktreePath: folder, branch: null, deletedAt: at(-DAY_MS) }),
      ]);
      const report = yield* fixture.service.runNow;
      expect(report.entries).toEqual([
        expect.objectContaining({
          path: folder,
          outcome: "kept",
          reason: "Scratch cleanup ownership classification unavailable",
        }),
      ]);
      expect(yield* fixture.fs.exists(folder)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree once its session stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        owner.id,
        Effect.sync(() => fixture.setSessionLive(false)),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      expect(fixture.deletionEvidence()).toEqual({
        worktreeRemovalCalls: 1,
        deletionRefusals: [],
        qualifiedDeletions: 1,
      });
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );

  it.effect("keeps reporting a deleted thread's worktree whose removal did not finish", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([]);
      fixture.lockAtRemoval();
      const first = yield* fixture.service.runNow;
      expect(first.entries).toMatchObject([{ path: fixture.worktree, outcome: "failed" }]);

      const later = yield* fixture.service.runNow;
      expect(fixture.deletionEvidence().worktreeRemovalCalls).toBe(1);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      expect(later.entries).toMatchObject([
        {
          path: fixture.worktree,
          threadId: owner.id,
          outcome: "kept",
          reason: "An earlier removal was tried once and is not repeated",
        },
      ]);

      // Someone takes the folder away, then uses its path for another project.
      yield* fixture.fs.remove(fixture.worktree, { recursive: true });
      expect((yield* fixture.service.runNow).entries).toEqual([]);
      yield* fixture.command(fixture.repo, ["init", fixture.worktree]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/other.txt`, "another project\n");
      expect((yield* fixture.service.runNow).entries).toEqual([]);
      expect(yield* fixture.fs.exists(`${fixture.worktree}/other.txt`)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("says nothing about another project at a removed worktree's path", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      fixture.setDeletedThreads([parent(fixture.worktree)]);
      fixture.setThreads([]);
      const first = yield* fixture.service.runNow;
      expect(first.entries).toMatchObject([{ path: fixture.worktree, outcome: "removed" }]);

      yield* fixture.command(fixture.repo, ["init", fixture.worktree]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/other.txt`, "another project\n");
      expect((yield* fixture.service.runNow).entries).toEqual([]);
      expect(yield* fixture.fs.exists(`${fixture.worktree}/other.txt`)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree once a live thread's session in it stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      const child = subagent(owner);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([child]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        child.id,
        Effect.gen(function* () {
          expect((yield* fixture.service.latestReport)?.entries[0]).toMatchObject({
            threadId: owner.id,
            outcome: "kept",
            reason: "Provider session is still open",
          });
          fixture.setSessionLive(false);
        }),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      expect(fixture.deletionEvidence()).toEqual({
        worktreeRemovalCalls: 1,
        deletionRefusals: [],
        qualifiedDeletions: 1,
      });
      const bindings = yield* fixture.admissionBindings();
      expect(bindings).toHaveLength(1);
      expect(JSON.parse(bindings[0]!.binding_json)).toMatchObject({
        schema: "jones.deletion-admission/v3",
        completedNativeMembers: [
          { threadId: child.id, payloadSha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
        ],
        target: { path: fixture.worktree, force: false },
      });
    }).pipe(Effect.provide(cleanupTestLayer), Effect.scoped),
  );

  it.effect("waits out the settle grace of a subagent that just settled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner, { settledAt: at(0), updatedAt: at(0) })]);
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Settled moments ago",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );
});

describe.concurrent("orphan worktree reports", () => {
  it.live("reports a linked worktree inside a plain folder and probes only those", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = `${fixture.config.worktreesDir}/repository/replay`;
        const nested = `${replay}/1376`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", nested]);
        for (const folder of [nested, replay]) yield* fixture.fs.utimes(folder, 1, 1);
        const { entries } = yield* fixture.service.runNow;
        expect(entries.map(({ path, reason }) => ({ path, reason }))).toEqual([
          { path: nested, reason: "No thread uses this worktree" },
        ]);
        const [call, ...rest] = fixture.worktreeListCalls();
        expect(rest).toEqual([]);
        const include = call?.include;
        assert(typeof include === "function");
        expect(include(nested)).toBe(true);
        expect(include(fixture.worktree)).toBe(false);
      }),
    ),
  );

  it.live.each(["nested", "direct", "annexed"] as const)(
    "reports a linked orphan's size without removing its files (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const orphan = `${fixture.config.worktreesDir}/${location === "nested" ? "repository/" : ""}orphan`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
          if (location === "annexed") yield* annexWorktree(fixture, orphan);
          const sizes = yield* Effect.forEach(
            // Links are not measured, and the annexed `.git` is one.
            (yield* fixture.fs.readDirectory(orphan)).filter(
              (name) => location !== "annexed" || name !== ".git",
            ),
            (name) => allocatedBytes(fixture.fs, `${orphan}/${name}`),
          );
          const outside = yield* fixture.fs.makeTempDirectoryScoped();
          yield* fixture.fs.writeFileString(`${outside}/external`, "outside data");
          yield* fixture.fs.symlink(outside, `${orphan}/linked-directory`);
          yield* fixture.fs.symlink(`${outside}/missing`, `${orphan}/dangling-link`);
          yield* fixture.fs.utimes(orphan, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            {
              kind: "worktree",
              outcome: "kept",
              reason: "No thread uses this worktree",
              path: orphan,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: sizes.reduce((sum, size) => sum + size, 0),
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.readFileString(`${orphan}/tracked.txt`)).toBe("original\n");
          expect(yield* fixture.fs.readFileString(`${outside}/external`)).toBe("outside data");
          expect(
            (yield* fixture.command(orphan, ["rev-parse", "--is-inside-work-tree"])).stdout.trim(),
          ).toBe("true");
        }),
      ),
  );

  it.live("uses the worktree-path index and tolerates malformed payloads", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        let query = "";
        const fixture = yield* cleanupFixture(
          undefined,
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const text = args[0].join("");
              if (text.includes("SELECT DISTINCT") && text.includes('AS "worktreePath"'))
                query = text;
              return Reflect.apply(target, thisArg, args);
            },
          }),
        );
        const timestamp = DateTime.formatIso(at(0));
        for (const [id, payload] of [
          ["referenced", JSON.stringify({ worktreePath: fixture.worktree })],
          ["malformed", "{not-json"],
        ] as const) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
               created_at, updated_at, archived_at, payload_json)
            VALUES (${id}, 'project-1', ${id}, 'codex', 'full-access', 'default',
                    ${timestamp}, ${timestamp}, ${timestamp}, ${payload})
          `;
        }
        fixture.setThreads([]);
        yield* fixture.fs.utimes(fixture.worktree, 1, 1);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.counts.failed).toBe(0);
        expect(
          report.entries
            .filter((entry) => entry.kind === "worktree" && entry.threadId === null)
            .map((entry) => entry.path),
        ).toEqual([orphan]);
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`);
        const details = plan.map((row) => row.detail).join("\n");
        expect(details).toContain(
          "USING COVERING INDEX orchestration_v2_projection_threads_worktree_path_idx",
        );
        expect(details).not.toContain("TEMP B-TREE");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live.each([
    { home: "an installed", worktreeHome: false, customFolderOutcome: "removed" },
    { home: "a git worktree's dev", worktreeHome: true, customFolderOutcome: "kept" },
  ] as const)(
    "on $home home, a custom worktrees folder ends $customFolderOutcome",
    ({ worktreeHome, customFolderOutcome }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-dev-checkout-" });
          yield* fs.writeFileString(`${checkout}/.git`, "gitdir: /repo/.git/worktrees/dev\n");
          const baseDir = worktreeHome ? `${checkout}/.t3` : config.baseDir;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              baseDir,
              worktreesDir: `${baseDir}/worktrees`,
            }),
          );
          const customFolder = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-real-worktrees-" }),
          );
          const realWorktree = `${customFolder}/seeded`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "seeded", realWorktree]);
          fixture.setSettings({ worktreesDirectory: customFolder });
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree }),
            shell({
              id: ThreadId.make("seeded"),
              lineage: {
                rootThreadId: ThreadId.make("seeded"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              branch: "seeded",
              worktreePath: realWorktree,
            }),
          ]);

          const { entries } = yield* fixture.service.runNow;

          expect(entries.find((entry) => entry.path === realWorktree)?.outcome).toBe(
            customFolderOutcome,
          );
          expect(yield* fs.exists(realWorktree)).toBe(customFolderOutcome === "kept");
          expect(yield* fs.exists(fixture.worktree)).toBe(false);
        }),
      ),
  );

  it.live.each([["win32", "cwd"]] as const)(
    "matches a terminal at the worktree root with host casing rules (%s, %s)",
    ([platform, field]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
          );
          const upper = fixture.worktree.toUpperCase();
          yield* fixture.openTerminal(
            field === "cwd"
              ? { cwd: upper, worktreePath: null }
              : { cwd: fixture.repo, worktreePath: upper },
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Open terminal" }
              : { outcome: "removed" },
          );
        }),
      ),
  );

  it.live("keeps a worktree while its thread's settle script is queued", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setPendingSettleScripts([shell().id]);
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settle script is queued",
        });
        fixture.setPendingSettleScripts([]);
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
});

describe.concurrent("storage cleanup reports and local file policies", () => {
  it.live("preserves a proposed checkout and publishes its later exact manual retirement", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const reads = fixture.settingsReads();
        const report = yield* fixture.service.retirement({ action: "propose" });
        expect(report.entries).toMatchObject([
          {
            path: fixture.worktree,
            outcome: "kept",
            retirement: { state: "proposed", fingerprint: expect.any(String), receiptId: null },
          },
        ]);
        expect(fixture.settingsReads() - reads).toBe(1);
        expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
          "original\n",
        );
        expect(
          (yield* fixture.command(fixture.repo, ["branch", "--list", "feature"])).stdout,
        ).toContain("feature");
        expect(
          (yield* fixture.command(fixture.repo, ["worktree", "list", "--porcelain"])).stdout,
        ).toContain(`worktree ${fixture.worktree}`);
        expect(fixture.removalArgs()).toEqual([]);
        expect(yield* fixture.retirementRows).toEqual({ receipts: [], disposal: [] });
        const retired = yield* fixture.service.retirement({
          action: "retire",
          threadId: ThreadId.make("thread-1"),
          worktreePath: fixture.worktree,
          expectedFingerprint: report.entries[0]!.retirement!.fingerprint!,
        });
        expect(retired.entries[0]?.retirement?.state).toBe("retired");
        expect(yield* fixture.service.latestReport).toBe(retired);
      }),
    ),
  );

  it.live.each(["thread", "project", "missing-project"] as const)(
    "reports a first candidate's %s metadata failure and still proposes the healthy checkout",
    (failure) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          const brokenId = ThreadId.make("broken-thread");
          const brokenProject = ProjectId.make("missing-project");
          const brokenPath = `${fixture.worktree}-unavailable`;
          fixture.setThreads([
            shell({ id: brokenId, projectId: brokenProject, worktreePath: brokenPath }),
            shell({ branch: "feature", worktreePath: fixture.worktree }),
          ]);
          if (failure === "thread") fixture.failThreadRead(brokenId);
          if (failure === "project") fixture.failProjectRead(brokenProject);
          const reads = fixture.settingsReads();
          const report = yield* fixture.service.retirement({ action: "propose" });
          expect(report.counts).toEqual({ removed: 0, kept: 1, failed: 1 });
          expect(report.entries).toMatchObject([
            {
              threadId: brokenId,
              path: brokenPath,
              outcome: "failed",
              threadTitle: failure === "thread" ? null : "Thread",
              projectPath: null,
              retirement: {
                state: "held",
                fingerprint: null,
                reasonCodes: [
                  failure === "thread"
                    ? "thread_metadata_unavailable"
                    : failure === "project"
                      ? "project_metadata_unavailable"
                      : "project_metadata_missing",
                ],
              },
            },
            { path: fixture.worktree, outcome: "kept", retirement: { state: "proposed" } },
          ]);
          expect(fixture.settingsReads() - reads).toBe(1);
          if (failure === "missing-project") {
            const sole = yield* fixture.service.retirement({
              action: "propose",
              threadId: brokenId,
            });
            expect(sole.counts).toEqual({ removed: 0, kept: 0, failed: 1 });
            expect(sole.entries[0]?.retirement?.reasonCodes).toEqual(["project_metadata_missing"]);
          }
        }),
      ),
  );

  it.live("leaves the last manual report intact when proposal settings cannot be read", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const proposal = yield* fixture.service.retirement({ action: "propose" });
        const error = new ServerSettingsError({
          settingsPath: fixture.config.settingsPath,
          operation: "read-file",
          cause: "synthetic settings failure",
        });
        fixture.failSettings(error);
        const result = yield* fixture.service.retirement({ action: "propose" }).pipe(Effect.result);
        expect(Result.isFailure(result) && result.failure).toBe(error);
        expect(yield* fixture.service.latestReport).toBe(proposal);
        expect(yield* fixture.retirementRows).toEqual({ receipts: [], disposal: [] });
      }),
    ),
  );

  it.effect.each(["before-sweep", "overlapping-sweep"] as const)(
    "preserves a manual proposal through automatic completion (%s) and allows later manual reports",
    (timing) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          let proposal;
          if (timing === "before-sweep")
            proposal = yield* fixture.service.retirement({ action: "propose" });
          yield* fixture.activate(Stream.empty);
          yield* Deferred.await(fixture.measuring);
          if (timing === "overlapping-sweep")
            proposal = yield* fixture.service.retirement({ action: "propose" });
          expect(proposal?.entries[0]?.retirement?.state).toBe("proposed");
          yield* Deferred.succeed(fixture.resume, undefined);
          yield* fixture.service.drain;
          expect(yield* fixture.service.latestReport).toBe(proposal);
          expect(yield* fixture.service.reports.pipe(Stream.take(1), Stream.runCollect)).toEqual([
            proposal,
          ]);
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
          expect(fixture.removalArgs()).toHaveLength(1);
          const nextProposal = yield* fixture.service.retirement({ action: "propose" });
          expect(yield* fixture.service.latestReport).toBe(nextProposal);
          const cleanup = yield* fixture.service.runNow;
          expect(yield* fixture.service.latestReport).toBe(cleanup);
        }),
      ),
  );

  it.effect(
    "classifies actual automatic inventory reads and later manual reads in the queued sweep",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              activeRunId: RunId.make("active-run"),
            }),
          ]);
          yield* fixture.activate(Stream.empty);
          yield* fixture.service.reports.pipe(
            Stream.filter((report) => report !== null),
            Stream.take(1),
            Stream.runCollect,
          );
          yield* fixture.service.drain;
          const automatic = fixture.snapshotReadPriorities();
          expect(automatic.length).toBeGreaterThan(0);
          expect(automatic.every((priority) => priority === "background")).toBe(true);
          yield* fixture.service.runNow;
          const manual = fixture.snapshotReadPriorities().slice(automatic.length);
          expect(manual.length).toBeGreaterThan(0);
          expect(manual.every((priority) => priority === "interactive")).toBe(true);
        }),
      ),
  );

  it.effect("publishes successive automatic reports when there is no manual report", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.disable();
        yield* fixture.activate(Stream.empty);
        const [first] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;
        yield* TestClock.adjust("1 hour");
        const [second] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null && report !== first),
          Stream.take(1),
          Stream.runCollect,
        );
        expect(first?.trigger).toBe("automatic");
        expect(second?.trigger).toBe("automatic");
        expect(yield* fixture.service.latestReport).toBe(second);
      }),
    ),
  );

  it.effect("automatically removes an eligible archived thread checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.activate(Stream.empty);
        const [report] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;
        expect(report).toMatchObject({
          trigger: "automatic",
          counts: { removed: 1, kept: 0, failed: 0 },
          entries: [
            {
              threadId: "thread-1",
              path: fixture.worktree,
              outcome: "removed",
              reason: "Inactive for 30 days",
            },
          ],
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect(
    "keeps a worktree another thread reaches through a destination retargeted into it",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const outside = `${fixture.worktree.slice(0, fixture.worktree.lastIndexOf("/", fixture.worktree.lastIndexOf("/") - 1))}/outside`;
          const destination = `${outside}/destination`;
          const alias = `${outside}/alias`;
          yield* fixture.fs.makeDirectory(destination, { recursive: true });
          yield* fixture.fs.symlink(destination, alias);
          yield* fixture.fs.makeDirectory(`${fixture.worktree}/src`);
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
            shell({
              id: ThreadId.make("thread-2"),
              lineage: {
                rootThreadId: ThreadId.make("thread-2"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              worktreePath: alias,
            }),
          ]);
          let retargeted = false;
          // After the sweep resolved the alias, its destination becomes a link into the worktree.
          // Jones: the fixture swaps only the task-folder lookup.
          fixture.setTaskFolderLookup(() =>
            Effect.gen(function* () {
              if (!retargeted) {
                retargeted = true;
                yield* fixture.fs.rename(destination, `${outside}/moved`);
                yield* fixture.fs.symlink(`${fixture.worktree}/src`, destination);
              }
              return null;
            }).pipe(Effect.orDie),
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries.find((entry) => entry.threadId === "thread-1")).toMatchObject({
            outcome: "kept",
            reason: "Shared by 2 threads",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect(
    "keeps a scratch folder when a project root symlink is retargeted into it before final removal",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          const nestedProject = `${folder}/project`;
          const outside = `${fixture.config.baseDir}/outside-project`;
          const projectLink = `${fixture.config.baseDir}/linked-project`;
          yield* fixture.fs.makeDirectory(nestedProject, { recursive: true });
          yield* fixture.fs.makeDirectory(outside, { recursive: true });
          yield* fixture.fs.symlink(outside, projectLink);
          fixture.setProjectRoots([scratchRoot, projectLink]);
          fixture.setStoredWorktreePaths([]);
          fixture.setPolicy("tracked-changes");
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          fixture.setOpenSessionCwd(folder);
          fixture.setSessionLive(false);
          let retargeted = false;
          // Retarget after pre-lease screening cached `projectLink -> outside`, before the leased check.
          fixture.setOnLiveCheck(
            Effect.gen(function* () {
              if (retargeted) return;
              retargeted = true;
              yield* fixture.fs.remove(projectLink);
              yield* fixture.fs.symlink(nestedProject, projectLink);
            }).pipe(Effect.orDie),
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            expect.objectContaining({
              path: folder,
              outcome: "kept",
              reason: "Contains a project checkout",
            }),
          ]);
          expect(yield* fixture.fs.exists(nestedProject)).toBe(true);
        }),
      ),
  );
  it.effect(
    "keeps an eligible scratch folder without positive ownership and native-start exclusion",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          yield* fixture.fs.makeDirectory(folder, { recursive: true });
          yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
          fixture.setProjectRoots([scratchRoot]);
          fixture.setStoredWorktreePaths([]);
          // Only this rule lets cleanup delete untracked files, which is all a scratch folder has.
          fixture.setPolicy("tracked-changes");
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            expect.objectContaining({
              path: folder,
              outcome: "kept",
              reason: "Scratch cleanup ownership classification unavailable",
            }),
          ]);
          expect(yield* fixture.fs.readFileString(`${folder}/notes.md`)).toBe("scratch\n");
        }),
      ),
  );
  it.effect.each([
    {
      name: "a Git repository in a subfolder",
      policy: "tracked-changes",
      repository: "clone/.git",
      reason: "Contains a nested Git repository",
    },
    { name: "files under the default keep rule", reason: "Has local files (notes.md)" },
    {
      name: "a scheduled task",
      policy: "tracked-changes",
      scheduled: true,
      reason: "Thread has a scheduled task",
    },
  ] as const)(
    "keeps an idle No project thread's scratch folder with $name",
    ({
      policy,
      repository,
      scheduled,
      reason,
    }: {
      readonly policy?: WorktreeKeepWhen;
      readonly repository?: string;
      readonly scheduled?: boolean;
      readonly reason: string;
    }) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          yield* fixture.fs.makeDirectory(
            repository === undefined ? folder : `${folder}/${repository}`,
            { recursive: true },
          );
          yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
          // No thread owns this one, so it is listed and never removed.
          const leftover = `${scratchRoot}/leftover`;
          yield* fixture.fs.makeDirectory(leftover);
          yield* fixture.fs.utimes(leftover, 1, 1);
          fixture.setProjectRoots([scratchRoot]);
          fixture.setStoredWorktreePaths([]);
          if (policy !== undefined) fixture.setPolicy(policy);
          if (scheduled) fixture.setScheduledThreadIds(["thread-1"]);
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.map(({ path, outcome, reason }) => ({ path, outcome, reason })),
          ).toEqual([
            { path: leftover, outcome: "kept", reason: "No thread uses this folder" },
            { path: folder, outcome: "kept", reason },
          ]);
          expect(yield* fixture.fs.exists(`${folder}/notes.md`)).toBe(true);
        }),
      ),
  );
  it.effect("keeps a thread's worktree folder that lost its .git link", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
        ]);
        yield* fixture.fs.remove(`${fixture.worktree}/.git`);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: fixture.worktree, outcome: "kept" }),
        ]);
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
      }),
    ),
  );

  const legacyLeftoverReason =
    "Leftover Git metadata is retained until its checkout custody is verified.";
  const recordLegacyWorktreeLeftover = Effect.fnUntraced(function* (
    fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
  ) {
    const { command, config, fs, repo, worktree } = fixture;
    const adminDir = (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
    // Seed the saved legacy outcome directly. The runner's permissions can change how Git removes a worktree.
    yield* command(repo, ["worktree", "remove", "--", worktree]);
    const record = `${config.stateDir}/storage-cleanup-leftovers.json`;
    const entry = {
      kind: "worktree",
      outcome: "kept",
      reason: "",
      path: worktree,
      projectPath: repo,
      threadId: ThreadId.make("thread-1"),
      threadTitle: "Thread",
      bytes: null,
      files: null,
    } satisfies StorageCleanupReportEntry;
    const recordContents = JSON.stringify([{ adminDir, entry }]);
    yield* fs.writeFileString(record, recordContents);
    return { adminDir, record, recordContents };
  });

  it.live("keeps reporting recorded Git metadata after the checkout is gone", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { fs, service, worktree, removalArgs } = fixture;
        const { adminDir, record, recordContents } = yield* recordLegacyWorktreeLeftover(fixture);
        const residue = `${adminDir}/scratch/payload`;
        yield* fs.makeDirectory(`${adminDir}/scratch`, { recursive: true });
        yield* fs.writeFileString(residue, "leftover\n");

        const report = yield* service.runNow;
        expect(report.entries).toMatchObject([
          { path: worktree, outcome: "kept", reason: legacyLeftoverReason },
        ]);
        expect((yield* service.runNow).entries).toEqual(report.entries);
        expect(yield* fs.exists(worktree)).toBe(false);
        expect(yield* fs.readFileString(record)).toBe(recordContents);
        expect(yield* fs.readFileString(residue)).toBe("leftover\n");
        expect(removalArgs()).toEqual([]);

        // A malformed record can still name leftovers and must be available for repair.
        yield* fs.writeFileString(record, "{");
        expect((yield* service.runNow).entries).toEqual([
          expect.objectContaining({ path: record, outcome: "failed" }),
        ]);
        expect(yield* fs.readFileString(record)).toBe("{");
        expect(yield* fs.readFileString(residue)).toBe("leftover\n");
      }),
    ),
  );
  it.live("keeps a recreated dirty worktree using the recorded Git metadata path", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { command, fs, repo, service, worktree, removalArgs } = fixture;
        const { adminDir, record, recordContents } = yield* recordLegacyWorktreeLeftover(fixture);
        yield* command(repo, ["worktree", "add", worktree, "feature"]);
        expect((yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim()).toBe(
          adminDir,
        );
        const backlink = yield* fs.readFileString(`${adminDir}/gitdir`);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "new local work\n");

        expect((yield* service.runNow).entries).toMatchObject([
          { path: worktree, outcome: "kept", reason: legacyLeftoverReason },
          { path: worktree, outcome: "kept", reason: "Has uncommitted changes (1 file)" },
        ]);
        expect(removalArgs()).toEqual([]);
        expect(yield* fs.readFileString(record)).toBe(recordContents);
        expect(yield* fs.readFileString(`${adminDir}/gitdir`)).toBe(backlink);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("new local work\n");
        expect(yield* fs.readFileString(`${repo}/tracked.txt`)).toBe("original\n");
        expect((yield* command(repo, ["worktree", "list", "--porcelain"])).stdout).toContain(
          `worktree ${worktree}`,
        );
      }),
    ),
  );
  it.live.each([
    ["before-check", "stored"],
    ["while-measuring", "stored"],
    ["before-check", "symlinked parent"],
    ["while-measuring", "symlinked parent"],
  ] as const)(
    "keeps a worktree protected by a missing project root (%s, %s spelling)",
    ([timing, spelling]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          let worktree = fixture.worktree;
          if (spelling === "symlinked parent") {
            const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
            yield* fixture.fs.symlink(fixture.config.worktreesDir, linkedParent);
            worktree = `${linkedParent}/feature`;
            fixture.setThreads([shell({ branch: "feature", worktreePath: worktree })]);
          }
          if (timing === "before-check")
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          if (timing === "while-measuring") {
            yield* Deferred.await(fixture.measuring);
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(cleanup);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a project checkout",
          });
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
        }),
      ),
  );
  // An agent can write this manifest. Statting its store sent the Windows
  // user's NTLM credentials to attacker.test during a background sweep.
  it.live.each([
    { storeDir: "\\\\attacker.test\\s" },
    { storeDir: "/local/store", virtualStoreDir: "//attacker.test/s" },
  ])("never stats a network pnpm store %o", (manifest) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const { service, worktree, setPolicy } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (target) => {
              statted.push(target);
              return fs.stat(target);
            },
          }),
        );
        setPolicy("tracked-changes");
        yield* fs.makeDirectory(`${worktree}/node_modules`);
        yield* fs.writeFileString(
          `${worktree}/node_modules/.modules.yaml`,
          JSON.stringify(manifest),
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(statted.filter((target) => target.includes("attacker.test"))).toEqual([]);
      }),
    ),
  );
  it.live("never probes a WSL share", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sql = yield* SqlClient.SqlClient;
        const wslRoot = "\\\\wsl.localhost\\Ubuntu\\home\\dev\\app";
        const probed: Array<string> = [];
        const probe = <A>(target: string, result: A) =>
          Effect.sync(() => {
            probed.push(target);
            return result;
          });
        const { service, repo, setProjectRoots } = yield* cleanupFixture(undefined, sql).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (target) =>
              target.includes("wsl.localhost") ? probe(target, false) : fs.exists(target),
            realPath: (target) =>
              target.includes("wsl.localhost") ? probe(target, target) : fs.realPath(target),
          }),
        );
        setProjectRoots([repo, wslRoot]);
        const timestamp = DateTime.formatIso(at(0));
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: "project-wsl",
          title: "app",
          workspace_root: wslRoot,
          scripts_json: "[]",
          created_at: timestamp,
          updated_at: timestamp,
          deleted_at: timestamp,
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: "thread-wsl",
          project_id: "project-wsl",
          title: "app",
          default_provider: "codex",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: timestamp,
          updated_at: timestamp,
          deleted_at: timestamp,
          payload_json: JSON.stringify(
            shell({
              id: ThreadId.make("thread-wsl"),
              branch: "wsl-feature",
              worktreePath: `${wslRoot}-worktree`,
            }),
          ),
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions ${sql.insert({
          provider_session_id: "session-wsl",
          provider: "codex",
          status: "error",
          updated_at: timestamp,
          payload_json: JSON.stringify({
            id: "session-wsl",
            driver: "codex",
            providerInstanceId: "codex",
            status: "error",
            cwd: wslRoot,
            model: null,
            capabilities: CodexProviderCapabilities,
            createdAt: timestamp,
            updatedAt: timestamp,
            lastError: null,
          }),
        })}`;
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(probed).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
  it.effect.each([
    { days: 8, reason: "Inactive for 1 of 8 days" },
    { days: 1, reason: "Inactive for 1 of 1 day" },
    { days: null, reason: "No rules apply" },
  ])("keeps an ineligible age/delete-only worktree without Git ($days)", ({ days, reason }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: days,
          worktreeOnDelete: true,
        });
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            latestUserMessageAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "local edit\n");
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason,
          bytes: null,
        });
        expect(fixture.gitInspections()).toBe(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("lets a turn acquire the checkout during accounting and protects its new activity", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        yield* withTurnStartLease(
          fixture.worktree,
          Effect.sync(() => {
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                status: "running",
              }),
            ]);
          }),
        );
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("preserves an annexed worktree when native retirement refuses its Git link", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { service, worktree, fs } = fixture;
        yield* annexWorktree(fixture, worktree);
        const gitLink = yield* fs.readLink(`${worktree}/.git`);
        const entry = (yield* service.runNow).entries[0];
        expect(entry, entry?.reason).toMatchObject({
          outcome: "failed",
          retirement: { reasonCodes: expect.arrayContaining(["git_removal_refused"]) },
        });
        expect(yield* fs.readLink(`${worktree}/.git`)).toBe(gitLink);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("original\n");
      }),
    ),
  );
  it.live("keeps a worktree when the inspection cannot read its directories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) => fs.readDirectory(`${directory}/missing-directory`),
          }),
        );
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Worktree could not be fully inspected",
          bytes: null,
          files: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.effect("removes an eligible worktree whose ignored files take over 30 seconds to walk", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const walking = yield* Deferred.make<void>();
        let slowPath: string | undefined;
        // Stands in for a flat Bun or npm node_modules with hundreds of thousands of files.
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            lstat: (target) =>
              Effect.gen(function* () {
                if (target === slowPath) {
                  yield* Deferred.succeed(walking, undefined);
                  yield* Effect.sleep("31 seconds");
                }
                return yield* fs.lstat(target);
              }),
          }),
        );
        yield* fs.makeDirectory(`${fixture.worktree}/node_modules/pkg`, { recursive: true });
        yield* fs.writeFileString(`${fixture.worktree}/node_modules/pkg/index.js`, "export {};\n");
        slowPath = `${yield* fs.realPath(fixture.worktree)}/node_modules`;
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(walking);
        yield* TestClock.adjust("31 seconds");
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );

  it.effect("refuses to retire a worktree registered to another repository", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const { fs, command, config } = fixture;
        const oldRepo = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-old-repo-" }),
        );
        yield* command(oldRepo, ["init", "-b", "main"]);
        yield* command(oldRepo, ["config", "user.email", "cleanup@example.test"]);
        yield* command(oldRepo, ["config", "user.name", "Cleanup test"]);
        yield* fs.writeFileString(`${oldRepo}/tracked.txt`, "original\n");
        yield* command(oldRepo, ["add", "."]);
        yield* command(oldRepo, ["commit", "-m", "initial"]);
        yield* fs.makeDirectory(`${config.worktreesDir}/old-repo`, { recursive: true });
        const oldWorktree = `${config.worktreesDir}/old-repo/feature`;
        yield* command(oldRepo, ["worktree", "add", "-b", "feature", oldWorktree]);
        fixture.setThreads([shell({ branch: "feature", worktreePath: oldWorktree })]);
        const report = yield* fixture.service.runNow;
        const entry = report.entries.find((entry) => entry.path === oldWorktree);
        expect(entry, entry?.reason).toMatchObject({
          outcome: "failed",
          reason: expect.stringContaining("repository_identity_changed"),
        });
        expect(yield* fs.readFileString(`${oldWorktree}/tracked.txt`)).toBe("original\n");
        expect((yield* command(oldRepo, ["worktree", "list", "--porcelain"])).stdout).toContain(
          oldWorktree,
        );
      }),
    ),
  );
  it.effect.each([
    [
      "another thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
      ],
    ],
  ] as const)("keeps a worktree when %s during size measurement", ([, threadsWhileMeasuring]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const { fs, worktree } = fixture;
        fixture.setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads(threadsWhileMeasuring(worktree));
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
      }),
    ),
  );
  it.live("follows a branch switched while nothing watched the worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, threadBranches } = yield* cleanupFixture();
        yield* command(worktree, ["switch", "-c", "renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Repository or branch changed",
        });
        expect(threadBranches()).toEqual(["renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live("leaves a stopped-removal marker and aside folder untouched during storage cleanup", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        const adminDir = (yield* command(worktree, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        const aside = `${worktree}.removing-abc123`;
        yield* fs.makeDirectory(aside);
        yield* fs.rename(`${worktree}/tracked.txt`, `${aside}/tracked.txt`);
        yield* fs.writeFileString(`${adminDir}/t3-removing`, aside);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(`${adminDir}/t3-removing`)).toBe(true);
        expect(yield* fs.exists(`${aside}/tracked.txt`)).toBe(true);
        expect(yield* fs.exists(`${worktree}/tracked.txt`)).toBe(false);
      }),
    ),
  );
  it.live("does not measure a worktree kept for an open provider session", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const walked: Array<string> = [];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) => {
              walked.push(directory);
              return fs.readDirectory(directory, options);
            },
          }),
        );
        const root = yield* fs.realPath(fixture.worktree);
        fixture.setOpenSessionCwd(fixture.worktree);
        const kept = yield* fixture.service.runNow;
        expect(kept.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
          bytes: null,
        });
        expect(walked.filter((directory) => directory.startsWith(root))).toEqual([]);
        fixture.setSessionLive(false);
        const removed = yield* fixture.service.runNow;
        expect(removed.entries[0]).toMatchObject({ outcome: "removed" });
        expect(removed.entries[0]?.bytes).toBeGreaterThan(0);
        expect(walked).toContain(root);
      }),
    ),
  );
  it.live("compares the checked-out branch without a full status", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, fullStatusCalls, threadBranches } =
          yield* cleanupFixture();
        const changed = { outcome: "kept", reason: "Repository or branch changed" };
        yield* command(worktree, ["switch", "--orphan", "other"]);
        // Upstream reads an unborn HEAD as a missing branch ref; the worktree is still kept.
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Branch ref is missing",
        });
        yield* command(worktree, ["tag", "feature", "feature"]);
        // Newer Git refuses to create a tag named HEAD, but still reads one.
        yield* command(worktree, ["update-ref", "refs/tags/HEAD", "refs/heads/feature"]);
        // An unborn HEAD is not followed, so move to a born branch the thread then records.
        yield* command(worktree, ["switch", "-c", "elsewhere", "refs/heads/feature"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        expect(threadBranches()).toEqual(["elsewhere"]);
        yield* command(worktree, ["switch", "feature"]);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        expect(threadBranches()).toEqual(["feature"]);
        const index = (yield* command(worktree, ["rev-parse", "--git-path", "index"])).stdout;
        yield* fs.writeFileString(`${index.trim()}.lock`, "");
        const locked = (yield* service.runNow).entries[0];
        expect(locked).toMatchObject({
          outcome: "failed",
          projectPath: repo,
          path: worktree,
          threadId: "thread-1",
          threadTitle: "Thread",
        });
        expect(locked?.reason).toContain("Git index is locked");
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("original\n");
        yield* fs.remove(`${index.trim()}.lock`);
        const gitFile = yield* fs.readFileString(`${worktree}/.git`);
        // Point to the real main checkout; malformed gitfiles vary across Git versions.
        yield* fs.writeFileString(`${worktree}/.git`, `gitdir: ${repo}/.git\n`);
        expect((yield* service.runNow).entries[0]).toMatchObject(changed);
        expect(threadBranches()).toEqual(["feature"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("original\n");
        yield* fs.writeFileString(`${worktree}/.git`, gitFile);
        const entry = (yield* service.runNow).entries[0];
        expect(entry, entry?.reason).toMatchObject({ outcome: "removed" });
        expect(fullStatusCalls()).toBe(0);
      }),
    ),
  );
  it.live("keeps a branch's merge autostash when git status is clean", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        yield* command(repo, ["commit", "--allow-empty", "-m", "topic"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "local edit\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "main"]);
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("local edit\n");
      }),
    ),
  );
  it.live("removes a clean detached worktree only when every commit is on a branch", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["checkout", "--detach"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "unpushed\n");
        yield* command(worktree, ["commit", "-am", "unpushed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* command(worktree, ["-c", "sequence.editor=echo break >>", "rebase", "-i", "--root"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["rebase", "--abort"]);
        yield* command(worktree, ["checkout", "-b", "topic", "main"]);
        yield* command(worktree, ["commit", "--allow-empty", "-m", "topic"]);
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "autostashed\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "topic"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("autostashed\n");
        yield* command(worktree, ["checkout", "--", "tracked.txt"]);
        yield* command(worktree, ["bisect", "start"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["bisect", "reset"]);
        // Picking a commit the branch already has stops with nothing to commit.
        yield* Effect.flip(command(worktree, ["cherry-pick", "main"]));
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["cherry-pick", "--abort"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        // Kept for a resume, which knows only the thread's branch.
        expect(
          (yield* command(repo, ["for-each-ref", "refs/t3/removed-worktrees/"])).stdout,
        ).toMatch(/\/detached\n$/);
      }),
    ),
  );
  it.live.each([
    ["broken", "missing"],
    ["repaired", "missing"],
    ["repaired", "file"],
    ["broken", "file ancestor"],
  ] as const)(
    "keeps a worktree with a %s Git link when its project folder was moved (%s)",
    ([link, replacement]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setProjectRoots } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeOnMerge: true,
            worktreeAfterDays: null,
          });
          const moved = `${yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-moved-" })}/repo`;
          yield* fs.rename(repo, moved);
          if (link === "repaired") yield* command(moved, ["worktree", "repair", worktree]);
          if (replacement !== "missing") yield* fs.writeFileString(repo, "regular file");
          if (replacement === "file ancestor") setProjectRoots([`${repo}/project`]);
          expect((yield* service.runNow).entries[0]).toMatchObject({
            kind: "worktree",
            outcome: "kept",
            reason: "Project folder is missing",
          });
          expect(yield* fs.exists(worktree)).toBe(true);
        }),
      ),
  );
  it.live("keeps a worktree whose branch ref was deleted instead of failing", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, command } = yield* cleanupFixture();
        yield* command(repo, ["update-ref", "-d", "refs/heads/feature"]);
        expect((yield* command(worktree, ["symbolic-ref", "HEAD"])).stdout.trim()).toBe(
          "refs/heads/feature",
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({
          kind: "worktree",
          outcome: "kept",
        });
      }),
    ),
  );
  it.live.each([
    ["any-local-files", ".env", "kept"],
    ["uncommitted-changes", ".env", "kept"],
    ["tracked-changes", ".env", "kept"],
    ["any-local-files", "notes.txt", "kept"],
    ["uncommitted-changes", "notes.txt", "kept"],
    ["tracked-changes", "notes.txt", "removed"],
    ["any-local-files", "tracked.txt", "kept"],
    ["uncommitted-changes", "tracked.txt", "kept"],
    ["tracked-changes", "tracked.txt", "kept"],
  ] as const)("applies %j", ([policy, file, outcome]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, removalArgs } = yield* cleanupFixture();
        setPolicy(policy);
        expect(yield* service.latestReport).toBeNull();
        yield* fs.writeFileString(`${worktree}/${file}`, "local data\n");
        const sizes = yield* Effect.forEach(yield* fs.readDirectory(worktree), (name) =>
          allocatedBytes(fs, `${worktree}/${name}`),
        );
        const bytes = sizes.reduce((sum, size) => sum + size, 0);
        const report = yield* service.runNow;
        yield* service.drain;
        expect(report.trigger).toBe("manual");
        expect(report.entries.filter((entry) => entry.kind === "worktree")).toMatchObject([
          {
            outcome,
            path: worktree,
            threadId: "thread-1",
            threadTitle: "Thread",
            bytes: outcome === "removed" ? bytes : null,
            files: null,
          },
        ]);
        expect(report.bytesFreed).toBe(outcome === "removed" ? bytes : 0);
        if (file === ".env" && policy !== "any-local-files") {
          expect(report.counts.removed).toBe(0);
          expect(report.entries[0]?.retirement?.reasonCodes).toContain("sensitive_ignored");
          expect(removalArgs()).toEqual([]);
          expect(yield* fs.readFileString(`${worktree}/${file}`)).toBe("local data\n");
        }
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        expect(yield* service.latestReport).toEqual(report);
        if (outcome === "kept" && !(file === ".env" && policy !== "any-local-files"))
          expect(report.entries[0]?.reason).toContain(
            file === ".env" ? "ignored files (.env)" : "uncommitted changes (1 file)",
          );
      }),
    ),
  );
  it.effect.each([
    ["unchanged", "removed", "No commits beyond the project branch"],
    ["unmerged", "kept", "Has commits beyond the project branch"],
    ["detached", "kept", "Project branch is unavailable"],
    ["merged-only", "kept", "No remote is configured for merged-worktree cleanup"],
  ] as const)("cleans archived local-only worktrees: %s", ([state, outcome, reason]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { service, fs, repo, worktree, command, setThreads, statusCommands } =
          yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: state !== "merged-only",
            worktreeOnMerge: true,
          });
        yield* command(repo, ["branch", "-m", "main", "trunk"]);
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        if (state === "unmerged") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
        }
        if (state === "detached") yield* command(repo, ["checkout", "--detach"]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome, reason });
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        // A full status walks the whole checkout; only a removable worktree pays for it.
        if (outcome === "kept") expect(statusCommands()).toBe(0);
        expect(
          (yield* command(repo, ["show-ref", "--verify", "refs/heads/feature"])).stdout,
        ).not.toBe("");
      }),
    ),
  );
  it.effect.each(["thread", "subagent"] as const)(
    "removes a settled %s worktree whose commits landed on the default branch by cherry-pick",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeOnMerge: true,
            worktreeUnchanged: true,
            worktreeAfterDays: null,
          });
          const { repo, worktree, command, fs } = fixture;
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "main"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* fs.writeFileString(`${repo}/other.txt`, "someone else's work\n");
          yield* command(repo, ["add", "other.txt"]);
          yield* command(repo, ["commit", "-m", "other work"]);
          yield* command(repo, ["push", "origin", "main"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "landed work\n");
          yield* command(worktree, ["commit", "-am", "landed work"]);
          yield* command(repo, ["cherry-pick", "feature"]);
          yield* command(repo, ["push", "origin", "main"]);
          expect((yield* command(worktree, ["cherry", "origin/main", "HEAD"])).stdout).toMatch(
            /^- /,
          );
          const parent = shell({
            branch: "parent-branch",
            status: "completed",
            settledAt: at(-DAY_MS),
          });
          const thread = shell({
            id: ThreadId.make("landed"),
            branch: "feature",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            ...(kind === "subagent"
              ? {
                  lineage: {
                    parentThreadId: parent.id,
                    rootThreadId: parent.id,
                    relationshipToParent: "subagent" as const,
                  },
                }
              : {}),
          });
          fixture.setThreads(kind === "subagent" ? [thread, parent] : [thread]);

          const report = yield* fixture.service.runNow;
          expect(report.entries.find((entry) => entry.threadId === thread.id)).toMatchObject({
            outcome: "removed",
          });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live("keeps an unsettled new thread's unchanged worktree after its first turn", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 11,
          worktreeOnMerge: true,
          worktreeUnchanged: true,
        });
        const now = yield* DateTime.now;
        const minutesAgo = (minutes: number) => DateTime.subtract(now, { minutes });
        const thread = shell({
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: minutesAgo(40),
          latestUserMessageAt: minutesAgo(40),
          latestRunRequestedAt: minutesAgo(40),
          latestRunStartedAt: minutesAgo(40),
          latestRunCompletedAt: minutesAgo(20),
          updatedAt: minutesAgo(20),
        });
        setThreads([thread]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(worktree)).toBe(true);

        setThreads([{ ...thread, settledAt: minutesAgo(10), updatedAt: minutesAgo(10) }]);
        const settled = yield* service.runNow;
        expect(settled.entries[0]).toMatchObject({
          outcome: "removed",
          reason: "No commits beyond the project branch",
        });
      }),
    ),
  );
  // Upstream reaches Git's removal here, which a late tracked edit refuses. Jones
  // retirement holds a checkout with a sensitive ignored file before any removal starts, so
  // every file stays where it was.
  it.live("keeps all files when a late tracked edit blocks removal", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, editBeforeRemoval, removalArgs } =
          yield* cleanupFixture();
        setPolicy("tracked-changes");
        editBeforeRemoval();
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
        yield* fs.writeFileString(`${worktree}/.env`, "ignored\n");
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "kept", bytes: null, files: null });
        expect(report.entries[0]?.retirement?.reasonCodes).toContain("sensitive_ignored");
        expect(report.bytesFreed).toBe(0);
        expect(removalArgs()).toEqual([]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("original\n");
        expect(yield* fs.readFileString(`${worktree}/notes.txt`)).toBe("untracked\n");
        expect(yield* fs.readFileString(`${worktree}/.env`)).toBe("ignored\n");
      }),
    ),
  );
  // Jones: in tracked-changes mode retirement journals and disposes untracked files before Git's
  // own clean check, so a tracked edit that refuses the removal keeps only that edit.
  it.live("preserves tracked edits written after the final status check", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, editBeforeRemoval } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        editBeforeRemoval();
        yield* fs.writeFileString(`${worktree}/notes.txt`, "untracked\n");
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed", bytes: null, files: null });
        expect(report.entries[0]?.retirement).toMatchObject({
          state: "partial",
          reasonCodes: ["git_removal_refused"],
        });
        expect(report.bytesFreed).toBe(0);
        expect(report.entries[0]?.reason).toContain("contains modified or untracked files");
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("late edit\n");
        expect(yield* fs.exists(`${worktree}/notes.txt`)).toBe(false);
      }),
    ),
  );
  it.live("keeps staged edits in tracked-only mode", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, command } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live.each(["--assume-unchanged", "--skip-worktree"] as const)(
    "keeps tracked edits that git status hides (%s)",
    (flag) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          yield* command(worktree, ["update-index", flag, "tracked.txt"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "hidden edit\n");
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("hidden edit\n");
        }),
      ),
  );
  it.live.each([
    ["missing", "symlink"],
    ["tracked.txt", "symlink"],
    ["missing", "file"],
    ["tracked.txt", "file"],
  ] as const)("compares flagged tracked symlinks by target (%s as a %s)", ([target, kind]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* fs.symlink("tracked.txt", `${worktree}/link`);
        yield* command(worktree, ["add", "link"]);
        yield* command(worktree, ["commit", "-m", "link"]);
        yield* command(worktree, ["update-index", "--assume-unchanged", "link"]);
        yield* fs.remove(`${worktree}/link`);
        // Without core.symlinks, Git checks a link out as a regular file holding its target.
        if (kind === "file") {
          yield* command(worktree, ["config", "core.symlinks", "false"]);
          yield* fs.writeFileString(`${worktree}/link`, target);
        } else yield* fs.symlink(target, `${worktree}/link`);
        const entry = (yield* service.runNow).entries[0];
        expect(entry, entry?.reason).toMatchObject(
          target === "missing"
            ? { outcome: "kept", reason: expect.stringContaining("(link)") }
            : { outcome: "removed" },
        );
      }),
    ),
  );
  it.live("aggregates expired artifacts and rotated logs while retaining current logs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        const screenshot = `${config.browserArtifactsDir}/one.png`;
        const video = `${config.browserArtifactsDir}/two.webm`;
        const currentLog = `${config.logsDir}/server.log`;
        const rotatedLog = `${currentLog}.1`;
        yield* fs.writeFileString(screenshot, "capture");
        yield* fs.writeFileString(video, "start");
        yield* fs.truncate(video, 1024 * 1024);
        yield* fs.writeFileString(currentLog, "current");
        yield* fs.writeFileString(rotatedLog, "log");
        yield* fs.link(currentLog, `${currentLog}.2`);
        for (const file of [screenshot, video, currentLog, rotatedLog]) {
          yield* fs.utimes(file, 1, 1);
        }
        const artifactBytes =
          (yield* allocatedBytes(fs, screenshot)) + (yield* allocatedBytes(fs, video));
        const logBytes = yield* allocatedBytes(fs, rotatedLog);
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind !== "worktree")).toMatchObject([
          {
            kind: "browser-artifacts",
            outcome: "removed",
            reason: "Removed 2 browser artifacts",
            bytes: artifactBytes,
            files: 2,
          },
          {
            kind: "logs",
            outcome: "removed",
            reason: "Removed 2 rotated logs",
            bytes: logBytes,
            files: 2,
          },
        ]);
        expect(report.bytesFreed).toBe(artifactBytes + logBytes);
        expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual([]);
        expect(yield* fs.readFileString(currentLog)).toBe("current");
        expect(yield* fs.exists(rotatedLog)).toBe(false);
        expect(yield* fs.exists(`${currentLog}.2`)).toBe(false);
      }),
    ),
  );
  it.live.each([
    { linked: "home", outcome: "removed", reason: "Removed 1 rotated log" },
    { linked: "logs folder", outcome: "kept", reason: "No expired files" },
  ] as const)(
    "rotated logs behind a symlinked $linked are $outcome",
    ({ linked, outcome, reason }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const disk = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          yield* fs.makeDirectory(`${disk}/real/logs`, { recursive: true });
          if (linked === "home") {
            yield* fs.symlink(`${disk}/real`, `${disk}/home`);
          } else {
            yield* fs.makeDirectory(`${disk}/home`);
            yield* fs.symlink(`${disk}/real/logs`, `${disk}/home/logs`);
          }
          yield* fs.writeFileString(`${disk}/real/logs/server.log.1`, "log");
          yield* fs.utimes(`${disk}/real/logs/server.log.1`, 1, 1);
          const { service, enableFiles, disable } = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              logsDir: `${disk}/home/logs`,
            }),
          );
          disable();
          enableFiles();
          const report = yield* service.runNow;
          expect(report.entries.filter((entry) => entry.kind === "logs")).toMatchObject([
            { outcome, reason },
          ]);
          expect(yield* fs.exists(`${disk}/real/logs/server.log.1`)).toBe(outcome === "kept");
        }),
      ),
  );
  it.live("reports git failures without aborting the remaining categories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, lockAtRemoval, enableFiles } = yield* cleanupFixture();
        enableFiles();
        // Lock only at the actual native removal seam: initial C1 qualification
        // remains eligible, and the native failure/report continuation is exercised.
        lockAtRemoval();
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed" });
        expect(report.entries[0]?.reason).toContain("Git worktree remove: fatal:");
        expect(report.entries.map((entry) => entry.kind)).toEqual([
          "worktree",
          "browser-artifacts",
          "logs",
        ]);
      }),
    ),
  );
  it.live(
    "removes a tracked-changes worktree even when listing untracked paths would exceed 1 MB",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setPolicy } = yield* cleanupFixture();
          const platform = yield* HostProcess.Platform;
          setPolicy("tracked-changes");
          // A tracked sibling makes normal status list each untracked path individually.
          // Linux allows 4096-byte paths, so deeper segments push untracked status output
          // over 1 MiB with far fewer files; keep shorter paths on macOS/Windows PATH_MAX.
          const realWorktree = yield* fs.realPath(worktree);
          const linuxSegmentLength = 240;
          const linuxFilePadding = "u".repeat(226);
          const linuxFileNameLength = `untracked-${linuxFilePadding}-0000.tmp`.length;
          const linuxSegmentCount = Math.min(
            15,
            Math.floor(
              (3_920 - Buffer.byteLength(realWorktree, "utf8") - 6 - 1 - linuxFileNameLength) /
                (linuxSegmentLength + 1),
            ),
          );
          const useLongLinuxPaths = platform === "linux" && linuxSegmentCount >= 4;
          const deepDir = useLongLinuxPaths
            ? [
                "deep",
                ...Array.from({ length: linuxSegmentCount }, (_, index) =>
                  String.fromCharCode(97 + index).repeat(linuxSegmentLength),
                ),
              ].join("/")
            : ["deep", "a".repeat(180), "b".repeat(180), "c".repeat(180), "d".repeat(180)].join(
                "/",
              );
          const fileNameFor = (index: number) =>
            useLongLinuxPaths
              ? `untracked-${linuxFilePadding}-${String(index).padStart(4, "0")}.tmp`
              : `untracked-${String(index).padStart(4, "0")}.tmp`;
          // Each `git status --porcelain=v1 -z` entry is `?? <deepDir>/<fileName>\0`.
          const entryBytes =
            3 +
            Buffer.byteLength(deepDir, "utf8") +
            1 +
            Buffer.byteLength(fileNameFor(0), "utf8") +
            1;
          const fileCount = useLongLinuxPaths ? Math.ceil(1_060_000 / entryBytes) : 1_450;
          expect(fileCount * entryBytes).toBeGreaterThan(1024 * 1024);
          yield* fs.makeDirectory(`${worktree}/${deepDir}`, { recursive: true });
          yield* fs.writeFileString(`${worktree}/${deepDir}/keep.txt`, "tracked\n");
          yield* command(worktree, ["add", `${deepDir}/keep.txt`]);
          yield* command(worktree, ["commit", "-m", "add deep tracked dir"]);
          yield* Effect.forEach(
            Array.from({ length: fileCount }, (_, index) => index),
            (index) => fs.writeFileString(`${worktree}/${deepDir}/${fileNameFor(index)}`, ""),
            { concurrency: 32 },
          );
          const report = yield* service.runNow;
          expect(report.entries[0]).toMatchObject({ outcome: "removed" });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "streams past 64 KB of ignored node_modules entries including quoted paths and still detects other ignored files",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command, setPolicy } = yield* cleanupFixture();
          const platform = yield* HostProcess.Platform;
          setPolicy("any-local-files");
          const base = ["pkgs", "a".repeat(180), "b".repeat(180), "c".repeat(180)].join("/");
          const packageNames = [
            ...Array.from({ length: 130 }, (_, index) => `pkg-${String(index).padStart(3, "0")}`),
            ...(platform === "win32" ? [] : ['pkg-z"quoted"']),
          ];
          yield* Effect.forEach(
            packageNames,
            (name) =>
              Effect.gen(function* () {
                const pkgDir = `${worktree}/${base}/${name}`;
                yield* fs.makeDirectory(`${pkgDir}/node_modules`, { recursive: true });
                yield* fs.writeFileString(`${pkgDir}/keep.txt`, "tracked\n");
                yield* fs.writeFileString(`${pkgDir}/node_modules/index.js`, "export {};\n");
              }),
            { concurrency: 16 },
          );
          yield* command(worktree, ["add", "pkgs"]);
          yield* command(worktree, ["commit", "-m", "add workspace packages"]);

          const ignoredRelPath =
            platform === "win32" ? `${base}/pkg-129/.env` : `${base}/pkg-z"quoted"/.env`;
          yield* fs.writeFileString(`${worktree}/${ignoredRelPath}`, "SECRET=1\n");
          const kept = yield* service.runNow;
          expect(kept.entries[0]).toMatchObject({
            outcome: "kept",
            reason: `Has ignored files (${ignoredRelPath})`,
          });

          // Upstream then removes the checkout. Under "any-local-files" Jones retirement holds
          // every ignored root, the dependency installs included.
          yield* fs.remove(`${worktree}/${ignoredRelPath}`);
          const held = yield* service.runNow;
          expect(held.entries[0]).toMatchObject({ outcome: "kept" });
          expect(held.entries[0]?.retirement?.reasonCodes).toEqual(["ignored"]);
          expect(held.entries[0]?.retirement?.paths).toContain(
            yield* fs.realPath(`${worktree}/${base}/pkg-000/node_modules`),
          );
          expect(yield* fs.exists(worktree)).toBe(true);
        }),
      ),
  );
  it.live(
    "removes a clean worktree past the byte-count entry limit while still catching nested repositories",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let hugeCacheDir: string | undefined;
          const { service, worktree, command, setPolicy } = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                directory === hugeCacheDir
                  ? Effect.succeed(Array.from({ length: 2_000_001 }, () => "entry"))
                  : fs.readDirectory(directory, options),
            }),
          );
          setPolicy("tracked-changes");
          const realWorktree = yield* fs.realPath(worktree);
          hugeCacheDir = `${realWorktree}/dist/cache`;
          yield* fs.makeDirectory(`${hugeCacheDir}/nested`, { recursive: true });
          yield* command(`${hugeCacheDir}/nested`, ["init", "-b", "main"]);

          const kept = yield* service.runNow;
          expect(kept.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a nested Git repository",
          });
          expect(yield* fs.exists(worktree)).toBe(true);

          yield* fs.remove(`${hugeCacheDir}/nested/.git`, { recursive: true });
          const removed = yield* service.runNow;
          expect(removed.entries[0]).toMatchObject({ outcome: "removed", bytes: null });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "reports submodule inspection truncation cleanly instead of throwing on output overflow",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const { service, worktree, fs } = yield* submoduleCleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                input.operation === "StorageCleanup.submodules" && input.args[0] === "submodule"
                  ? git.execute({
                      ...input,
                      args: [
                        "submodule",
                        "foreach",
                        "--recursive",
                        "--quiet",
                        `printf "%s%070000d\\0" "$toplevel/$sm_path" 0`,
                      ],
                    })
                  : git.execute(input),
            }),
          );
          const report = yield* service.runNow;
          // Upstream lists submodules here and reports the overflowing listing. Jones retirement
          // holds a checkout with populated submodules before any such listing.
          expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
            outcome: "kept",
            retirement: {
              state: "not_retired",
              reasonCodes: expect.arrayContaining(["populated_submodules", "submodule_gitdirs"]),
            },
          });
          expect(yield* fs.exists(worktree)).toBe(true);
        }),
      ),
  );
});

// Upstream frees ignored installs and tagged caches inside kept worktrees here.
// Jones keeps a kept worktree and its installed contents intact until package reclamation
// is qualified behind Jones admission and custody.
describe.concurrent("worktrees kept for local changes", () => {
  const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55\n";
  /** A due worktree with local edits, an install in two folders and a tagged build folder. */
  const installedFixture = Effect.fnUntraced(function* (onWalk?: () => Effect.Effect<unknown>) {
    const fixture = yield* cleanupFixture().pipe(withBigFiles(onWalk));
    const { fs, worktree } = fixture;
    fixture.setThreads([
      shell({
        branch: "feature",
        worktreePath: worktree,
        latestRunId: RunId.make("run-1"),
      }),
    ]);
    yield* fs.writeFileString(
      `${worktree}/.gitignore`,
      "dist/\nnode_modules/\nfixtures/**/\n!fixtures/node_modules/\n.env\ntarget/\ncache/\nlinked\n",
    );
    for (const folder of ["node_modules", "packages/a/node_modules", "target"])
      yield* fs.makeDirectory(`${worktree}/${folder}`, { recursive: true });
    yield* fs.writeFileString(`${worktree}/node_modules/big.bin`, "package\n");
    yield* fs.writeFileString(`${worktree}/packages/a/node_modules/tool.js`, "tool\n");
    yield* fs.writeFileString(`${worktree}/target/CACHEDIR.TAG`, CACHE_TAG);
    yield* fs.writeFileString(`${worktree}/target/big.bin`, "build\n");
    return fixture;
  });
  const present = (fs: FileSystem.FileSystem, root: string, files: ReadonlyArray<string>) =>
    Effect.filter(files, (file) => fs.exists(`${root}/${file}`));

  it.live("keeps ignored installs and tagged caches intact inside kept worktrees", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, notices } = yield* installedFixture();
        yield* fs.writeFileString(`${worktree}/notes.txt`, "mine\n");
        const preserved = [
          "tracked.txt",
          "notes.txt",
          "node_modules/big.bin",
          "packages/a/node_modules/tool.js",
          "target/CACHEDIR.TAG",
          "target/big.bin",
        ];

        const report = yield* service.runNow;

        expect(yield* present(fs, worktree, preserved)).toEqual(preserved);
        const entry = report.entries.find(({ path }) => path === worktree);
        expect(entry).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (2 files)",
          bytes: null,
        });
        expect(entry?.bytesFreed).toBeUndefined();
        expect(report.bytesFreed).toBe(0);
        expect(notices()).toEqual([]);
      }),
    ),
  );

  it.live("preserves ignored installs and tagged caches across manual and automatic sweeps", () =>
    runCleanupTest(
      Effect.gen(function* () {
        let walks = 0;
        const { service, fs, repo, worktree, command, notices, activate } = yield* installedFixture(
          () => Effect.sync(() => walks++),
        );
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-outside-" });
        yield* fs.writeFileString(`${outside}/mine.txt`, "mine\n");
        yield* fs.symlink(outside, `${worktree}/node_modules/linked-package`);
        yield* fs.symlink(outside, `${worktree}/linked`);
        yield* fs.makeDirectory(`${worktree}/dist`);
        yield* fs.makeDirectory(`${worktree}/fixtures/node_modules`, { recursive: true });
        yield* fs.makeDirectory(`${worktree}/cache`);
        yield* command(repo, ["clone", "--no-hardlinks", repo, `${worktree}/cache/clone`]);
        const kept = [
          "tracked.txt",
          "notes.txt",
          ".env",
          "dist/big.bin",
          "fixtures/node_modules/.env",
          "vendor/node_modules/patched.js",
          "cache/CACHEDIR.TAG",
          "cache/big.bin",
          "cache/clone/.git/HEAD",
          "linked/mine.txt",
        ];
        yield* fs.makeDirectory(`${worktree}/vendor/node_modules`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/vendor/node_modules/patched.js`, "theirs\n");
        yield* command(worktree, ["add", "-f", "vendor"]);
        yield* command(worktree, ["commit", "-m", "vendor"]);
        yield* command(worktree, ["rm", "-r", "--cached", "vendor"]);
        for (const file of [...kept.slice(1, 6), "cache/big.bin"])
          yield* fs.writeFileString(`${worktree}/${file}`, "mine\n");
        yield* fs.writeFileString(`${worktree}/cache/CACHEDIR.TAG`, CACHE_TAG);

        // Jones keeps the latest manual report visible, so observe the automatic sweep first.
        yield* activate(Stream.empty);
        const [report] = yield* service.reports.pipe(
          Stream.filter((next) => next !== null && next.trigger === "automatic"),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* service.drain;
        expect(report?.trigger).toBe("automatic");

        // Jones never reclaims packages or tagged caches inside a retained checkout.
        const installed = [
          "node_modules/big.bin",
          "node_modules/linked-package/mine.txt",
          "packages/a/node_modules/tool.js",
          "target/CACHEDIR.TAG",
          "target/big.bin",
        ];
        expect(yield* present(fs, worktree, installed)).toEqual(installed);
        expect(yield* present(fs, worktree, kept)).toEqual(kept);
        const entry = report?.entries.find(({ path }) => path === worktree);
        expect(entry).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (3 files)",
          bytes: null,
        });
        expect(entry?.bytesFreed).toBeUndefined();
        expect(report?.bytesFreed).toBe(0);
        expect(notices()).toEqual([]);
        expect(walks).toBe(0);

        const repeat = yield* service.runNow;
        expect(repeat.trigger).toBe("manual");
        expect(repeat.entries.find(({ path }) => path === worktree)).toEqual(entry);
        expect(repeat.bytesFreed).toBe(0);
        expect(walks).toBe(0);
        expect(notices()).toEqual([]);

        // An interrupted package deletion is not permission to finish it.
        yield* fs.makeDirectory(`${worktree}/node_modules/.removing-abc123`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/node_modules/.removing-abc123/tool.js`, "tool\n");
        expect((yield* service.runNow).bytesFreed).toBe(0);
        const all = [...installed, ...kept, "node_modules/.removing-abc123/tool.js"];
        expect(yield* present(fs, worktree, all)).toEqual(all);
        expect(notices()).toEqual([]);
      }),
    ),
  );

  it.live.each([
    "a terminal opens during the walk",
    "every ignored file counts as local",
    "the user locks it during the walk",
    "a merge starts during the walk",
    "another branch is checked out during the walk",
    "a repository appears in it during the walk",
    "one install folder cannot be emptied",
  ] as const)("when %s, keeps what that protects", (protection) =>
    runCleanupTest(
      Effect.gen(function* () {
        let onWalk: Effect.Effect<unknown> = Effect.void;
        let walks = 0;
        const fixture = yield* installedFixture(() =>
          Effect.sync(() => walks++).pipe(Effect.andThen(onWalk)),
        );
        const { service, fs, repo, worktree, command } = fixture;
        const readOnly = `${worktree}/packages/a/node_modules`;
        if (protection === "a terminal opens during the walk")
          onWalk = fixture.openTerminal({ cwd: worktree, worktreePath: null });
        else if (protection === "every ignored file counts as local")
          fixture.setPolicy("any-local-files");
        else if (protection === "the user locks it during the walk")
          onWalk = command(repo, ["worktree", "lock", worktree]).pipe(Effect.ignore);
        else if (protection === "a merge starts during the walk") {
          yield* command(repo, ["commit", "--allow-empty", "-m", "main moved"]);
          onWalk = command(worktree, ["merge", "--no-ff", "--no-commit", "main"]).pipe(
            Effect.ignore,
          );
        } else if (protection === "another branch is checked out during the walk")
          onWalk = command(worktree, ["switch", "-c", "other"]).pipe(Effect.ignore);
        else if (protection === "a repository appears in it during the walk")
          onWalk = fs
            .writeFileString(`${worktree}/node_modules/.git`, "gitdir: elsewhere\n")
            .pipe(Effect.ignore);
        else yield* fs.chmod(readOnly, 0o555);

        // Jones stops before the package walk. Also exercise the change before a second sweep.
        const report = yield* service.runNow;
        expect(walks).toBe(0);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(report.bytesFreed).toBe(0);
        yield* onWalk;
        const repeat = yield* service.runNow.pipe(
          Effect.ensuring(fs.chmod(readOnly, 0o755).pipe(Effect.ignore)),
        );
        expect(repeat.entries[0]?.outcome).toBe("kept");
        expect(repeat.bytesFreed).toBe(0);
        const files = [
          "node_modules/big.bin",
          "packages/a/node_modules/tool.js",
          "target/big.bin",
          "target/CACHEDIR.TAG",
        ];
        expect(yield* present(fs, worktree, files)).toEqual(files);
        expect(fixture.notices()).toEqual([]);
      }),
    ),
  );
});

describe.concurrent("settled worktree rechecks", () => {
  it.effect.each(["autoResumeLimitedThreads"] as const)(
    "keeps a usage-limited checkout when %s is enabled during measurement",
    (preference) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          fixture.setSettings({ autoResumeLimitedThreads: false, snoozeLimitedThreads: false });
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              status: "failed",
              latestRunId: RunId.make("limited-run"),
              lastErrorClass: "usage_limit",
              usageLimitResetAt: DateTime.formatIso(at(DAY_MS)),
            }),
          ]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setSettings({ [preference]: true });
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Settings changed since check",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  const recordedTaskFolder = (fixture: { worktree: string; repo: string }) => ({
    root: fixture.worktree,
    projectId: ProjectId.make("project-1"),
    projectRoot: fixture.repo,
    anchor: fixture.repo,
    projectPath: fixture.worktree,
    projectIsWorktree: true,
    repositories: [],
  });

  it.effect("keeps a task folder until every checkout has retirement proof", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setSettings({
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        fixture.setTaskFolderLookup(() => Effect.succeed(recordedTaskFolder(fixture)));
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason:
            "Task folder retirement requires preservation and removal proof for every checkout",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.effect("keeps a checkout registered into a task folder while it is measured", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        fixture.setSettings({
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: 0,
          },
        });
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, settledAt: at(0) }),
        ]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setTaskFolderLookup(() => Effect.succeed(recordedTaskFolder(fixture)));
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(run);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Checkout became part of a task folder",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.effect.each([{ settledAt: null }])(
    "keeps a checkout changed during measurement (%j)",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const thread = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            settledAt: at(0),
          });
          fixture.setSettings({
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeSettledAfterDays: 0,
            },
          });
          fixture.setThreads([thread]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setThreads([{ ...thread, ...change }]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]?.reason).toBe(
            "Thread activity or shared worktree changed since check",
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
});
