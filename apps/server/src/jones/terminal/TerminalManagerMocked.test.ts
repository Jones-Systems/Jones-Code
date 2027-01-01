/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { deriveProviderInstanceConfigMap } from "../../provider/ProviderInstanceRegistryHydration.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId, CommandId, EventId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_TERMINAL_ID,
  TerminalCwdNotFoundError,
  TerminalAttachStreamEvent,
  type TerminalEvent,
  type TerminalOpenInput,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
  TerminalProviderInstanceNotFoundError,
} from "@t3tools/contracts/terminal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";
import * as ServerConfig from "../../config.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import {
  layerThreadWorktreeRestore,
  makePrepareTerminalLaunch,
  ThreadWorktreeRestore,
} from "../../workspace/restoreMissingWorktree.ts";
import { layerNoTaskFolders } from "../orchestration/ProviderTurnStart.testkit.ts";
import { withWorkspaceLease } from "../../workspace/workspaceLease.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import type { TerminalRestartInput } from "../../terminal/Manager.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import { makeFleetQuietSignals } from "../fleetUpdates/quietSignals.ts";
import { TerminalCwdObservation } from "../workspaceRetirement/TerminalCwdObservation.ts";
import {
  automaticActivationDecision,
  findActivationWithdrawal,
  QUIET_INPUT_IDLE_MS,
} from "../updates/followerPolicy.ts";
import * as UpdateAdmissionFence from "../updates/UpdateAdmissionFence.ts";
import * as WorkspaceDuty from "../workspaceRetirement/Duty.ts";
import {
  observeNativeOwner,
  type NativeDutyOwner,
  type NativeOwnerIO,
  unresolvedOwner,
} from "../workspaceRetirement/NativeDutyOwner.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as NativeSetup from "../../terminal/NativeSetupControl.ts";
import {
  LegacyOwnedTerminalControl,
  LegacyNoTerminalControl,
} from "../../orchestration-v2/RecordedTypes.ts";
import { legacyBootstrapCreateCommandId } from "../../orchestration-v2/LegacyBootstrap.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";

function restartInput(overrides: Partial<TerminalRestartInput> = {}): TerminalRestartInput {
  return {
    threadId: "thread-1",
    terminalId: DEFAULT_TERMINAL_ID,
    cwd: process.cwd(),
    cols: 100,
    rows: 24,
    ...overrides,
  };
}

vi.mock("effect/SynchronizedRef", async (importOriginal) => {
  const original = await importOriginal<typeof SynchronizedRef>();
  return { ...original, make: vi.fn(original.make), modify: vi.fn(original.modify) };
});

// The server omits DOM types, which include TypeScript's WebAssembly declarations.

class FakePtyProcess implements PtyAdapter.PtyProcess {
  readonly writes: Array<string | Buffer> = [];
  readonly resizeCalls: Array<{ cols: number; rows: number }> = [];
  readonly killSignals: Array<string | undefined> = [];
  readonly pid: number;
  writeFailure: unknown | undefined;
  resizeFailure: unknown | undefined;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  killed = false;
  exitOnSubscribe: PtyAdapter.PtyExitEvent | undefined;
  onKill: ((signal?: string) => void) | undefined;

  constructor(pid: number) {
    this.pid = pid;
  }

  write(data: string | Buffer): void {
    if (this.writeFailure !== undefined) {
      throw this.writeFailure;
    }
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
    if (this.resizeFailure !== undefined) {
      throw this.resizeFailure;
    }
    this.resizeCalls.push({ cols, rows });
  }

  kill(signal?: string): void {
    this.killed = true;
    this.killSignals.push(signal);
    this.onKill?.(signal);
  }

  onData(callback: (data: string) => void): () => void {
    this.dataListeners.add(callback);
    return () => {
      this.dataListeners.delete(callback);
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitOnSubscribe) callback(this.exitOnSubscribe);
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) {
      listener(data);
    }
  }

  get exitListenerCount(): number {
    return this.exitListeners.size;
  }

  emitExit(event: PtyAdapter.PtyExitEvent): void {
    for (const listener of this.exitListeners) {
      listener(event);
    }
  }
}

class FakePtyAdapter {
  readonly spawnInputs: PtyAdapter.PtySpawnInput[] = [];
  readonly processes: FakePtyProcess[] = [];
  readonly spawnFailures: Error[] = [];
  private readonly mode: "sync" | "async";
  private nextPid = 9000;
  exitOnSubscribe: PtyAdapter.PtyExitEvent | undefined;

  constructor(mode: "sync" | "async" = "sync") {
    this.mode = mode;
  }

  spawn(
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
    this.spawnInputs.push(input);
    const failure = this.spawnFailures.shift();
    if (failure) {
      return Effect.fail(
        new PtyAdapter.PtySpawnError({
          adapter: "fake",
          shell: input.shell,
          cause: failure,
        }),
      );
    }
    const process = new FakePtyProcess(this.nextPid++);
    process.exitOnSubscribe = this.exitOnSubscribe;
    this.processes.push(process);
    if (this.mode === "async") {
      return Effect.tryPromise({
        try: async () => process,
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({
            adapter: "fake",
            shell: input.shell,
            cause,
          }),
      });
    }
    return Effect.succeed(process);
  }
}

// Publishes 9 MiB of output, past a stream's 8 MiB budget, while nothing pulls.

// Holds the next spawn, and with it the thread lock, until `release` succeeds.

function openInput(overrides: Partial<TerminalOpenInput> = {}): TerminalOpenInput {
  return {
    threadId: "thread-1",
    terminalId: DEFAULT_TERMINAL_ID,
    cwd: process.cwd(),
    cols: 100,
    rows: 24,
    ...overrides,
  };
}

const historyLogPath = (logsDir: string, threadId = "thread-1") =>
  Effect.service(Path.Path).pipe(
    Effect.map(({ join }) => join(logsDir, `terminal_${Base64Url.encode(threadId)}.log`)),
  );

interface CreateManagerOptions {
  shellResolver?: () => string;
  env?: NodeJS.ProcessEnv;
  subprocessInspector?: (terminalPid: number) => Effect.Effect<{
    readonly hasRunningSubprocess: boolean;
    readonly childCommand: string | null;
    readonly processIds: ReadonlyArray<number>;
  }>;
  // `null` reads ps or WMI through the provided ProcessRunner.
  processTable?: Effect.Effect<
    ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly name: string }>,
    never
  > | null;
  foregroundProcessGroup?: (terminalPid: number) => Effect.Effect<number | null>;
  canonicalInput?: (process: PtyAdapter.PtyProcess) => Effect.Effect<boolean | undefined>;
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  registerTerminalProcesses?: Parameters<
    typeof TerminalManager.makeWithOptions
  >[0]["registerTerminalProcesses"];
  maxRetainedInactiveSessions?: number;
  historyByteLimit?: number;
  ptyAdapter?: FakePtyAdapter;
  resolveProviderInstanceEnvironment?: Parameters<
    typeof TerminalManager.makeWithOptions
  >[0]["resolveProviderInstanceEnvironment"];
  managedBinaryCacheDir?: string;
  managedBinaryToolsDir?: string;
}

interface ManagerFixture {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly ptyAdapter: FakePtyAdapter;
  readonly manager: TerminalManager.TerminalManager["Service"];
  readonly getEvents: Effect.Effect<ReadonlyArray<TerminalEvent>>;
}

const createManager = (
  historyLineLimit = 5,
  options: CreateManagerOptions = {},
): Effect.Effect<
  ManagerFixture,
  PlatformError.PlatformError,
  | FileSystem.FileSystem
  | Path.Path
  | Scope.Scope
  | ProcessRunner.ProcessRunner
  | SecureRandom.SecureRandom
> =>
  Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-terminal-" });
      const logsDir = join(baseDir, "userdata", "logs", "terminals");
      const ptyAdapter = options.ptyAdapter ?? new FakePtyAdapter();

      const manager = yield* TerminalManager.makeWithOptions({
        logsDir,
        historyLineLimit,
        ptyAdapter,
        ...(options.historyByteLimit !== undefined
          ? { historyByteLimit: options.historyByteLimit }
          : {}),
        ...(options.shellResolver !== undefined ? { shellResolver: options.shellResolver } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.subprocessInspector !== undefined
          ? { subprocessInspector: options.subprocessInspector }
          : {}),
        // Fixture pids can be real host processes (pid 9000 often is on CI); never read the host table.
        ...(options.processTable === null
          ? {}
          : { processTable: options.processTable ?? Effect.succeed([]) }),
        // Fixture pids are not real processes; default to a shell idle at its prompt.
        foregroundProcessGroup: options.foregroundProcessGroup ?? ((pid) => Effect.succeed(pid)),
        ...(options.canonicalInput !== undefined ? { canonicalInput: options.canonicalInput } : {}),
        ...(options.subprocessPollIntervalMs !== undefined
          ? { subprocessPollIntervalMs: options.subprocessPollIntervalMs }
          : {}),
        processKillGraceMs: options.processKillGraceMs ?? 1,
        ...(options.registerTerminalProcesses !== undefined
          ? { registerTerminalProcesses: options.registerTerminalProcesses }
          : {}),
        ...(options.maxRetainedInactiveSessions !== undefined
          ? { maxRetainedInactiveSessions: options.maxRetainedInactiveSessions }
          : {}),
        ...(options.resolveProviderInstanceEnvironment !== undefined
          ? { resolveProviderInstanceEnvironment: options.resolveProviderInstanceEnvironment }
          : {}),
        ...(options.managedBinaryCacheDir === undefined
          ? {}
          : {
              managedBinaryCacheDir: options.managedBinaryCacheDir,
              managedBinaryToolsDir: options.managedBinaryToolsDir,
            }),
      }).pipe(Effect.provideService(SpawnExecutableResolution, (command) => command));
      const eventsRef = yield* Ref.make<ReadonlyArray<TerminalEvent>>([]);
      const unsubscribe = yield* manager.subscribe((event) =>
        Ref.update(eventsRef, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      return {
        baseDir,
        logsDir,
        join,
        ptyAdapter,
        manager,
        getEvents: Ref.get(eventsRef),
      };
    }),
  );

const layerWithHostPlatform = (platform: NodeJS.Platform) =>
  Layer.succeed(HostProcess.Platform, platform);

function retainedHistory(text: string, maxLines: number, maxBytes = Infinity): string {
  const terminated = text.endsWith("\n");
  const lines = text.split("\n");
  if (terminated) lines.pop();
  const retained = lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
  const capped = terminated ? `${retained}\n` : retained;
  const points = Array.from(capped);
  let start = points.length;
  let bytes = 0;
  while (start > 0) {
    const next = Buffer.byteLength(points[start - 1]!);
    if (bytes + next > maxBytes) break;
    bytes += next;
    start -= 1;
  }
  const kept = points.slice(start).join("");
  if (maxLines <= 0 || maxBytes <= 0) return kept;
  // A cut inside a control sequence drops the rest of that sequence too.
  const state = terminalSequenceStateAfter(0, text, 0, text.length - kept.length);
  return kept.slice(terminalSequenceEnd(state, kept));
}

it("preserves retained lines as older storage is compacted", () => {
  for (const maxLines of [3, 5_000]) {
    let expected = "";
    const history = new TerminalManager.BoundedTerminalHistory(maxLines, expected);
    for (let batch = 0; batch < 40; batch += 1) {
      const chunk = Array.from({ length: 300 }, (_, line) => `${batch}:${line}\n`).join("");
      history.append(chunk);
      expected = retainedHistory(expected + chunk, maxLines);
      expect(history.value()).toBe(expected);
    }
  }
});

it("stops holding a control sequence that outgrows its limit", () => {
  const limit = DEFAULT_MAX_TERMINAL_BUFFER_BYTES;
  // No final byte for a CSI and no terminator for a string.
  const filler = "0123456789 123\r\n".repeat(64);
  const fed = filler.repeat(Math.ceil(limit / filler.length) + 2);
  // The terminal runs the line breaks inside a CSI while it waits for the final byte.
  const lineBreaks = fed.replaceAll(/[^\r\n]/g, "");
  for (const { name: _name, open, end: _end, history: _history } of [
    { name: "OSC, BEL", open: ["\u001b]0;"], end: ["\u0007"], history: "\u001b\\" },
    {
      name: "OSC, split ST",
      open: ["\u001b]0;"],
      end: ["\u001b", "\\\u001b[31m"],
      history: "\u001b\\\u001b[31m",
    },
    // The last UTF-8 byte of U+20805 is 0x85, NEL, which ends the DCS and replays as ESC E.
    {
      name: "DCS, split code point",
      open: ["\u001bPstuck"],
      end: ["\ud842", "\udc05"],
      history: "\u001b\\\u001bE",
    },
    // The dropped CSI's ESC ended the title, so history ends it too. Its final byte would have
    // made it a query that the replay answers.
    {
      name: "CSI after a title its ESC cuts short",
      open: ["\u001b]0;title", "\u001b["],
      end: ["\n6n"],
      history: `\u001b]0;title\u001b\\${lineBreaks}\n`,
    },
    {
      name: "CSI, ESC",
      open: ["\u001b["],
      end: ["\n\u001b[31m"],
      history: `\u001b\\${lineBreaks}\n\u001b[31m`,
    },
  ]) {
    let held: TerminalManager.PendingHistorySequence = "";
    const feed = (data: string) => {
      const sanitized = TerminalManager.sanitizeTerminalHistoryChunk(held, data);
      held = sanitized.pendingControlSequence;
    };

    feed("before\n");
    for (const data of open) feed(data);
    for (let offset = 0; offset < fed.length; offset += filler.length) {
      feed(fed.slice(offset, offset + filler.length));
    }
  }
});

const isTerminalInputValidationError = Schema.is(
  TerminalManager.LegacyTerminalInputValidationError,
);

const decodeSyncLegacyOwnedTerminalControl = Schema.decodeSync(LegacyOwnedTerminalControl);

function ownedControl(generation = "terminal-generation:one") {
  const threadId = ThreadId.make("thread-1");
  const releaseCommandId = CommandId.make("legacy-terminal:C");
  const createCommandId = legacyBootstrapCreateCommandId(threadId, releaseCommandId);
  return decodeSyncLegacyOwnedTerminalControl({
    version: 1,
    threadId,
    runId: "legacy-terminal:run",
    terminalId: "legacy-setup",
    generation,
    preparationGeneration: "legacy-terminal:birth-generation",
    claimEventId: "legacy-terminal:claim",
    claimSequence: 1,
    claimReceiptSequence: 1,
    birthEventId: "legacy-terminal:birth",
    birthSequence: 2,
    birthReceiptSequence: 2,
    policy: {
      version: 1,
      createCommandId,
      birthCommandId: `${createCommandId}:initial-message`,
      releaseCommandId,
      threadId,
      projectId: "legacy-terminal:project",
      messageId: "legacy-terminal:message",
      runId: "legacy-terminal:run",
      payloadHash: "legacy-terminal:payload",
      ownsNewThread: true,
    },
  });
}
function noControl(workspacePath: string): LegacyNoTerminalControl {
  const { terminalId: _terminalId, generation: _generation, ...birth } = ownedControl();
  return { ...birth, type: "no_control", workspacePath, projectWorkspaceRoot: workspacePath };
}
function ownedOpenHooks(binding = ownedControl()): TerminalManager.LegacyTerminalPreparationHooks {
  return { binding, beforeSpawn: () => Effect.void, afterSpawn: () => Effect.void };
}

it.layer(
  Layer.mergeAll(
    ManagedPolicy.layerTest(),
    NodeServices.layer,
    NodeCrypto.layer,
    ProcessRunner.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
  { excludeTestServices: true },
)("TerminalManager", (it) => {
  it.effect.each(["write", "launch"] as const)(
    "holds automatic handoff after a terminal %s completes before the fence rises",
    (operation) =>
      Effect.gen(function* () {
        const fence = yield* UpdateAdmissionFence.make;
        yield* fence.attach;
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
          processKillGraceMs: 0,
          processTable: Effect.succeed([]),
          subprocessPollIntervalMs: 2 * QUIET_INPUT_IDLE_MS,
        }).pipe(Effect.provideService(UpdateAdmissionFence.UpdateAdmissionFence, fence));
        const idle = openInput({ cwd: baseDir });
        yield* manager.open(idle);
        const power = yield* HostPowerMonitor.make();
        const background = yield* BackgroundPolicy.make().pipe(
          Effect.provideService(HostPowerMonitor.HostPowerMonitor, power),
        );
        const quiet = yield* makeFleetQuietSignals.pipe(
          Effect.provideService(TerminalManager.TerminalManager, manager),
          Effect.provideService(BackgroundPolicy.BackgroundPolicy, background),
        );
        const decision = Effect.gen(function* () {
          return automaticActivationDecision({
            now: yield* Clock.currentTimeMillis,
            lastInputAt: yield* quiet.lastInputAt,
            runningTerminals: yield* quiet.runningTerminals,
            lastAutomaticActivationAt: null,
            work: yield* quiet.work,
          });
        });
        yield* TestClock.adjust(QUIET_INPUT_IDLE_MS);
        expect((yield* decision).ready).toBe(true);

        if (operation === "write") {
          yield* manager.write({
            threadId: idle.threadId,
            terminalId: idle.terminalId,
            data: "work\n",
          });
          expect(ptyAdapter.processes[0]?.writes).toEqual(["work\n"]);
        } else {
          yield* manager.open(openInput({ cwd: baseDir, terminalId: "new" }));
          expect(ptyAdapter.processes).toHaveLength(2);
        }
        expect(yield* quiet.runningTerminals).toBe(0);

        let launcherCalled = false;
        const result = yield* UpdateAdmissionFence.fencedInstall({
          fence,
          mode: "automatic",
          finalCheck: decision.pipe(
            Effect.map((result) => (result.ready ? undefined : result.reason)),
          ),
          handoffOutcome: () => Effect.succeed("rejected"),
          install: (hooks) =>
            hooks.onPrepared(Effect.void).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  launcherCalled = true;
                }),
              ),
              Effect.andThen(hooks.onAccepted),
            ),
        }).pipe(Effect.result);
        expect(launcherCalled).toBe(false);
        expect(result._tag === "Failure" && findActivationWithdrawal(result.failure)).toBeTruthy();
      }).pipe(
        Effect.provide([
          ServerSettings.layerTest(),
          SqlitePersistence.layerMemory,
          TestClock.layer(),
        ]),
      ),
  );

  it.effect.each([
    { pausedAt: "the final work read", operation: "write" },
    { pausedAt: "the final work read", operation: "open" },
    { pausedAt: "continuity capture", operation: "attach" },
    { pausedAt: "continuity capture", operation: "restart" },
  ] as const)("withdraws automatic handoff on terminal $operation during $pausedAt", (test) =>
    Effect.gen(function* () {
      const fence = yield* UpdateAdmissionFence.make;
      yield* fence.attach;
      const { manager, ptyAdapter, baseDir } = yield* createManager().pipe(
        Effect.provideService(UpdateAdmissionFence.UpdateAdmissionFence, fence),
      );
      const idle = openInput({ cwd: baseDir });
      yield* manager.open(idle);
      const late = openInput({ cwd: baseDir, terminalId: "late" });
      const queried = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const pause = Deferred.succeed(queried, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      let blockers = 0;
      const unsubscribe = yield* manager.subscribeMetadata((event) =>
        Effect.sync(() => {
          if (event.type === "snapshot") {
            blockers = event.terminals.filter((terminal) => terminal.hasRunningSubprocess).length;
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      let launcherCalled = false;
      const install = yield* UpdateAdmissionFence.fencedInstall({
        fence,
        mode: "automatic",
        finalCheck: Effect.gen(function* () {
          const running = blockers;
          if (test.pausedAt === "the final work read") yield* pause;
          return running > 0 ? "Terminal work is running." : undefined;
        }),
        handoffOutcome: () => Effect.succeed("rejected"),
        install: (hooks) =>
          hooks.onPrepared(test.pausedAt === "continuity capture" ? pause : Effect.void).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                launcherCalled = true;
              }),
            ),
            Effect.andThen(hooks.onAccepted),
          ),
      }).pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(queried);
      if (test.operation === "write") {
        yield* manager.write({
          threadId: idle.threadId,
          terminalId: idle.terminalId,
          data: "work\n",
        });
        expect(ptyAdapter.processes[0]?.writes).toEqual(["work\n"]);
      } else {
        if (test.operation === "open") yield* manager.open(late);
        if (test.operation === "restart") yield* manager.restart(late);
        if (test.operation === "attach") {
          const stop = yield* manager.attachStream(late, () => Effect.void);
          stop();
        }
        expect(ptyAdapter.processes).toHaveLength(2);
      }
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(install);
      expect(result._tag === "Failure" && findActivationWithdrawal(result.failure)).toBeTruthy();
      expect(launcherCalled).toBe(false);
      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect.each([
    { method: "open", location: "managed" },
    { method: "attach", location: "managed" },
    { method: "open", location: "subdirectory" },
    { method: "open", location: "unmanaged" },
    { method: "open", location: "no-worktree" },
  ] as const)(
    "recovers $method with a $location cwd without a cleanup gap",
    ({ method, location }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { manager, ptyAdapter, baseDir } = yield* createManager();
        const worktreesDir = path.join(baseDir, "worktrees");
        const worktreePath =
          location === "unmanaged"
            ? path.join(baseDir, "missing")
            : path.join(worktreesDir, "project", "feature");
        const cwd = location === "subdirectory" ? path.join(worktreePath, "src") : worktreePath;
        const cleanupQueued = yield* Deferred.make<Fiber.Fiber<void>>();
        let creations = 0;
        const { prepareLaunch, pendingSetup } = yield* Effect.all({
          prepareLaunch: makePrepareTerminalLaunch(() =>
            Effect.succeed({
              id: ThreadId.make("thread-1"),
              projectId: ProjectId.make("project-1"),
              worktreePath: location === "no-worktree" ? null : worktreePath,
              branch: "feature",
            }),
          ),
          pendingSetup: Effect.map(ThreadWorktreeRestore, (restore) => restore.pendingSetup),
        }).pipe(
          Effect.provide(
            Layer.provide(
              layerThreadWorktreeRestore,
              Layer.mergeAll(
                Layer.mock(ServerConfig.ServerConfig)({
                  worktreesDir,
                  stateDir: path.join(baseDir, "state"),
                } as ServerConfig.ServerConfig["Service"]),
                ServerSettings.layerTest(),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () => Effect.succeedSome({ workspaceRoot: baseDir } as never),
                }),
                layerNoTaskFolders,
                Layer.mock(GitWorkflowService.GitWorkflowService)({
                  findSavedWorktreeHead: () => Effect.succeed(null),
                  pruneWorktrees: () => Effect.void,
                  listLocalBranchNames: () => Effect.succeed(["feature"]),
                  createWorktree: () =>
                    Effect.gen(function* () {
                      creations++;
                      yield* fs.makeDirectory(cwd, { recursive: true }).pipe(Effect.orDie);
                      const cleanup = yield* withWorkspaceLease(
                        worktreePath,
                        Effect.sync(() => {
                          assert.equal(ptyAdapter.spawnInputs.length, 1);
                        }),
                      ).pipe(Effect.forkChild({ startImmediately: true }));
                      yield* Deferred.succeed(cleanupQueued, cleanup);
                      return {} as never;
                    }),
                }),
              ),
            ),
          ),
        );
        const input = openInput({
          cwd,
          worktreePath: location === "subdirectory" ? null : worktreePath,
        });
        const launch = prepareLaunch(input).pipe(
          Effect.flatMap(({ input, recover }) =>
            (method === "attach"
              ? manager.attachStream(input, () => Effect.void).pipe(Effect.asVoid)
              : manager.open(input).pipe(Effect.asVoid)
            ).pipe(Effect.provideService(TerminalManager.TerminalCwdRecovery, recover)),
          ),
        );
        if (location === "unmanaged" || location === "no-worktree") {
          const error = yield* launch.pipe(Effect.flip);
          assert.deepEqual(error, new TerminalCwdNotFoundError({ cwd }));
          assert.equal(creations, 0);
          assert.equal(ptyAdapter.spawnInputs.length, 0);
          return;
        }
        yield* launch;
        yield* Fiber.join(yield* Deferred.await(cleanupQueued));
        assert.equal(creations, 1);
        expect(
          yield* pendingSetup({ projectId: ProjectId.make("project-1"), worktreePath }),
        ).toMatchObject({ worktreePath });
        assert.equal(ptyAdapter.spawnInputs.length, 1);
        assert.isTrue(yield* fs.exists(cwd));
      }),
  );

  it.effect.each([
    "success",
    "nonzero",
    "close",
    "closed-during-observation",
    "interruption",
    "lost-response",
    "oversized",
    "unavailable",
  ] as const)(
    "project-script observation uses the actual Manager write and native lifecycle (%s)",
    (mode) =>
      Effect.gen(function* () {
        yield* runMigrations();
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
          shellResolver: () => "/bin/sh",
        });
        const fs = yield* FileSystem.FileSystem;
        const runner = yield* ProcessRunner.ProcessRunner;
        const repo = `${baseDir}/project`;
        yield* fs.makeDirectory(repo);
        const initialized = yield* runner.run({
          command: "git",
          args: ["init", "-b", "fixture-script"],
          cwd: repo,
        });
        assert.equal(initialized.code, 0);
        yield* manager.open(openInput({ cwd: repo, worktreePath: repo }));
        const process = ptyAdapter.processes[0]!;
        const input = {
          threadId: "thread-1",
          terminalId: DEFAULT_TERMINAL_ID,
          data: mode === "oversized" ? "x".repeat(65535) + "\r" : " echo fixture\r",
          observation: {
            invocationId: "4a792973-8d01-4eb5-a710-e34c74f57c6b",
            projectId: "project",
            scriptId: "build",
          },
        };
        if (mode === "unavailable") input.observation.projectId = "x".repeat(257);
        if (mode === "closed-during-observation") {
          const observing = yield* Deferred.make<void>();
          const release = Promise.withResolvers<string | null>();
          yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve(null)));
          const writer = yield* manager.write(input).pipe(
            Effect.provideService(TerminalCwdObservation, {
              observe: () => {
                Deferred.doneUnsafe(observing, Effect.void);
                return release.promise;
              },
            }),
            Effect.result,
            Effect.forkChild,
          );
          yield* Deferred.await(observing);
          yield* manager.close({ threadId: input.threadId, terminalId: input.terminalId });
          yield* Effect.sync(() => release.resolve(repo));
          const result = yield* Fiber.join(writer);
          assert.equal(result._tag, "Failure");
          assert.lengthOf(process.writes, 0);
          return;
        }
        if (mode === "lost-response") {
          const nativeWrite = process.write.bind(process);
          process.write = (data) => {
            nativeWrite(data);
            throw Error("accepted bytes; native response lost");
          };
        }
        if (mode === "interruption") {
          const accepted = yield* Deferred.make<void>();
          const writer = yield* manager
            .write(input)
            .pipe(
              Effect.andThen(Deferred.succeed(accepted, undefined)),
              Effect.andThen(Effect.never),
              Effect.forkChild,
            );
          yield* Deferred.await(accepted);
          yield* Fiber.interrupt(writer);
        }
        const result = yield* manager.write(input).pipe(Effect.result);
        if (mode === "lost-response") {
          assert.equal(result._tag, "Failure");
          assert.equal((yield* manager.write(input).pipe(Effect.result))._tag, "Failure");
          assert.lengthOf(process.writes, 1);
        } else {
          assert.equal(result._tag, "Success");
          assert.lengthOf(process.writes, 1);
          if (mode === "oversized" || mode === "unavailable")
            assert.equal(process.writes[0], input.data);
          else {
            const observed = process.writes[0];
            // The observation wraps the script text, so the PTY receives a string write.
            if (typeof observed !== "string")
              return yield* Effect.die("project-script observation wrote non-text PTY input");
            const marker = /__T3_SETUP_DONE__([_a-f0-9]+):/.exec(observed);
            assert.ok(marker);
            if (mode === "interruption") {
              assert.lengthOf(process.writes, 1);
              process.emitExit({ exitCode: 130, signal: null });
            } else if (mode === "close")
              yield* manager.close({ threadId: input.threadId, terminalId: input.terminalId });
            else {
              process.emitData(`${marker[0]}${mode === "nonzero" ? 7 : 0}\n`);
              yield* manager.write(input);
              assert.lengthOf(process.writes, 1);
            }
          }
        }
        const sql = yield* SqlClient.SqlClient;
        const claims = yield* sql<{
          incarnation_id: string | null;
        }>`SELECT incarnation_id FROM jones_workspace_duty_claims WHERE worktree=${repo}`;
        assert.ok(claims[0]?.incarnation_id);
      }).pipe(
        Effect.provide(SqlitePersistence.layerMemory),
        Effect.provideService(WorkspaceDuty.NativeOwnerCapture, {
          capture: async () => unresolvedOwner("controlled-fake-PTY; no shared-host PID lookup"),
        }),
        Effect.provideService(TerminalCwdObservation, {
          observe: async (_pid, physical) =>
            physical?.status === "bound" ? physical.binding.path : null,
        }),
      ),
  );
  it.effect(
    "native terminal admission binds a subdirectory to its checkout root and rejects a mismatched hint",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
          shellResolver: () => "/bin/sh",
        });
        const fs = yield* FileSystem.FileSystem;
        const runner = yield* ProcessRunner.ProcessRunner;
        const repo = `${baseDir}/root`,
          child = `${repo}/subdir`;
        yield* fs.makeDirectory(child, { recursive: true });
        const initialized = yield* runner.run({
          command: "git",
          args: ["init", "-b", "terminal-root"],
          cwd: repo,
        });
        assert.equal(initialized.code, 0);
        yield* manager.open(openInput({ cwd: child }));
        assert.lengthOf(ptyAdapter.spawnInputs, 1);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{
          worktree: string;
          incarnation_id: string | null;
        }>`SELECT worktree,incarnation_id FROM jones_workspace_duty_claims`;
        assert.lengthOf(rows, 1);
        assert.equal(rows[0]!.worktree, repo);
        assert.ok(rows[0]!.incarnation_id);
        const refused = yield* manager
          .open(openInput({ terminalId: "mismatch", cwd: child, worktreePath: baseDir }))
          .pipe(Effect.result);
        assert.equal(refused._tag, "Failure");
        assert.lengthOf(ptyAdapter.spawnInputs, 1);
        // Known non-Git directories retain ordinary terminal behavior without inventing a checkout claim.
        yield* manager.open(openInput({ terminalId: "outside", cwd: baseDir }));
        assert.lengthOf(ptyAdapter.spawnInputs, 2);
        const claimCount = yield* sql<{
          n: number;
        }>`SELECT COUNT(*) AS n FROM jones_workspace_duty_claims`;
        assert.equal(claimCount[0]!.n, 1);
      }).pipe(
        Effect.provide(SqlitePersistence.layerMemory),
        Effect.provideService(WorkspaceDuty.NativeOwnerCapture, {
          capture: async () => unresolvedOwner("controlled PTY"),
        }),
      ),
  );
  it.effect("a retiring root excludes terminal admission from a subdirectory before spawn", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
        shellResolver: () => "/bin/sh",
      });
      const fs = yield* FileSystem.FileSystem;
      const runner = yield* ProcessRunner.ProcessRunner;
      const repo = `${baseDir}/root`,
        child = `${repo}/subdir`;
      yield* fs.makeDirectory(child, { recursive: true });
      const initialized = yield* runner.run({
        command: "git",
        args: ["init", "-b", "terminal-root"],
        cwd: repo,
      });
      assert.equal(initialized.code, 0);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO jones_workspace_retirement_state VALUES(${repo},'fixture-incarnation','retiring','fixture-receipt')`;
      const opening = yield* manager
        .open(openInput({ cwd: child }))
        .pipe(Effect.exit, Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()));
      assert.isTrue(Exit.isFailure(opening));
      assert.lengthOf(ptyAdapter.spawnInputs, 0);
      const claimCount = yield* sql<{
        n: number;
      }>`SELECT COUNT(*) AS n FROM jones_workspace_duty_claims`;
      assert.equal(claimCount[0]!.n, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
  it.effect(
    "unchanged null, omitted and verified root hints reuse the live native terminal and history",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
          shellResolver: () => "/bin/sh",
        });
        const fs = yield* FileSystem.FileSystem;
        const runner = yield* ProcessRunner.ProcessRunner;
        const repo = `${yield* fs.realPath(baseDir)}/root`;
        yield* fs.makeDirectory(repo);
        const initialized = yield* runner.run({
          command: "git",
          args: ["init", "-b", "terminal-reuse"],
          cwd: repo,
          env: {
            GIT_DIR: undefined,
            GIT_WORK_TREE: undefined,
            GIT_INDEX_FILE: undefined,
            GIT_OBJECT_DIRECTORY: undefined,
            GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_COUNT: "0",
          },
        });
        assert.equal(initialized.code, 0);
        const input = openInput({ cwd: repo, worktreePath: null });
        const first = yield* manager.open(input);
        const process = ptyAdapter.processes[0]!;
        const observed = yield* Deferred.make<void>();
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" && event.data === "preserved history\n"
            ? Deferred.succeed(observed, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        process.emitData("preserved history\n");
        yield* Deferred.await(observed);
        const repeated = yield* manager.open(input);
        const omitted = yield* manager.open(openInput({ cwd: repo }));
        const rooted = yield* manager.open(openInput({ cwd: repo, worktreePath: repo }));
        assert.equal(repeated.pid, first.pid);
        assert.equal(omitted.pid, first.pid);
        assert.equal(rooted.pid, first.pid);
        assert.equal(repeated.history, "preserved history\n");
        assert.equal(omitted.history, repeated.history);
        assert.equal(rooted.history, repeated.history);
        assert.lengthOf(ptyAdapter.spawnInputs, 1);
        assert.lengthOf(process.killSignals, 0);
        const sql = yield* SqlClient.SqlClient;
        const claims = yield* sql<{
          worktree: string;
          incarnation_id: string | null;
        }>`SELECT worktree,incarnation_id FROM jones_workspace_duty_claims`;
        assert.lengthOf(claims, 1);
        assert.equal(claims[0]!.worktree, repo);
        assert.ok(claims[0]!.incarnation_id);
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 15 });
        const changed = yield* manager.open({ ...input, env: { REUSE_FIXTURE: "changed" } });
        assert.notEqual(changed.pid, first.pid);
        assert.lengthOf(ptyAdapter.spawnInputs, 2);
        assert.lengthOf(process.killSignals, 1);
        const replacement = ptyAdapter.processes[1]!;
        replacement.onKill = () => replacement.emitExit({ exitCode: 0, signal: 15 });
        const restarted = yield* manager.restart(
          restartInput({
            cwd: repo,
            worktreePath: null,
            env: { REUSE_FIXTURE: "changed" },
          }),
        );
        assert.notEqual(restarted.pid, changed.pid);
        assert.lengthOf(ptyAdapter.spawnInputs, 3);
        assert.lengthOf(replacement.killSignals, 1);
      }).pipe(
        Effect.provide(SqlitePersistence.layerMemory),
        Effect.provideService(WorkspaceDuty.NativeOwnerCapture, {
          capture: async () => unresolvedOwner("controlled PTY; no shared-host lookup"),
        }),
      ),
  );
  it.effect.each(["child-survives", "unknown", "verified-absent"] as const)(
    "terminal duty uses owned-session observation after parent exit (%s)",
    (mode) =>
      Effect.gen(function* () {
        const host = {
          host: "terminal-fixture",
          boot_id: "boot-one",
          process_namespace: "fixture-session-space",
          pid: 701,
          process_start: "original-server",
        };
        const native: NativeDutyOwner = {
          schema: "workspace-duty-owner/v1",
          type: "native-session",
          host,
          pid: 702,
          start: "original-parent",
          session: "owned-session",
        };
        const io: NativeOwnerIO = {
          host: async () => host,
          linuxIdentity: async () => ({ bootId: "boot-one", startTime: "original-parent" }),
          processes: async () => {
            if (mode === "unknown") throw Error("owned session snapshot unavailable");
            // The parent is absent in BOTH snapshots; a surviving child keeps the duty.
            return mode === "child-survives"
              ? "703 owned-session surviving-child\n"
              : "704 other-session unrelated\n";
          },
        };
        const parentObserved = yield* Deferred.make<void>();
        let observations = 0;
        return yield* Effect.gen(function* () {
          yield* runMigrations();
          const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
            shellResolver: () => "/bin/sh",
          });
          const fs = yield* FileSystem.FileSystem;
          const runner = yield* ProcessRunner.ProcessRunner;
          const repo = `${baseDir}/root`;
          yield* fs.makeDirectory(repo);
          const initialized = yield* runner.run({
            command: "git",
            args: ["init", "-b", "terminal-owner"],
            cwd: repo,
          });
          assert.equal(initialized.code, 0);
          yield* manager.open(openInput({ cwd: repo }));
          const duty = yield* WorkspaceDuty.hooks;
          const release = yield* duty.hold(repo, "terminal", "controlled-drain");
          yield* duty.bindNative(release, ptyAdapter.processes[0]!.pid);
          yield* duty.observeParentExit(release);
          const sql = yield* SqlClient.SqlClient;
          const live = yield* sql<{
            owner: string;
          }>`SELECT owner FROM jones_workspace_duty_claims WHERE released_at IS NULL`;
          assert.equal(
            live.some((row) => row.owner === "controlled-drain"),
            mode !== "verified-absent",
          );
          ptyAdapter.processes[0]!.emitExit({ exitCode: 0, signal: null });
          yield* Deferred.await(parentObserved);
          if (mode !== "verified-absent") {
            const retained = yield* sql<{
              n: number;
            }>`SELECT COUNT(*) AS n FROM jones_workspace_duty_claims WHERE released_at IS NULL`;
            assert.equal(retained[0]!.n, 2);
          }
          assert.equal(observations, 2);
        }).pipe(
          Effect.provide(SqlitePersistence.layerMemory),
          Effect.provideService(WorkspaceDuty.NativeOwnerCapture, { capture: async () => native }),
          Effect.provideService(WorkspaceDuty.NativeOwnerObservation, {
            observe: async (owner) => {
              const result = await observeNativeOwner(owner, io);
              if (++observations === 2) Deferred.doneUnsafe(parentObserved, Effect.void);
              return result;
            },
          }),
        );
      }),
  );
  const nativeSetupWorkspace = Effect.fn("TerminalManagerFixture.nativeSetupWorkspace")(function* (
    baseDir: string,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const runner = yield* ProcessRunner.ProcessRunner;
    const root = `${baseDir}/native-setup-root`;
    yield* fs.makeDirectory(root);
    const initialized = yield* runner.run({
      command: "git",
      args: ["init", "-b", "native-setup-fixture"],
      cwd: root,
      env: {
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
        GIT_OBJECT_DIRECTORY: undefined,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_COUNT: "0",
      },
    });
    assert.equal(initialized.code, 0);
    return yield* fs.realPath(root);
  });
  const nativeSetupControl = (cwd: string): NativeSetup.NativeSetupControl => ({
    claimId: "native-fixture-claim",
    effectId: "native-fixture-setup",
    bootId: "native-fixture-boot",
    producerId: "native-fixture-producer",
    threadId: "native-fixture-thread",
    terminalId: "native-fixture-terminal",
    generation: "native-fixture-generation",
    projectCwd: cwd,
    worktreePath: cwd,
    definitionDigest: "native-fixture-definition",
  });
  it.effect(
    "native setup captures one exact spawn and write and refuses ordinary replacement",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
          shellResolver: () => "/bin/sh",
        });
        const control = nativeSetupControl(yield* nativeSetupWorkspace(baseDir));
        const input = openInput({
          threadId: control.threadId,
          terminalId: control.terminalId,
          cwd: control.worktreePath,
          worktreePath: control.worktreePath,
        });
        const order: string[] = [];
        const startupOutput = yield* Deferred.make<number | undefined>();
        const stop = yield* manager.subscribe((event) =>
          event.type === "output" && event.data === "setup ready\n"
            ? Deferred.succeed(startupOutput, event.sequence).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        const opened = yield* manager.openNativeSetup!(input, {
          control,
          beforeSpawn: (plan) =>
            Effect.sync(() => {
              assert.lengthOf(ptyAdapter.spawnInputs, 0);
              assert.equal(plan.shell, "/bin/sh");
              assert.deepEqual(plan.shellArgs, []);
              order.push("spawn-authority");
            }),
          afterSpawn: (proof) =>
            Effect.sync(() => {
              assert.lengthOf(ptyAdapter.spawnInputs, 1);
              assert.equal(proof.pid, ptyAdapter.processes[0]!.pid);
              order.push("spawn-proof");
              ptyAdapter.processes[0]!.emitData("setup ready\n");
            }).pipe(Effect.andThen(Deferred.await(startupOutput)), Effect.asVoid),
        });
        expect(opened).toMatchObject({
          terminalId: control.terminalId,
          status: "running",
          history: "setup ready\n",
          sequence: expect.any(Number),
        });
        expect(opened.sequence).toBe(yield* Deferred.await(startupOutput));
        yield* manager.writeNativeSetup!(
          {
            threadId: control.threadId,
            terminalId: control.terminalId,
            data: "synthetic-command\r",
          },
          control,
          Effect.sync(() => {
            assert.lengthOf(ptyAdapter.processes[0]!.writes, 0);
            order.push("write-authority");
          }),
        );
        const observed = yield* manager.observeNativeSetup!(control);
        assert.equal(observed.status, "running");
        assert.isTrue(observed.writeEntered);
        assert.deepEqual(order, ["spawn-authority", "spawn-proof", "write-authority"]);
        const retried = yield* manager.writeNativeSetup!(
          {
            threadId: control.threadId,
            terminalId: control.terminalId,
            data: "synthetic-command\r",
          },
          control,
          Effect.void,
        ).pipe(Effect.result);
        const ordinaryWrite = yield* manager
          .write({ threadId: control.threadId, terminalId: control.terminalId, data: "ordinary\r" })
          .pipe(Effect.result);
        const ordinaryOpen = yield* manager.open(input).pipe(Effect.result);
        const restart = yield* manager
          .restart(
            restartInput({
              threadId: control.threadId,
              terminalId: control.terminalId,
              cwd: control.worktreePath,
              worktreePath: control.worktreePath,
            }),
          )
          .pipe(Effect.result);
        const close = yield* manager
          .close({ threadId: control.threadId, terminalId: control.terminalId })
          .pipe(Effect.result);
        for (const result of [retried, ordinaryWrite, ordinaryOpen, restart, close])
          assert.equal(result._tag, "Failure");
        assert.lengthOf(ptyAdapter.spawnInputs, 1);
        assert.deepEqual(ptyAdapter.processes[0]!.writes, ["synthetic-command\r"]);
      }),
  );
  it.effect.each(["before-spawn", "after-spawn", "before-write"] as const)(
    "native setup retains unknown and refuses replay after %s refusal",
    (phase) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
          shellResolver: () => "/bin/sh",
        });
        const control = nativeSetupControl(yield* nativeSetupWorkspace(baseDir));
        const input = openInput({
          threadId: control.threadId,
          terminalId: control.terminalId,
          cwd: control.worktreePath,
          worktreePath: control.worktreePath,
        });
        const denied = Effect.fail(
          new NativeSetup.NativeSetupControlError({
            operation: "open",
            message: "synthetic revoked authority",
          }),
        );
        const authorityCalls: string[] = [];
        const opened = yield* manager.openNativeSetup!(input, {
          control,
          beforeSpawn: () =>
            Effect.sync(() => authorityCalls.push("before-spawn")).pipe(
              Effect.andThen(phase === "before-spawn" ? denied : Effect.void),
            ),
          afterSpawn: () =>
            Effect.sync(() => authorityCalls.push("after-spawn")).pipe(
              Effect.andThen(phase === "after-spawn" ? denied : Effect.void),
            ),
        }).pipe(Effect.result);
        assert.deepEqual(
          authorityCalls,
          phase === "before-spawn" ? ["before-spawn"] : ["before-spawn", "after-spawn"],
        );
        if (phase === "before-write") {
          assert.equal(opened._tag, "Success");
          const result = yield* manager.writeNativeSetup!(
            { threadId: control.threadId, terminalId: control.terminalId, data: "synthetic\r" },
            control,
            denied,
          ).pipe(Effect.result);
          assert.equal(result._tag, "Failure");
          const repeatedWrite = yield* manager.writeNativeSetup!(
            { threadId: control.threadId, terminalId: control.terminalId, data: "synthetic\r" },
            control,
            Effect.void,
          ).pipe(Effect.result);
          assert.equal(repeatedWrite._tag, "Failure");
        } else assert.equal(opened._tag, "Failure");
        const observation = yield* manager.observeNativeSetup!(control);
        assert.equal(observation.status, phase === "before-spawn" ? "unknown" : "running");
        const retry = yield* manager.openNativeSetup!(input, {
          control,
          beforeSpawn: () => Effect.void,
          afterSpawn: () => Effect.void,
        }).pipe(Effect.result);
        assert.equal(retry._tag, "Failure");
        assert.lengthOf(ptyAdapter.spawnInputs, phase === "before-spawn" ? 0 : 1);
        for (const process of ptyAdapter.processes) assert.lengthOf(process.writes, 0);
      }),
  );

  it.effect.each([
    "qualified",
    "intent_lost",
    "outcome_lost",
    "missing_hook",
    "existing_control",
    "entered_error",
    "native_default",
  ] as const)("legacy lexical spawn refusal preserves owner proof for %s", (scenario) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => (scenario === "entered_error" ? "/bin/sh" : "/bin/synthetic\0shell"),
      });
      const binding = ownedControl();
      const order: string[] = [];
      if (scenario === "existing_control")
        yield* manager.open(openInput({ terminalId: binding.terminalId }));
      if (scenario === "entered_error")
        ptyAdapter.spawnFailures.push(new Error("Synthetic entered failure"));
      const hooks: TerminalManager.LegacyTerminalPreparationHooks = {
        ...ownedOpenHooks(binding),
        beforeSpawn: (plan) =>
          Effect.gen(function* () {
            assert.lengthOf(ptyAdapter.spawnInputs, 0);
            assert.equal(plan.binding, binding);
            order.push("intent");
            if (scenario === "intent_lost")
              return yield* new TerminalManager.LegacyTerminalControlError({
                operation: "open",
                detail: "Synthetic lost intent",
              });
          }),
        ...(scenario === "missing_hook"
          ? {}
          : {
              neverInvoked: (
                plan: Parameters<TerminalManager.LegacyTerminalPreparationHooks["beforeSpawn"]>[0],
              ) =>
                Effect.gen(function* () {
                  assert.lengthOf(ptyAdapter.spawnInputs, 0);
                  assert.equal(plan.shell, "/bin/synthetic\0shell");
                  assert.deepEqual(plan.shellArgs, []);
                  assert.deepEqual(order, ["intent"]);
                  order.push("outcome");
                  if (scenario === "outcome_lost")
                    return yield* new TerminalManager.LegacyTerminalControlError({
                      operation: "open",
                      detail: "Synthetic lost outcome",
                    });
                }),
            }),
        afterSpawn: () =>
          Effect.sync(() => {
            order.push("entered");
          }),
      };
      const result = yield* (
        scenario === "native_default"
          ? manager.open(openInput({ terminalId: binding.terminalId }))
          : manager.open(openInput({ terminalId: binding.terminalId }), hooks)
      ).pipe(Effect.result);
      if (scenario === "native_default") {
        assert.equal(result._tag, "Success");
        assert.lengthOf(ptyAdapter.spawnInputs, 1);
        assert.deepEqual(order, []);
      } else {
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure")
          assert.equal(isTerminalInputValidationError(result.failure), scenario === "qualified");
        assert.lengthOf(
          ptyAdapter.spawnInputs,
          scenario === "existing_control" || scenario === "entered_error" ? 1 : 0,
        );
        assert.deepEqual(
          order,
          scenario === "existing_control"
            ? []
            : scenario === "qualified" || scenario === "outcome_lost"
              ? ["intent", "outcome"]
              : ["intent"],
        );
        assert.isTrue(
          ptyAdapter.processes.every((process) => process.writes.length === 0 && !process.killed),
        );
      }
    }),
  );

  it.effect("legacy terminal spawn waits for its fallible intent and retains a lost outcome", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const binding = ownedControl();
      const refused = yield* manager
        .open(openInput({ terminalId: binding.terminalId }), {
          ...ownedOpenHooks(binding),
          beforeSpawn: () =>
            Effect.fail(
              new TerminalManager.LegacyTerminalControlError({
                operation: "open",
                detail: "Synthetic intent refusal",
              }),
            ),
        })
        .pipe(Effect.result);
      assert.equal(refused._tag, "Failure");
      assert.lengthOf(ptyAdapter.spawnInputs, 0);
      const second = { ...binding, terminalId: "legacy-lost-outcome" };
      const lost = yield* manager
        .open(openInput({ terminalId: second.terminalId }), {
          ...ownedOpenHooks(second),
          afterSpawn: () =>
            Effect.fail(
              new TerminalManager.LegacyTerminalControlError({
                operation: "open",
                detail: "Synthetic outcome loss",
              }),
            ),
        })
        .pipe(Effect.result);
      assert.equal(lost._tag, "Failure");
      assert.lengthOf(ptyAdapter.spawnInputs, 1);
      assert.isFalse(ptyAdapter.processes[0]!.killed);
      const duplicate = yield* manager
        .open(openInput({ terminalId: second.terminalId }), ownedOpenHooks(second))
        .pipe(Effect.result);
      assert.equal(duplicate._tag, "Failure");
      assert.lengthOf(ptyAdapter.spawnInputs, 1);
    }),
  );
  it.effect(
    "legacy terminal cleanup closes only its proved generation after an affirmative exit",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const binding = ownedControl();
        yield* manager.open(openInput({ terminalId: binding.terminalId }), ownedOpenHooks(binding));
        const other = yield* manager.open(openInput({ terminalId: "user-terminal" }));
        const process = ptyAdapter.processes[0]!;
        process.kill = (signal) => {
          process.killSignals.push(signal);
          process.killed = true;
          process.emitExit({ exitCode: 0, signal: 15 });
        };
        yield* manager.close(
          { threadId: binding.threadId, deleteHistory: true },
          { legacyOwnedControl: binding },
        );
        assert.deepEqual(process.killSignals, ["SIGTERM"]);
        assert.isFalse(ptyAdapter.processes[1]!.killed);
        const retained = yield* manager.open(openInput({ terminalId: "user-terminal" }));
        assert.equal(retained.pid, other.pid);
        assert.lengthOf(ptyAdapter.spawnInputs, 2);
        yield* manager.close(
          { threadId: binding.threadId, deleteHistory: true },
          { legacyOwnedControl: binding },
        );
        assert.deepEqual(process.killSignals, ["SIGTERM"]);
        assert.isFalse(ptyAdapter.processes[1]!.killed);
      }),
  );
  it.effect(
    "legacy terminal cleanup refuses replaced or unknown controls without touching their history",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, logsDir } = yield* createManager();
        const fs = yield* FileSystem.FileSystem;
        const binding = ownedControl();
        yield* manager.open(openInput({ terminalId: binding.terminalId }), ownedOpenHooks(binding));
        yield* manager.restart(restartInput({ terminalId: binding.terminalId }));
        const replacement = ptyAdapter.processes[1]!;
        const historyPath = yield* multiTerminalHistoryLogPath(
          logsDir,
          binding.threadId,
          binding.terminalId,
        );
        yield* fs.writeFileString(historyPath, "retained replacement history");
        const rejected = yield* manager
          .close(
            { threadId: binding.threadId, deleteHistory: true },
            { legacyOwnedControl: binding },
          )
          .pipe(Effect.result);
        assert.equal(rejected._tag, "Failure");
        assert.isFalse(replacement.killed);
        assert.deepEqual(replacement.writes, []);
        assert.equal(yield* fs.readFileString(historyPath), "retained replacement history");
        const absent = yield* manager
          .close(
            { threadId: binding.threadId, deleteHistory: true },
            {
              legacyOwnedControl: { ...binding, terminalId: "unknown-control" },
            },
          )
          .pipe(Effect.result);
        assert.equal(absent._tag, "Failure");
        assert.isFalse(replacement.killed);
        assert.equal(yield* fs.readFileString(historyPath), "retained replacement history");
      }),
  );
  it.effect(
    "legacy terminal writes require exact live control and successful journal readback",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const binding = ownedControl();
        yield* manager.open(openInput({ terminalId: binding.terminalId }), ownedOpenHooks(binding));
        const input = {
          threadId: binding.threadId,
          terminalId: binding.terminalId,
          data: "captured script\r",
        };
        const refused = yield* manager
          .write(input, {
            legacyOwnedControl: binding,
            beforeWrite: () =>
              Effect.fail(
                new TerminalManager.LegacyTerminalControlError({
                  operation: "write",
                  detail: "Synthetic intent loss",
                }),
              ),
            afterWrite: () => Effect.die("No outcome before write"),
          })
          .pipe(Effect.result);
        assert.equal(refused._tag, "Failure");
        assert.deepEqual(ptyAdapter.processes[0]!.writes, []);
        yield* manager.restart(restartInput({ terminalId: binding.terminalId }));
        const replacement = yield* manager
          .write(input, {
            legacyOwnedControl: binding,
            beforeWrite: () => Effect.die("Replaced control cannot enter"),
            afterWrite: () => Effect.die("Replaced control cannot write"),
          })
          .pipe(Effect.result);
        assert.equal(replacement._tag, "Failure");
        assert.deepEqual(ptyAdapter.processes[1]!.writes, []);
      }),
  );
  it.effect(
    "cancellation after a legacy write enters still awaits its durable outcome readback",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const binding = ownedControl();
        yield* manager.open(openInput({ terminalId: binding.terminalId }), ownedOpenHooks(binding));
        const enteredReadback = yield* Deferred.make<void>();
        const releaseReadback = yield* Deferred.make<void>();
        const outcomes: Array<{ outcome: string; count: number }> = [];
        const writer = yield* manager
          .write(
            {
              threadId: binding.threadId,
              terminalId: binding.terminalId,
              data: "captured script\r",
            },
            {
              legacyOwnedControl: binding,
              beforeWrite: () => Effect.void,
              afterWrite: (outcome, count) =>
                Deferred.succeed(enteredReadback, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseReadback)),
                  Effect.andThen(
                    Effect.sync(() => {
                      outcomes.push({ outcome, count });
                    }),
                  ),
                ),
            },
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(enteredReadback);
        const cancellation = yield* Fiber.interrupt(writer).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.yieldNow;
        assert.deepEqual(ptyAdapter.processes[0]!.writes, ["captured script\r"]);
        assert.deepEqual(outcomes, []);
        yield* Deferred.succeed(releaseReadback, undefined);
        yield* Fiber.join(cancellation);
        assert.deepEqual(outcomes, [{ outcome: "accepted", count: 1 }]);
        assert.deepEqual(ptyAdapter.processes[0]!.writes, ["captured script\r"]);
      }),
  );
  it.effect("legacy owned control guard runs a pure body with the exact current generation", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, getEvents, logsDir } = yield* createManager();
      const binding = ownedControl();
      yield* manager.open(openInput({ terminalId: binding.terminalId }), ownedOpenHooks(binding));
      const guard = manager.withLegacyOwnedControlGuard;
      if (guard === undefined) return yield* Effect.die("Production owner guard is missing");
      const fs = yield* FileSystem.FileSystem;
      const historyPath = yield* multiTerminalHistoryLogPath(
        logsDir,
        binding.threadId,
        binding.terminalId,
      );
      yield* fs.writeFileString(historyPath, "owned control history");
      const beforeHistory = yield* fs.readFileString(historyPath);
      const beforeEvents = yield* getEvents;
      assert.equal(yield* guard(binding, Effect.succeed("validated")), "validated");
      assert.deepEqual(yield* getEvents, beforeEvents);
      assert.equal(yield* fs.readFileString(historyPath), beforeHistory);
      assert.lengthOf(ptyAdapter.spawnInputs, 1);
      assert.deepEqual(ptyAdapter.processes[0]!.writes, []);
      assert.deepEqual(ptyAdapter.processes[0]!.killSignals, []);
    }),
  );
  it.effect(
    "legacy owned control guard refuses missing, mismatched and replaced controls before its body",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, getEvents, logsDir } = yield* createManager();
        const binding = ownedControl();
        yield* manager.open(openInput({ terminalId: binding.terminalId }), ownedOpenHooks(binding));
        const guard = manager.withLegacyOwnedControlGuard;
        if (guard === undefined) return yield* Effect.die("Production owner guard is missing");
        let entered = 0;
        for (const wrong of [
          { ...binding, terminalId: "missing-control" },
          { ...binding, generation: "another-generation" },
          { ...binding, preparationGeneration: "another-birth" },
          { ...binding, claimEventId: EventId.make("another-claim") },
        ]) {
          const result = yield* guard(
            wrong,
            Effect.sync(() => {
              entered += 1;
            }),
          ).pipe(Effect.result);
          assert.equal(result._tag, "Failure");
        }
        yield* manager.restart(restartInput({ terminalId: binding.terminalId }));
        const fs = yield* FileSystem.FileSystem;
        const historyPath = yield* multiTerminalHistoryLogPath(
          logsDir,
          binding.threadId,
          binding.terminalId,
        );
        yield* fs.writeFileString(historyPath, "replacement history");
        const beforeEvents = yield* getEvents;
        const replaced = yield* guard(
          binding,
          Effect.sync(() => {
            entered += 1;
          }),
        ).pipe(Effect.result);
        assert.equal(replaced._tag, "Failure");
        assert.equal(entered, 0);
        assert.deepEqual(yield* getEvents, beforeEvents);
        assert.equal(yield* fs.readFileString(historyPath), "replacement history");
        assert.deepEqual(ptyAdapter.processes[1]!.writes, []);
        assert.deepEqual(ptyAdapter.processes[1]!.killSignals, []);
        assert.lengthOf(ptyAdapter.spawnInputs, 2);
      }),
  );
  it.effect(
    "legacy owned control guard releases its lock after body failure and cancellation",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const binding = ownedControl();
        yield* manager.open(openInput({ terminalId: binding.terminalId }), ownedOpenHooks(binding));
        const guard = manager.withLegacyOwnedControlGuard;
        if (guard === undefined) return yield* Effect.die("Production owner guard is missing");
        const failed = yield* guard(binding, Effect.fail("synthetic body failure")).pipe(
          Effect.result,
        );
        assert.equal(failed._tag, "Failure");
        assert.equal(yield* guard(binding, Effect.succeed("after failure")), "after failure");
        const entered = yield* Deferred.make<void>();
        const fiber = yield* guard(
          binding,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
        assert.equal(
          yield* guard(binding, Effect.succeed("after cancellation")),
          "after cancellation",
        );
        yield* manager.write({
          threadId: binding.threadId,
          terminalId: binding.terminalId,
          data: "native still works",
        });
        assert.deepEqual(ptyAdapter.processes[0]!.writes, ["native still works"]);
        assert.deepEqual(ptyAdapter.processes[0]!.killSignals, []);
      }),
  );
  it.effect("legacy owned control guard fences replacement through its entire body", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const binding = ownedControl();
      yield* manager.open(openInput({ terminalId: binding.terminalId }), ownedOpenHooks(binding));
      const guard = manager.withLegacyOwnedControlGuard;
      if (guard === undefined) return yield* Effect.die("Production owner guard is missing");
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const replacementStarted = yield* Deferred.make<void>();
      const guarded = yield* guard(
        binding,
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const replacement = yield* Deferred.succeed(replacementStarted, undefined).pipe(
        Effect.andThen(manager.restart(restartInput({ terminalId: binding.terminalId }))),
        Effect.forkChild,
      );
      yield* Deferred.await(replacementStarted);
      yield* Effect.yieldNow;
      assert.lengthOf(ptyAdapter.spawnInputs, 1);
      assert.deepEqual(ptyAdapter.processes[0]!.killSignals, []);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(guarded);
      yield* Fiber.join(replacement);
      assert.lengthOf(ptyAdapter.spawnInputs, 2);
      const stale = yield* guard(binding, Effect.die("Replaced generation cannot enter")).pipe(
        Effect.result,
      );
      assert.equal(stale._tag, "Failure");
    }),
  );
  it.effect(
    "legacy no-control guard validates physical absence with no native or history effects",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, getEvents, baseDir, logsDir } = yield* createManager();
        const guard = manager.withLegacyNoControlGuard;
        if (guard === undefined) return yield* Effect.die("Production absence guard is missing");
        const fs = yield* FileSystem.FileSystem;
        const binding = noControl(yield* fs.realPath(baseDir));
        const beforeEvents = yield* getEvents;
        const beforeHistoryExists = yield* fs.exists(logsDir);
        assert.equal(yield* guard(binding, Effect.succeed("absent")), "absent");
        assert.deepEqual(yield* getEvents, beforeEvents);
        assert.equal(yield* fs.exists(logsDir), beforeHistoryExists);
        assert.lengthOf(ptyAdapter.spawnInputs, 0);
        const unknown = yield* guard(
          { ...binding, workspacePath: `${binding.workspacePath}/missing` },
          Effect.die("Unknown workspace cannot certify absence"),
        ).pipe(Effect.result);
        assert.equal(unknown._tag, "Failure");
      }),
  );
  it.effect(
    "legacy no-control guard refuses any native, inactive or replaced session without effects",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, getEvents, baseDir } = yield* createManager();
        const guard = manager.withLegacyNoControlGuard;
        if (guard === undefined) return yield* Effect.die("Production absence guard is missing");
        const fs = yield* FileSystem.FileSystem;
        const binding = noControl(yield* fs.realPath(baseDir));
        const native = yield* manager.open(openInput({ cwd: baseDir }));
        const beforeEvents = yield* getEvents;
        const denied = yield* guard(
          binding,
          Effect.die("Native control cannot certify absence"),
        ).pipe(Effect.result);
        assert.equal(denied._tag, "Failure");
        assert.deepEqual(yield* getEvents, beforeEvents);
        assert.deepEqual(ptyAdapter.processes[0]!.killSignals, []);
        assert.deepEqual(ptyAdapter.processes[0]!.writes, []);
        ptyAdapter.processes[0]!.emitExit({ exitCode: 0, signal: 0 });
        const exited = yield* guard(
          binding,
          Effect.die("Inactive session cannot certify absence"),
        ).pipe(Effect.result);
        assert.equal(exited._tag, "Failure");
        yield* manager.restart(restartInput({ cwd: baseDir }));
        const replaced = yield* guard(
          binding,
          Effect.die("Replacement cannot certify absence"),
        ).pipe(Effect.result);
        assert.equal(replaced._tag, "Failure");
        assert.notEqual(ptyAdapter.processes[1]!.pid, native.pid);
        assert.deepEqual(ptyAdapter.processes[1]!.killSignals, []);
        assert.deepEqual(ptyAdapter.processes[1]!.writes, []);
      }),
  );
  it.effect("legacy no-control guard releases its lock and lease on failure and cancellation", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, baseDir } = yield* createManager();
      const guard = manager.withLegacyNoControlGuard;
      if (guard === undefined) return yield* Effect.die("Production absence guard is missing");
      const fs = yield* FileSystem.FileSystem;
      const binding = noControl(yield* fs.realPath(baseDir));
      assert.equal(
        (yield* guard(binding, Effect.fail("body failure")).pipe(Effect.result))._tag,
        "Failure",
      );
      const entered = yield* Deferred.make<void>();
      const blocked = yield* guard(
        binding,
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(blocked);
      assert.equal(yield* guard(binding, Effect.succeed("released")), "released");
      yield* manager.open(openInput({ cwd: baseDir }));
      yield* manager.write({
        threadId: binding.threadId,
        terminalId: DEFAULT_TERMINAL_ID,
        data: "native after release",
      });
      assert.deepEqual(ptyAdapter.processes[0]!.writes, ["native after release"]);
    }),
  );
  it.effect(
    "legacy no-control guard fences ordinary terminal opening through its entire body",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter, baseDir } = yield* createManager();
        const guard = manager.withLegacyNoControlGuard;
        if (guard === undefined) return yield* Effect.die("Production absence guard is missing");
        const fs = yield* FileSystem.FileSystem;
        const binding = noControl(yield* fs.realPath(baseDir));
        const entered = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const guarded = yield* guard(
          binding,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(finish))),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const openRequested = yield* Deferred.make<void>();
        const opening = yield* Deferred.succeed(openRequested, undefined).pipe(
          Effect.andThen(manager.open(openInput({ cwd: baseDir }))),
          Effect.forkChild,
        );
        yield* Effect.gen(function* () {
          yield* Deferred.await(openRequested);
          yield* Effect.yieldNow;
          assert.lengthOf(ptyAdapter.spawnInputs, 0);
          yield* Deferred.succeed(finish, undefined);
          yield* Fiber.join(guarded);
          yield* Fiber.join(opening);
          assert.lengthOf(ptyAdapter.spawnInputs, 1);
        }).pipe(Effect.ensuring(Deferred.succeed(finish, undefined)));
      }),
  );

  const readFileString = (filePath: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.readFileString(filePath));

  it.effect("rejects conditional paste chunks when the process has gone", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      const original = yield* manager.open(input);
      if (original.pid === null) throw new Error("Expected a running terminal");
      expect(original.supportsConditionalWrites).toBe(true);
      const pasteChunk = {
        threadId: input.threadId,
        terminalId: original.terminalId,
        data: "\x1b[200~paste",
        expectedPid: original.pid,
      };
      yield* manager.write(pasteChunk);

      const publishing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const stop = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      );
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(release, undefined).pipe(Effect.andThen(Effect.sync(stop))),
      );
      const process = ptyAdapter.processes[0]!;
      process.emitData("output before exit");
      yield* Deferred.await(publishing);
      process.emitExit({ exitCode: 0, signal: 0 });
      expect(yield* manager.write(pasteChunk).pipe(Effect.flip)).toMatchObject({
        _tag: "TerminalProcessChangedError",
      });
      yield* Deferred.succeed(release, undefined);

      yield* manager.close({ threadId: input.threadId, terminalId: original.terminalId });
      expect(yield* manager.write(pasteChunk).pipe(Effect.flip)).toMatchObject({
        _tag: "TerminalProcessChangedError",
      });
      yield* manager.open(input);
      expect(yield* manager.write(pasteChunk).pipe(Effect.flip)).toMatchObject({
        _tag: "TerminalProcessChangedError",
      });
      yield* manager.write({
        threadId: input.threadId,
        terminalId: original.terminalId,
        data: "after",
      });
      expect(ptyAdapter.processes.map(({ writes }) => writes)).toEqual([
        [pasteChunk.data],
        ["after"],
      ]);
    }),
  );

  it.effect.each([
    { label: "foreground job", platform: "linux", foregroundProcessGroup: 100, killed: false },
  ] as const)(
    "settles a shell with a childless shell-named child by its foreground group: $label ($platform)",
    ({ platform, foregroundProcessGroup, killed }) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/bash",
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "bash" },
            { pid: 100, ppid: 9000, name: "bash" },
          ]),
          foregroundProcessGroup: () => Effect.succeed(foregroundProcessGroup),
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput());

        yield* manager.closeOnSettle({ threadId: "thread-1" });

        expect(ptyAdapter.processes[0]?.killed).toBe(killed);
      }),
  );

  // Answers process-table queries after `queryDuration`, honoring the caller's
  // timeout the way ProcessRunner's `timedOutResult` mode does.
  const slowProcessTable = (
    platform: "linux" | "win32",
    queryDuration: Duration.Input,
    queries: Array<{ start: number; end?: number }>,
    started: ReadonlyArray<Deferred.Deferred<void>>,
  ): ProcessRunner.ProcessRunner["Service"] => ({
    run: (input) =>
      Effect.gen(function* () {
        const query: { start: number; end?: number } = { start: yield* Clock.currentTimeMillis };
        queries.push(query);
        const deferred = started[queries.length - 1];
        if (deferred) yield* Deferred.succeed(deferred, undefined);
        const completed = yield* Effect.sleep(queryDuration).pipe(
          Effect.timeoutOption(input.timeout ?? "1 hour"),
        );
        query.end = yield* Clock.currentTimeMillis;
        return {
          stdout: Option.isNone(completed)
            ? ""
            : platform === "win32"
              ? "100|9000|node.exe\n"
              : "  100  9000 node\n",
          stderr: "",
          code: Option.isSome(completed) ? ChildProcessSpawner.ExitCode(0) : null,
          timedOut: Option.isNone(completed),
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });

  const createFallbackManager = (
    platform: "linux" | "win32",
    runner: ProcessRunner.ProcessRunner["Service"],
  ) =>
    createManager(5, {
      processTable: null,
      subprocessPollIntervalMs: 1_000,
      processKillGraceMs: 0,
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(layerWithHostPlatform(platform)),
    );

  it.effect.each([["linux", 1_000]] as const)(
    "bounds closeIdle's %s query so other operations on the thread still run",
    ([platform, budgetMs]) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const queries: Array<{ start: number; end?: number }> = [];
        const { manager, ptyAdapter } = yield* createFallbackManager(
          platform,
          slowProcessTable(platform, "1 day", queries, [started]),
        );
        yield* manager.open(openInput());

        const closing = yield* manager
          .closeIdle({ threadId: "thread-1" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        const resizing = yield* manager
          .resize({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 80, rows: 30 })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(Duration.millis(budgetMs));

        expect(closing.pollUnsafe()).toBeDefined();
        expect(resizing.pollUnsafe()).toBeDefined();
        expect(queries[0]!.end! - queries[0]!.start).toBe(budgetMs);
        expect(ptyAdapter.processes[0]!.resizeCalls).toEqual([{ cols: 80, rows: 30 }]);
        expect(ptyAdapter.processes[0]!.killed).toBe(false);
        yield* manager.close({ threadId: "thread-1" });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  // Jones idle-expiry integration stays here to reuse the real manager fixture.
  it.effect("expires only command-block shells after thirty idle minutes, without a client", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, getEvents } = yield* createManager(5, {
        shellResolver: () => "/bin/bash",
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.succeed(
          [9000, 9001, 9002].map((pid) => ({
            pid,
            ppid: 1,
            name: "bash",
          })),
        ),
      });
      yield* manager.open(openInput({ threadId: "jones-shell-run", terminalId: "run-remote" }));
      yield* manager.open(openInput({ terminalId: "jones-shell-run-source" }));
      yield* manager.open(openInput({ terminalId: "manual" }));
      const closed = yield* Deferred.make<void>();
      let closeCount = 0;
      const unsubscribe = yield* manager.subscribe((event) => {
        if (event.type === "closed" && ++closeCount === 2)
          return Deferred.succeed(closed, undefined).pipe(Effect.asVoid);
        return Effect.void;
      });
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      for (const [index, p] of ptyAdapter.processes.entries()) {
        p.onKill = () => p.emitExit({ exitCode: 0, signal: 0 });
        const prompt = ptyAdapter.spawnInputs[index]!.env.PROMPT_COMMAND?.match(
          // The fixture extracts the actual private OSC marker.
          /\x1b]1337;JonesIdle=[a-f0-9-]+:ready\x07/,
        )?.[0];
        if (prompt) p.emitData(prompt);
      }
      yield* TestClock.adjust("30 minutes");
      expect(ptyAdapter.processes.map((p) => p.killed)).toEqual([false, false, false]);
      yield* TestClock.adjust("1 minute");
      expect(ptyAdapter.processes.map((p) => p.killed)).toEqual([true, true, false]);
      yield* Deferred.await(closed);
      expect((yield* getEvents).filter((e) => e.type === "closed")).toHaveLength(2);
      // Attachment is never launch authority for an expired destination.
      const attached: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(
        {
          threadId: "jones-shell-run",
          terminalId: "run-remote",
          resume: true,
          restartIfNotRunning: false,
        },
        (event) =>
          Effect.sync(() => {
            attached.push(event);
          }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stop));
      expect(ptyAdapter.spawnInputs).toHaveLength(3);
      expect(attached.some((e) => e.type === "snapshot")).toBe(false);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps running commands, helpers, exec replacements and unknown shell identity", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/bin/bash",
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "bash" },
          { pid: 9100, ppid: 9000, name: "sleep" },
          { pid: 9001, ppid: 1, name: "bash" },
          { pid: 9101, ppid: 9001, name: "bash" },
          { pid: 9002, ppid: 1, name: "sleep" },
          // 9003 is absent: unknown root identity must keep it open.
        ]),
      });
      for (let n = 0; n < 4; n++) {
        yield* manager.open(openInput({ threadId: "jones-shell-run", terminalId: `run-${n}` }));
      }
      for (const [index, p] of ptyAdapter.processes.entries()) {
        p.onKill = () => p.emitExit({ exitCode: 0, signal: 0 });
        const prompt = ptyAdapter.spawnInputs[index]!.env.PROMPT_COMMAND?.match(
          // The fixture extracts the actual private OSC marker.
          /\x1b]1337;JonesIdle=[a-f0-9-]+:ready\x07/,
        )?.[0];
        if (prompt) p.emitData(prompt);
      }
      yield* TestClock.adjust("2 hours");
      expect(ptyAdapter.processes.map((p) => p.killed)).toEqual([false, false, false, false]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("restarts the thirty minute interval after terminal input, output and a command", () =>
    Effect.gen(function* () {
      let busy = false;
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/bin/bash",
        subprocessPollIntervalMs: 60_000,
        subprocessInspector: () =>
          Effect.succeed({
            hasRunningSubprocess: busy,
            childCommand: busy ? "sleep" : null,
            processIds: [],
            rootCommand: "bash",
            hasAnyChildren: busy,
          }),
      });
      const target = { threadId: "jones-shell-run", terminalId: "run-reset" };
      yield* manager.open(openInput(target));
      for (const [index, p] of ptyAdapter.processes.entries()) {
        p.onKill = () => p.emitExit({ exitCode: 0, signal: 0 });
        const prompt = ptyAdapter.spawnInputs[index]!.env.PROMPT_COMMAND?.match(
          // The fixture extracts the actual private OSC marker.
          /\x1b]1337;JonesIdle=[a-f0-9-]+:ready\x07/,
        )?.[0];
        if (prompt) p.emitData(prompt);
      }
      yield* TestClock.adjust("29 minutes");
      yield* manager.write({ ...target, data: "pwd\r" });
      ptyAdapter.processes[0]!.emitData(
        "/tmp\n" +
          ptyAdapter.spawnInputs[0]!.env.PROMPT_COMMAND!.match(
            // The fixture extracts the actual private OSC marker.
            /\x1b]1337;JonesIdle=[a-f0-9-]+:ready\x07/,
          )![0],
      );
      yield* TestClock.adjust("2 minutes");
      expect(ptyAdapter.processes[0]!.killed).toBe(false);
      busy = true;
      yield* TestClock.adjust("31 minutes");
      expect(ptyAdapter.processes[0]!.killed).toBe(false);
      busy = false;
      yield* TestClock.adjust("30 minutes");
      expect(ptyAdapter.processes[0]!.killed).toBe(false);
      yield* TestClock.adjust("1 minute");
      expect(ptyAdapter.processes[0]!.killed).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "freshly rechecks an expiry candidate and preserves a command started since the poll",
    () =>
      Effect.gen(function* () {
        let expiryWindow = false;
        let checks = 0;
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => "/bin/bash",
          subprocessPollIntervalMs: 60_000,
          subprocessInspector: () =>
            Effect.sync(() => {
              if (expiryWindow) checks++;
              // The second inspection in the expiry window is the fresh locked check.
              const busy = checks >= 2;
              return {
                hasRunningSubprocess: busy,
                childCommand: busy ? "sleep" : null,
                processIds: [],
                rootCommand: "bash",
                hasAnyChildren: busy,
              };
            }),
        });
        yield* manager.open(openInput({ threadId: "jones-shell-run", terminalId: "run-race" }));
        for (const [index, p] of ptyAdapter.processes.entries()) {
          p.onKill = () => p.emitExit({ exitCode: 0, signal: 0 });
          const prompt = ptyAdapter.spawnInputs[index]!.env.PROMPT_COMMAND?.match(
            // The fixture extracts the actual private OSC marker.
            /\x1b]1337;JonesIdle=[a-f0-9-]+:ready\x07/,
          )?.[0];
          if (prompt) p.emitData(prompt);
        }
        // The first idle observation can come at open, so expiry may fall due at thirty minutes.
        yield* TestClock.adjust("29 minutes");
        expiryWindow = true;
        yield* TestClock.adjust("3 minutes");
        expect(checks).toBeGreaterThanOrEqual(2);
        expect(ptyAdapter.processes[0]!.killed).toBe(false);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("never expires a silent builtin or a shell without prompt proof", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/bin/bash",
        subprocessPollIntervalMs: 60_000,
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "bash" },
          { pid: 9001, ppid: 1, name: "bash" },
        ]),
      });
      yield* manager.open(openInput({ threadId: "jones-shell-run", terminalId: "run-builtin" }));
      yield* manager.open(openInput({ threadId: "jones-shell-run", terminalId: "run-unknown" }));
      const [builtin, unknown] = ptyAdapter.processes;
      for (const p of ptyAdapter.processes) p.onKill = () => p.emitExit({ exitCode: 0, signal: 0 });
      const ready = ptyAdapter.spawnInputs[0]!.env.PROMPT_COMMAND!.match(
        // The fixture extracts the actual private OSC marker.
        /\x1b]1337;JonesIdle=[a-f0-9-]+:ready\x07/,
      )![0];
      const busy = ptyAdapter.spawnInputs[0]!.env.PS0!;
      builtin!.emitData(ready);
      yield* manager.write({
        threadId: "jones-shell-run",
        terminalId: "run-builtin",
        data: "read -r value\r",
      });
      builtin!.emitData(ready + busy);
      yield* TestClock.adjust("2 hours");
      expect(builtin!.killed).toBe(false);
      expect(unknown!.killed).toBe(false);
      builtin!.emitData(ready);
      yield* TestClock.adjust("31 minutes");
      expect(builtin!.killed).toBe(true);
      expect(unknown!.killed).toBe(false);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps in-flight output out of an attached stream after clear", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      const publishing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      const stopBlocking = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === "before clear\n"
          ? Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      );
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(release, undefined).pipe(Effect.andThen(Effect.sync(stopBlocking))),
      );
      const events: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          events.push(event);
          if (event.type === "output" && event.data === "after clear\n")
            Deferred.doneUnsafe(delivered, Effect.void);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stop));
      const process = ptyAdapter.processes[0]!;
      process.emitData("before clear\n");
      yield* Deferred.await(publishing);
      yield* manager.clear(input);
      process.emitData("after clear\n");
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(delivered);

      expect(events.map((event) => event.type)).toEqual(["snapshot", "cleared", "output"]);
      expect((yield* manager.open(input)).history).toBe("after clear\n");
    }),
  );

  it.effect("rewrites history after an append fails partway through", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const writes = yield* Queue.unbounded<void>();
      let failAppend = false;
      let logPath: string;
      const { manager, ptyAdapter, logsDir } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (path, data, options) => {
            if (path === logPath && options?.flag === "a" && failAppend) {
              failAppend = false;
              return fs.writeFileString(path, data.slice(0, 1), options).pipe(
                // The file cannot also be a parent directory: fail after the partial append.
                Effect.andThen(fs.writeFileString(`${path}/missing`, data)),
                Effect.ensuring(Queue.offer(writes, undefined)),
              );
            }
            return fs
              .writeFileString(path, data, options)
              .pipe(
                Effect.tap(() =>
                  path === logPath && data.length > 0
                    ? Queue.offer(writes, undefined)
                    : Effect.void,
                ),
              );
          },
          // A full rewrite is written beside the file and lands with a rename.
          rename: (from, to) =>
            fs.rename(from, to).pipe(Effect.tap(() => Queue.offer(writes, undefined))),
        }),
      );
      logPath = yield* historyLogPath(logsDir);
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.emitData("start:");
      yield* Queue.take(writes);
      failAppend = true;
      process.emitData("middle");
      yield* Queue.take(writes);
      expect(failAppend).toBe(false);
      process.emitData(":end");
      yield* Queue.take(writes);
      expect(yield* fs.readFileString(logPath)).toBe("start:middle:end");
      yield* manager.close({ threadId: "thread-1" });
    }),
  );

  it.effect("releases delivered output while the process queue stays busy", () =>
    Effect.gen(function* () {
      // Observe retained payloads, since delivery and bounded history alone cannot detect a leak.
      let readState: Effect.Effect<unknown> = Effect.void;
      const makeRef = vi.mocked(SynchronizedRef.make).getMockImplementation()!;
      using _capture = vi.spyOn(SynchronizedRef, "make").mockImplementation(<A>(value: A) =>
        makeRef(value).pipe(
          Effect.tap((ref) =>
            Effect.sync(() => {
              if (typeof value === "object" && value !== null && "sessions" in value) {
                readState = SynchronizedRef.get(ref);
              }
            }),
          ),
        ),
      );
      const { manager, ptyAdapter } = yield* createManager(5, { historyByteLimit: 1024 });
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const measured = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const drained = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined));
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      const chunkBytes = 64 * 1024;
      const chunkCount = 256;
      let delivered = 0;
      const unsubscribe = yield* manager.subscribe((event) =>
        Effect.gen(function* () {
          if (event.type !== "output") return;
          delivered += 1;
          expect(event.data).toBe(
            delivered === 1
              ? "start"
              : (delivered === 2
                  ? "queued-a"
                  : delivered === 3
                    ? "queued-b"
                    : `${delivered - 3}`
                ).padEnd(chunkBytes, "x"),
          );
          if (delivered === 1) {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
          }
          if (delivered === chunkCount) {
            yield* Deferred.succeed(measured, undefined);
            yield* Deferred.await(finish);
          } else if (delivered < chunkCount) {
            process.emitData(`${delivered}`.padEnd(chunkBytes, "x"));
          } else if (delivered === chunkCount + 2) {
            yield* Deferred.succeed(drained, undefined);
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      process.emitData("start");
      yield* Deferred.await(entered);
      process.emitData("queued-a".padEnd(chunkBytes, "x"));
      process.emitData("queued-b".padEnd(chunkBytes, "x"));
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(measured);

      const state = (yield* readState) as {
        sessions: ReadonlyMap<
          string,
          { pendingProcessEvents: ReadonlyArray<{ data?: string } | undefined> }
        >;
      };
      const retained = [...state.sessions.values()].flatMap(
        (session) => session.pendingProcessEvents,
      );
      const retainedBytes = retained.reduce(
        (bytes, event) => bytes + (event?.data?.length ?? 0),
        0,
      );
      expect(delivered).toBe(chunkCount);
      expect(retainedBytes).toBeLessThanOrEqual(2 * chunkBytes);
      expect(retained.length).toBeLessThanOrEqual(4);
      yield* Deferred.succeed(finish, undefined);
      yield* Deferred.await(drained);
    }),
  );

  it.effect.each([
    {
      label: "subagent",
      threadId:
        "thread:provider:claudeAgent:native-thread:provider-thread%3Aprovider%3AclaudeAgent%3Anative-thread%3Apending%253Arun%253Athread%253A9175fb53-52d7-4d4d-9be7-25a76cf84b91%253Aordinal%253A7%3Aad899ae84c7a131b0",
    },
  ])("persists history for a $label thread id too long to encode into a filename", ({ threadId }) =>
    Effect.gen(function* () {
      const terminalId = "t".repeat(128);
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      yield* manager.open(openInput({ threadId }));
      yield* manager.open(openInput({ threadId, terminalId }));
      ptyAdapter.processes[0]!.emitData("default\n");
      ptyAdapter.processes[1]!.emitData("long\n");
      yield* manager.close({ threadId });

      expect((yield* manager.open(openInput({ threadId }))).history).toBe("default\n");
      expect((yield* manager.open(openInput({ threadId, terminalId }))).history).toBe("long\n");

      yield* manager.close({ threadId, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect("retains encoded history if migration cannot write the bounded file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let failNextWrite = true;
      const limited = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (filePath, data, options) => {
          if (!failNextWrite || !path.basename(path.dirname(filePath)).startsWith(".history-"))
            return fs.writeFileString(filePath, data, options);
          failNextWrite = false;
          return fs.writeFileString(filePath, "partial").pipe(
            Effect.andThen(
              Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "writeFileString",
                  cause: { code: "ENOSPC" },
                }),
              ),
            ),
          );
        },
      });
      const { manager, logsDir } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, limited),
      );
      const threadId = "f".repeat(100);
      const oldPath = yield* historyLogPath(logsDir, threadId);
      yield* fs.writeFileString(oldPath, "preserve me\n");

      expect(Exit.isFailure(yield* Effect.exit(manager.open(openInput({ threadId }))))).toBe(true);
      expect(yield* fs.readFileString(oldPath)).toBe("preserve me\n");
      expect(yield* fs.readDirectory(logsDir)).toHaveLength(1);
      expect((yield* manager.open(openInput({ threadId }))).history).toBe("preserve me\n");
    }),
  );

  it.effect.each([
    { platform: "win32", shell: String.raw`C:\Program Files\Git\bin\bash.exe` },
  ] as const)("prefers the configured terminal shell on $platform: $shell", ({ platform, shell }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_TERMINAL_SHELL: ` ${shell} `, SHELL: "/bin/zsh" },
      }).pipe(Effect.provide(layerWithHostPlatform(platform)));

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(shell);
    }),
  );

  it.effect("fails closed when a provider instance is missing", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("deleted_instance");
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: (requestedId) =>
          Effect.fail(
            new TerminalProviderInstanceNotFoundError({
              providerInstanceId: ProviderInstanceId.make(requestedId),
            }),
          ),
      });

      const error = yield* manager.open(openInput({ providerInstanceId })).pipe(Effect.flip);

      assert.deepStrictEqual(
        error,
        new TerminalProviderInstanceNotFoundError({ providerInstanceId }),
      );
      expect(ptyAdapter.spawnInputs).toHaveLength(0);
    }),
  );

  it.effect("restarts with current provider secrets and clears bounded history", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const path = yield* Path.Path;
      const providerInstanceId = ProviderInstanceId.make("codex_restart");
      const { manager, ptyAdapter, logsDir } = yield* createManager(2, {
        historyByteLimit: 8,
        resolveProviderInstanceEnvironment: (rawProviderInstanceId, env) =>
          TerminalManager.resolveProviderInstanceTerminalEnvironment({
            deriveProviderInstanceConfigMap,
            serverSettings,
            path,
            rawProviderInstanceId,
            env,
          }),
      });
      const homePath = path.join(logsDir, "codex");
      const updateSecret = (value: string) =>
        serverSettings.updateSettings({
          providerInstances: {
            [providerInstanceId]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath },
              environment: [{ name: "PROVIDER_SECRET", value, sensitive: true }],
            },
          },
        });
      const input = {
        providerInstanceId,
        env: { CLIENT_FLAG: "1", PROVIDER_SECRET: "client-value" },
      };
      const outputProcessed = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(outputProcessed, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* updateSecret("first-secret");
      yield* manager.restart(restartInput(input));
      const firstProcess = ptyAdapter.processes[0]!;
      expect(ptyAdapter.spawnInputs[0]?.env.PROVIDER_SECRET).toBe("first-secret");
      firstProcess.emitData("discarded\nold-one\nold-two\n");
      yield* Deferred.await(outputProcessed);
      expect((yield* manager.open(openInput(input))).history).toBe("old-two\n");

      yield* updateSecret("second-secret");
      const restarted = yield* manager.restart(restartInput(input));

      expect(firstProcess.killed).toBe(true);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      expect(ptyAdapter.spawnInputs[1]?.env).toMatchObject({
        PROVIDER_SECRET: "second-secret",
        CODEX_HOME: homePath,
        CLIENT_FLAG: "1",
      });
      expect(restarted.history).toBe("");
      expect(restarted.status).toBe("running");
      expect(restarted).not.toHaveProperty("env");
      expect(restarted).not.toHaveProperty("providerInstanceId");
      const logPath = yield* historyLogPath(logsDir);
      expect(yield* readFileString(logPath)).toBe("");

      ptyAdapter.processes[1]!.emitData("discarded again\nnew-one\nnew-two\n");
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* readFileString(logPath)).toBe("new-two\n");
    }).pipe(
      Effect.provide(
        ServerSettings.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3code-terminal-provider-restart-" }),
          ),
        ),
      ),
    ),
  );

  it.effect("clips read-only observe snapshots to maxHistoryBytes while keeping full history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const opened = yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const done = yield* Deferred.make<void>();
      const unsub = yield* manager.subscribe((event) =>
        event.type === "output" && event.data.includes("END")
          ? Deferred.succeed(done, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData(`${"a".repeat(200)}END`);
      yield* Deferred.await(done);
      unsub();

      const observed: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.observeStream(
        {
          threadId: opened.threadId,
          terminalId: opened.terminalId,
          maxHistoryBytes: 16,
          supportsSnapshotSequenceState: true,
        },
        (event) =>
          Effect.sync(() => {
            observed.push(event);
          }),
      );
      stop();

      expect(observed).toMatchObject([
        {
          type: "snapshot",
          snapshot: {
            history: `${"a".repeat(13)}END`,
          },
        },
      ]);
      const full: TerminalAttachStreamEvent[] = [];
      const stopFull = yield* manager.observeStream(
        { threadId: opened.threadId, terminalId: opened.terminalId },
        (event) =>
          Effect.sync(() => {
            full.push(event);
          }),
      );
      stopFull();
      expect(full).toMatchObject([
        {
          type: "snapshot",
          snapshot: {
            history: `${"a".repeat(200)}END`,
          },
        },
      ]);
    }),
  );

  it.effect(
    "keeps persisting terminal output when close is interrupted before removing the session",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0]!;
        const oldSeen = yield* Deferred.make<void>();
        const unsubOld = yield* manager.subscribe((event) =>
          event.type === "output" && event.data.includes("OLD")
            ? Deferred.succeed(oldSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        process.emitData("OLD");
        yield* Deferred.await(oldSeen);
        unsubOld();

        {
          const originalModify = vi.mocked(SynchronizedRef.modify).getMockImplementation()!;
          // closeSession removes the session itself. Earlier updates run in stopProcess and its helpers.
          using _interruptRemoval = vi
            .spyOn(SynchronizedRef, "modify")
            .mockImplementation((ref, f) =>
              Effect.flatMap(Effect.option(Effect.currentSpan), (span) =>
                Option.getOrUndefined(span)?.name === "terminal.closeSession"
                  ? Effect.interrupt
                  : originalModify(ref, f),
              ),
            );
          const closed = yield* Effect.exit(
            manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID }),
          );
          expect(Exit.hasInterrupts(closed)).toBe(true);
        }

        // The session is still registered as exited, so reopening reuses its history with a new PTY.
        yield* manager.open(openInput());
        const reopenedProcess = ptyAdapter.processes[1]!;
        const newSeen = yield* Deferred.make<void>();
        const unsubNew = yield* manager.subscribe((event) =>
          event.type === "output" && event.data.includes("NEW")
            ? Deferred.succeed(newSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        );
        reopenedProcess.emitData("NEW");
        yield* Deferred.await(newSeen);
        unsubNew();

        yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });
        const reopened = yield* manager.open(openInput());
        expect(reopened.history).toBe("NEW");
      }),
  );
});

const multiTerminalHistoryLogPath = (
  logsDir: string,
  threadId = "thread-1",
  terminalId = DEFAULT_TERMINAL_ID,
) =>
  Effect.service(Path.Path).pipe(
    Effect.map(({ join }) => {
      const threadPart = `terminal_${Base64Url.encode(threadId)}`;
      return join(
        logsDir,
        terminalId === DEFAULT_TERMINAL_ID
          ? `${threadPart}.log`
          : `${threadPart}_${Base64Url.encode(terminalId)}.log`,
      );
    }),
  );
