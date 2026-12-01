import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import type { TerminalRestartInput } from "./Manager.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import { makeFleetQuietSignals } from "../jones/fleetUpdates/quietSignals.ts";
import { TerminalCwdObservation } from "../jones/workspaceRetirement/TerminalCwdObservation.ts";
import {
  automaticActivationDecision,
  findActivationWithdrawal,
  QUIET_INPUT_IDLE_MS,
} from "../jones/updates/followerPolicy.ts";
import * as UpdateAdmissionFence from "../jones/updates/UpdateAdmissionFence.ts";
import * as WorkspaceDuty from "../jones/workspaceRetirement/Duty.ts";
import {
  observeNativeOwner,
  type NativeDutyOwner,
  type NativeOwnerIO,
  unresolvedOwner,
} from "../jones/workspaceRetirement/NativeDutyOwner.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as NativeSetup from "./NativeSetupControl.ts";
import {
  LegacyOwnedTerminalControl,
  LegacyNoTerminalControl,
} from "../orchestration-v2/RecordedTypes.ts";
import { legacyBootstrapCreateCommandId } from "../orchestration-v2/LegacyBootstrap.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  DEFAULT_TERMINAL_ID,
  TERMINAL_BRACKETED_PASTE_START,
  TERMINAL_BRACKETED_PASTE_END,
  type TerminalWriteInput,
  ProjectId,
  ThreadId,
  TerminalCwdNotFoundError,
  TerminalAttachStreamEvent,
  type TerminalEvent,
  type TerminalOpenInput,
  ProviderDriverKind,
  ProviderInstanceId,
  retainedTerminalHistory,
  terminalSequenceEnd,
  terminalSequenceStateAfter,
  TerminalProviderInstanceNotFoundError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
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
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as TerminalManager from "./Manager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { makePrepareTerminalLaunch } from "../workspace/restoreMissingWorktree.ts";
import { layerNoTaskFolders } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { terminalOutputStream } from "./OutputProtocol.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import packageJson from "../../package.json" with { type: "json" };
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { DEFAULT_MAX_TERMINAL_BUFFER_BYTES } from "@t3tools/contracts";
import * as NodePtyAdapter from "./NodePtyAdapter.ts";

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
  return { ...original, make: vi.fn(original.make) };
});

// The server omits DOM types, which include TypeScript's WebAssembly declarations.

const POWERSHELL_ARGS = [
  "-NoLogo",
  "-NoExit",
  "-Command",
  "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new()",
];
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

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
const publishPastOutputBudget = (
  manager: TerminalManager.TerminalManager["Service"],
  process: FakePtyProcess,
) =>
  Effect.gen(function* () {
    const published = yield* Deferred.make<void>();
    const unsubscribe = yield* manager.subscribe((event) =>
      event.type === "output" && event.data === "last\n"
        ? Deferred.succeed(published, undefined).pipe(Effect.asVoid)
        : Effect.void,
    );
    for (let index = 0; index < 9; index++) process.emitData("x".repeat(1024 * 1024));
    process.emitData("last\n");
    yield* Deferred.await(published);
    unsubscribe();
  });

// Holds the next spawn, and with it the thread lock, until `release` succeeds.
class GatedPtyAdapter extends FakePtyAdapter {
  gate: {
    readonly spawning: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  } | null = null;

  override spawn(
    input: PtyAdapter.PtySpawnInput,
  ): Effect.Effect<PtyAdapter.PtyProcess, PtyAdapter.PtySpawnError> {
    const gate = this.gate;
    this.gate = null;
    if (!gate) return super.spawn(input);
    return Deferred.succeed(gate.spawning, undefined).pipe(
      Effect.andThen(Deferred.await(gate.release)),
      Effect.andThen(super.spawn(input)),
    );
  }
}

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
  processTable?: Effect.Effect<
    ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly name: string }>,
    never
  >;
  foregroundProcessGroup?: (terminalPid: number) => Effect.Effect<number | null>;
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
        ...(options.processTable !== undefined ? { processTable: options.processTable } : {}),
        // Fixture pids are not real processes; default to a shell idle at its prompt.
        foregroundProcessGroup: options.foregroundProcessGroup ?? ((pid) => Effect.succeed(pid)),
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

it("preserves line and byte limits across arbitrary chunks, Unicode, ANSI sequences, and clear", () => {
  let randomSeed = 0x20260904;
  const fragments = [
    "",
    "a",
    "\n",
    "\n\n",
    "\r",
    "\r\n",
    "café",
    "名",
    "🚀",
    "\u001b[31m",
    "\u001b[0m",
    "\u001b]8;;url\u0007",
    "\u001b]0;",
    "\u001bP",
    "\u0007",
    "\u001b\\",
    "\ud83d",
    "\ude80",
  ];
  const nextFragment = () => {
    randomSeed = (Math.imul(randomSeed, 1_664_525) + 1_013_904_223) >>> 0;
    return fragments[randomSeed % fragments.length]!;
  };

  for (const maxBytes of [0, 3, 8, 64, Infinity]) {
    for (const maxLines of [0, 1, 3, 5, 5_000]) {
      let full = "before\ninitial\n";
      let expected = retainedHistory(full, maxLines, maxBytes);
      const history = new TerminalManager.BoundedTerminalHistory(
        maxLines,
        "before\ninitial\n",
        maxBytes,
      );
      expect(history.value()).toBe(expected);

      for (let step = 0; step < 300; step += 1) {
        if (step % 73 === 0) {
          history.clear();
          full = "";
          expect(history.value()).toBe("");
        }
        const chunk = nextFragment() + nextFragment();
        history.append(chunk);
        full += chunk;
        expected = retainedHistory(full, maxLines, maxBytes);
        expect(history.value()).toBe(expected);
      }
    }
  }
});

it("does not retain the tail of a control sequence whose introducer was trimmed", () => {
  for (const [text, maxBytes, retained] of [
    ["prefix\u001b[31mOK", 6, "OK"],
    ["prefix\u001b]0;HIDDEN\u0007OK", 10, "OK"],
    ["prefix\u001b]0;🙂HIDDEN\u0007OK", 9, "OK"],
    // libghostty leaves every string but OSC at the emoji's second byte, so HELLO was visible.
    ["prefix\u001bP🙂HELLO\u001b\\OK", 9, "HELLO\u001b\\OK"],
  ] as const) {
    expect(new TerminalManager.BoundedTerminalHistory(5_000, text, maxBytes).value()).toBe(
      retained,
    );
  }
});

it("bounds long partial lines and joins surrogate pairs across chunk boundaries", () => {
  const maxBytes = 65_539;
  let expected = "";
  const history = new TerminalManager.BoundedTerminalHistory(5_000, "", maxBytes);
  const writes = [
    "a".repeat(16_383) + "😀" + "b".repeat(70_000),
    "\r" + "c".repeat(70_000) + "\ud83d",
    "\ude80" + "d".repeat(100),
    "\uFEFF" + "名".repeat(30_000),
  ];
  for (const text of writes) {
    history.append(text);
    expected = retainedHistory(expected + text, 5_000, maxBytes);
    expect(history.value()).toBe(expected);
    expect(Buffer.byteLength(history.value())).toBeLessThanOrEqual(maxBytes);
  }
});

it("restores bounded history across append compaction, clears and split Unicode", () => {
  const maxBytes = 64;
  const history = new TerminalManager.BoundedTerminalHistory(3, "", maxBytes);
  let cursor: ReturnType<typeof history.persistenceUpdate>["cursor"] | undefined;
  let persisted = "";
  let compactions = 0;
  const flush = () => {
    const update = history.persistenceUpdate(cursor);
    if (!update.append) compactions += 1;
    const encoded = Buffer.from(update.data).toString();
    persisted = update.append ? persisted + encoded : encoded;
    cursor = update.cursor;
    expect(Buffer.byteLength(persisted)).toBeLessThanOrEqual(maxBytes * 2);
    expect(retainedHistory(persisted, 3, maxBytes)).toBe(Buffer.from(history.value()).toString());
  };
  for (let index = 0; index < 100; index += 1) {
    history.append(`line ${index} 名\n`);
    flush();
  }
  expect(compactions).toBeGreaterThan(1);
  expect(compactions).toBeLessThan(50);
  history.clear();
  flush();
  expect(persisted).toBe("");
  history.append("\ud83d");
  flush();
  history.append("\ude80");
  flush();
  expect(persisted).toBe("🚀");
  // More output than the retained window between flushes must replace the file.
  history.append("z".repeat(maxBytes * 3));
  flush();
  expect(persisted).toBe("z".repeat(maxBytes));
});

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
        const prepareLaunch = yield* makePrepareTerminalLaunch(() =>
          Effect.succeed({
            id: ThreadId.make("thread-1"),
            projectId: ProjectId.make("project-1"),
            worktreePath: location === "no-worktree" ? null : worktreePath,
            branch: "feature",
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ServerConfig.ServerConfig)({
                worktreesDir,
              } as ServerConfig.ServerConfig["Service"]),
              ServerSettings.layerTest(),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome({ workspaceRoot: baseDir } as never),
              }),
              layerNoTaskFolders,
              Layer.mock(GitWorkflowService.GitWorkflowService)({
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
  it.effect("spawns lazily and reuses running terminal per thread", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const [first, second] = yield* Effect.all(
        [manager.open(openInput()), manager.open(openInput())],
        { concurrency: "unbounded" },
      );
      const third = yield* manager.open(openInput());

      assert.equal(first.threadId, "thread-1");
      assert.equal(first.terminalId, DEFAULT_TERMINAL_ID);
      assert.equal(second.threadId, "thread-1");
      assert.equal(third.threadId, "thread-1");
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  it.effect("keeps attach streams live when a terminal id is closed and reopened", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* manager.close({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        deleteHistory: true,
      });
      yield* manager.open(openInput());

      const events = yield* Ref.get(attachEvents);
      expect(events.map((event) => event.type)).toEqual(["snapshot", "closed", "snapshot"]);
      expect(
        events.filter((event) => event.type === "snapshot").map((event) => event.snapshot.status),
      ).toEqual(["running", "running"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  // Which client owns the shared PTY size is left open by the issue, so this only asserts
  // that every attached renderer is told the grid the PTY actually has.
  it.effect("tells every attached stream the shared PTY size when attaches disagree", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const wideEvents: TerminalAttachStreamEvent[] = [];
      const narrowEvents: TerminalAttachStreamEvent[] = [];
      const stopWide = yield* manager.attachStream(openInput({ cols: 130, rows: 15 }), (event) =>
        Effect.sync(() => {
          wideEvents.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const stopNarrow = yield* manager.attachStream(openInput({ cols: 54, rows: 15 }), (event) =>
        Effect.sync(() => {
          narrowEvents.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopNarrow));

      const spawned = ptyAdapter.spawnInputs[0]!;
      const ptySize = ptyAdapter.processes[0]!.resizeCalls.at(-1) ?? {
        cols: spawned.cols,
        rows: spawned.rows,
      };
      const lastReportedSize = (events: ReadonlyArray<TerminalAttachStreamEvent>) => {
        for (const event of events.toReversed()) {
          const source: Record<string, unknown> =
            event.type === "snapshot" ? event.snapshot : event;
          if (typeof source.cols === "number" && typeof source.rows === "number") {
            return { cols: source.cols, rows: source.rows };
          }
        }
        return null;
      };

      expect({
        wide: lastReportedSize(wideEvents),
        narrow: lastReportedSize(narrowEvents),
      }).toEqual({ wide: ptySize, narrow: ptySize });
    }),
  );

  it.effect("gives the PTY back to the remaining viewer when the narrowest one detaches", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const restored = yield* Deferred.make<void>();
      const stopWide = yield* manager.attachStream(
        openInput({ cols: 130, rows: 15 }),
        (event) =>
          event.type === "activity" && event.cols === 130 && event.rows === 15
            ? Deferred.succeed(restored, undefined).pipe(Effect.asVoid)
            : Effect.void,
        undefined,
        "wide",
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const stopNarrow = yield* manager.attachStream(
        openInput({ cols: 54, rows: 15 }),
        () => Effect.void,
        undefined,
        "narrow",
      );
      const process = ptyAdapter.processes[0]!;

      yield* manager.resize(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 80, rows: 12 },
        "narrow",
      );
      // A resize from a client with no attached stream cannot override attached viewers.
      yield* manager.resize({
        threadId: "thread-1",
        terminalId: DEFAULT_TERMINAL_ID,
        cols: 200,
        rows: 50,
      });
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 80, rows: 12 });

      stopNarrow();
      yield* Deferred.await(restored);
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 130, rows: 15 });
    }),
  );

  // Client retries resend the first attach's size, which a later resize may have replaced.
  it.effect("keeps a viewer's resized grid when the same viewer attaches again", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const restored = yield* Deferred.make<void>();
      const stopWide = yield* manager.attachStream(
        openInput({ cols: 130, rows: 15 }),
        (event) =>
          event.type === "activity" && event.cols === 130 && event.rows === 15
            ? Deferred.succeed(restored, undefined).pipe(Effect.asVoid)
            : Effect.void,
        undefined,
        "wide",
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const stopFirst = yield* manager.attachStream(
        openInput({ cols: 54, rows: 15 }),
        () => Effect.void,
        undefined,
        "phone",
      );
      const process = ptyAdapter.processes[0]!;
      yield* manager.resize(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 100, rows: 15 },
        "phone",
      );

      const stopRetry = yield* manager.attachStream(
        { ...openInput({ cols: 54, rows: 15 }), resume: true },
        () => Effect.void,
        undefined,
        "phone",
      );
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 100, rows: 15 });

      stopRetry();
      stopFirst();
      yield* Deferred.await(restored);
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 130, rows: 15 });
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  // Every attached renderer answers the same query; a second DECRQM answer breaks Vim's input.
  it.effect("lets one attached viewer answer terminal queries on a shared PTY", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attach = (terminalId: string, viewerId: string) =>
        manager.attachStream(openInput({ terminalId }), () => Effect.void, undefined, viewerId);
      const stopFirst = yield* attach(DEFAULT_TERMINAL_ID, "first");
      const stopSecond = yield* attach(DEFAULT_TERMINAL_ID, "second");
      const stopOther = yield* attach("other", "second");
      yield* Effect.addFinalizer(() => Effect.sync(() => (stopSecond(), stopOther())));
      const [shared, other] = ptyAdapter.processes;
      const modeReply = "\x1b[?12;2$y";
      const write = (terminalId: string, viewerId: string, data: string, reply?: boolean) =>
        manager.write(
          { threadId: "thread-1", terminalId, data, ...(reply ? { reply } : {}) },
          viewerId,
        );

      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", "iHELLO");
      yield* write("other", "second", modeReply, true);
      expect(shared!.writes).toEqual([modeReply, "iHELLO"]);
      expect(other!.writes).toEqual([modeReply]);

      stopFirst();
      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "second", modeReply, true);
      yield* write(DEFAULT_TERMINAL_ID, "first", modeReply, true);
      expect(shared!.writes).toEqual([modeReply, "iHELLO", modeReply]);
    }),
  );

  it.effect.each(["complete", "abort", "timeout", "close"] as const)(
    "releases pending terminal input after paste %s",
    (interruption) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        const endPrefix = TERMINAL_BRACKETED_PASTE_END.slice(0, -1);
        const endSuffix = TERMINAL_BRACKETED_PASTE_END.slice(-1);
        const begin = TERMINAL_BRACKETED_PASTE_START + "partial";
        const writePaste = (data: string, bracketedPaste: TerminalWriteInput["bracketedPaste"]) =>
          manager.write({ ...target, data, ...(bracketedPaste && { bracketedPaste }) }, "paste");
        yield* writePaste(begin, "start");
        const pending = yield* manager
          .write({ ...target, data: "next" }, "typing")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        expect(process.writes).toEqual([begin]);

        if (interruption === "complete") {
          const badEnd = yield* writePaste("incomplete end", "end").pipe(Effect.flip);
          expect(badEnd._tag).toBe("TerminalWriteError");
          expect(process.writes).toEqual([begin]);
          yield* writePaste(endPrefix, "continue");
          yield* writePaste(endSuffix, "end");
        } else if (interruption === "abort") {
          yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "abort");
        } else if (interruption === "timeout") {
          yield* TestClock.adjust("15 seconds");
        } else {
          yield* manager.close(target);
          yield* manager.open(openInput());
          const reopened = ptyAdapter.processes[1]!;
          reopened.onKill = () => reopened.emitExit({ exitCode: 0, signal: 0 });
          expect(reopened.writes).toEqual([]);
        }
        if (interruption === "close") {
          const error = yield* Fiber.join(pending).pipe(Effect.flip);
          expect(error._tag).toBe("TerminalNotRunningError");
          expect(process.writes).toEqual([begin]);
          expect(ptyAdapter.processes[1]!.writes).toEqual([]);
        } else {
          yield* Fiber.join(pending);
          expect(process.writes).toEqual(
            interruption === "complete"
              ? [begin, endPrefix, endSuffix, "next"]
              : [begin, TERMINAL_BRACKETED_PASTE_END, "next"],
          );
        }
        const lateEnd = yield* writePaste(TERMINAL_BRACKETED_PASTE_END, "end").pipe(Effect.exit);
        expect(Exit.isFailure(lateEnd)).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["end", "abort", "timeout"] as const)(
    "releases input after a plain split write ends by %s without adding a bracket",
    (finish) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
        const process = ptyAdapter.processes[0]!;
        process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
        yield* manager.write({ ...target, data: "first", plainWrite: "start" }, "paste");
        const pending = yield* manager
          .write({ ...target, data: "typing" }, "other")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        expect(process.writes).toEqual(["first"]);
        if (finish === "timeout") {
          yield* TestClock.adjust("15 seconds");
        } else {
          yield* manager.write(
            { ...target, data: finish === "end" ? "last" : "", plainWrite: finish },
            "paste",
          );
        }
        yield* Fiber.join(pending);
        expect(process.writes).toEqual(
          finish === "end" ? ["first", "last", "typing"] : ["first", "typing"],
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not reserve the terminal when writing a paste start fails", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const target = { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID };
      const process = ptyAdapter.processes[0]!;
      process.onKill = () => process.emitExit({ exitCode: 0, signal: 0 });
      process.writeFailure = new Error("write failed");
      const error = yield* manager
        .write(
          {
            ...target,
            data: TERMINAL_BRACKETED_PASTE_START + "paste",
            bracketedPaste: "start",
          },
          "paste",
        )
        .pipe(Effect.flip);
      expect(error._tag).toBe("TerminalWriteError");

      process.writeFailure = undefined;
      yield* manager.write(
        {
          ...target,
          data: TERMINAL_BRACKETED_PASTE_END,
          bracketedPaste: "abort",
        },
        "paste",
      );
      yield* manager.write({ ...target, data: "next" }, "typing");
      expect(process.writes).toEqual(["next"]);
    }),
  );

  it.effect("resumed attaches after close never respawn until the terminal is reopened", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual(["closed"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      yield* manager.open(openInput());
      const events = yield* Ref.get(attachEvents);
      expect(events.map((event) => event.type)).toEqual(["closed", "snapshot"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("resumed attaches respect closes before this server has seen a terminal", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.close({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual(["closed"]);
      expect(ptyAdapter.spawnInputs).toHaveLength(0);
    }),
  );

  it.effect("resumed attaches leave exited and evicted terminals stopped", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        maxRetainedInactiveSessions: 1,
      });
      const exited = yield* Deferred.make<void>();
      const unsubscribeEvents = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvents));
      yield* manager.open(openInput());
      ptyAdapter.processes[0]?.emitExit({ exitCode: 0, signal: 0 });
      yield* Deferred.await(exited);

      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(yield* Ref.get(attachEvents)).toEqual([
        { type: "snapshot", snapshot: expect.objectContaining({ status: "exited" }) },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      // A failed startup adds a second inactive session before the next resumed attach.
      ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
      expect((yield* manager.open(openInput({ threadId: "thread-2" }))).status).toBe("error");
      const unsubscribeEvicted = yield* manager.attachStream(
        { ...openInput(), restartIfNotRunning: true, resume: true },
        (event) => Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeEvicted));
      expect((yield* Ref.get(attachEvents)).map((event) => event.type)).toEqual([
        "snapshot",
        "closed",
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect("resumed attaches recreate terminals this server has never seen", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream({ ...openInput(), resume: true }, (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      expect(yield* Ref.get(attachEvents)).toEqual([
        { type: "snapshot", snapshot: expect.objectContaining({ status: "running" }) },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
    }),
  );

  const pathExists = (filePath: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.exists(filePath));

  const readFileString = (filePath: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) => fs.readFileString(filePath));

  const writeFileString = (filePath: string, contents: string) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) =>
      fs.writeFileString(filePath, contents),
    );

  it.effect("handles an exit replayed during subscription after publishing startup", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      ptyAdapter.exitOnSubscribe = { exitCode: 7, signal: null };
      const { manager, getEvents } = yield* createManager(5, { ptyAdapter });
      const exited = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* manager.open(openInput());
      yield* Deferred.await(exited);
      const events = yield* getEvents;
      expect(events.map((event) => event.type)).toEqual(["started", "exited"]);
      expect(events[1]).toMatchObject({ exitCode: 7 });
      const attached: TerminalAttachStreamEvent[] = [];
      const stopAttach = yield* manager.attachStream(openInput(), (event) =>
        Effect.sync(() => {
          attached.push(event);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopAttach));
      expect(attached.find((event) => event.type === "snapshot")).toMatchObject({
        snapshot: { status: "exited", exitCode: 7 },
      });
    }),
  );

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

  it.effect("supports multiple terminals per thread independently", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput({ terminalId: "default" }));
      yield* manager.open(openInput({ terminalId: "term-2" }));

      const first = ptyAdapter.processes[0];
      const second = ptyAdapter.processes[1];
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      if (!first || !second) return;

      yield* manager.write({ threadId: "thread-1", terminalId: "default", data: "pwd\n" });
      yield* manager.write({ threadId: "thread-1", terminalId: "term-2", data: "ls\n" });
      yield* manager.write({
        threadId: "thread-1",
        terminalId: "term-2",
        data: "\x1b[M \x80(",
        binary: true,
      });

      expect(first.writes).toEqual(["pwd\n"]);
      expect(second.writes).toEqual(["ls\n", Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0x80, 0x28])]);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
    }),
  );

  it.effect(
    "closes idle shells and opted-in actions on settlement without stopping other commands",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 100, ppid: 9000, name: "zsh" },
            { pid: 9001, ppid: 1, name: "zsh" },
            { pid: 200, ppid: 9001, name: "node" },
            { pid: 9002, ppid: 1, name: "zsh" },
            { pid: 300, ppid: 9002, name: "zsh" },
            { pid: 301, ppid: 300, name: "sleep" },
            { pid: 9003, ppid: 1, name: "zsh" },
            { pid: 9004, ppid: 1, name: "zsh" },
            { pid: 400, ppid: 9004, name: "node" },
          ]),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput({ terminalId: "idle" }));
        yield* manager.open(openInput({ terminalId: "dev-server" }));
        yield* manager.open(openInput({ terminalId: "subshell" }));
        yield* manager.open(openInput({ threadId: "thread-2", stopOnSettle: true }));
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: true }));

        yield* manager.closeIdle({ threadId: "thread-1" });

        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          false,
        ]);
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: false }));
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes[4]?.killed).toBe(false);
        yield* manager.open(openInput({ terminalId: "managed-dev", stopOnSettle: true }));
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([
          true,
          false,
          false,
          false,
          true,
        ]);
      }),
  );

  it.effect("reports whether any terminal session for a thread has an active subprocess", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager(5, {
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "zsh" },
          { pid: 100, ppid: 9000, name: "zsh" },
          { pid: 9001, ppid: 1, name: "zsh" },
          { pid: 200, ppid: 9001, name: "node" },
          { pid: 9002, ppid: 1, name: "zsh" },
          { pid: 300, ppid: 9002, name: "node" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput({ terminalId: "idle", threadId: "thread-idle" }));
      yield* manager.open(openInput({ terminalId: "dev-server", threadId: "thread-active" }));
      yield* manager.open(
        openInput({ terminalId: "managed-dev", threadId: "thread-managed", stopOnSettle: true }),
      );

      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-none" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-managed" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-idle" })).toBe(false);
      expect(yield* manager.hasActiveSubprocess({ threadId: "thread-active" })).toBe(true);
    }),
  );

  it.effect.each([true, false])(
    "attaching with stopOnSettle %s overrides the open value",
    (stopOnSettle) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager(5, {
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 100, ppid: 9000, name: "node" },
          ]),
        }).pipe(Effect.provide(layerWithHostPlatform("linux")));
        yield* manager.open(openInput({ stopOnSettle: !stopOnSettle }));
        const stop = yield* manager.attachStream(openInput({ stopOnSettle }), () => Effect.void);
        yield* Effect.addFinalizer(() => Effect.sync(stop));

        expect(yield* manager.hasActiveSubprocess({ threadId: "thread-1" })).toBe(!stopOnSettle);
        yield* manager.closeOnSettle({ threadId: "thread-1" });
        expect(ptyAdapter.processes[0]?.killed).toBe(stopOnSettle);
      }),
  );

  it.effect("resuming an attachment preserves a later stop-on-settle opt-out", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        processTable: Effect.succeed([
          { pid: 9000, ppid: 1, name: "zsh" },
          { pid: 100, ppid: 9000, name: "node" },
        ]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const input = openInput({ stopOnSettle: true });
      const stop = yield* manager.attachStream(input, () => Effect.void);
      stop();

      yield* manager.open({ ...input, stopOnSettle: false });
      const stopResumed = yield* manager.attachStream(
        { ...input, resume: true },
        () => Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopResumed));

      yield* manager.closeOnSettle({ threadId: input.threadId });
      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect.each([
    ["linux", ["SIGHUP", "SIGTERM"]],
    ["win32", ["SIGTERM"]],
  ] as const)("closing a %s terminal hangs up the shell's jobs", ([platform, signals]) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5).pipe(
        Effect.provide(layerWithHostPlatform(platform)),
      );
      yield* manager.open(openInput());
      const shell = ptyAdapter.processes[0]!;
      const terminated = yield* Deferred.make<void>();
      shell.onKill = (signal) => {
        if (signal === "SIGTERM") Deferred.doneUnsafe(terminated, Effect.void);
      };

      yield* manager.close({ threadId: "thread-1" });
      yield* Deferred.await(terminated);

      expect(shell.killSignals).toEqual(signals);
      shell.emitExit({ exitCode: 0, signal: 0 });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a terminal whose shell was replaced by exec open on settlement", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => "/bin/bash",
        processTable: Effect.succeed([{ pid: 9000, ppid: 1, name: "node" }]),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      yield* manager.open(openInput());

      yield* manager.closeOnSettle({ threadId: "thread-1" });

      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect.each([
    { label: "idle prompt", platform: "linux", foregroundProcessGroup: 9000, killed: true },
    { label: "foreground job", platform: "linux", foregroundProcessGroup: 100, killed: false },
    {
      label: "unknown foreground group",
      platform: "linux",
      foregroundProcessGroup: null,
      killed: false,
    },
    { label: "idle prompt", platform: "darwin", foregroundProcessGroup: 9000, killed: true },
    { label: "foreground job", platform: "darwin", foregroundProcessGroup: 100, killed: false },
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

  it.effect.each([
    {
      label: "spaces included",
      processName: "Google Chrome",
      expectedLabel: "Google Chrome",
    },
    {
      label: "surrogate-safe truncation",
      processName: "a".repeat(127) + "😀tail",
      expectedLabel: "a".repeat(127),
    },
  ] as const)(
    "labels a running command by its process name ($label)",
    ({ processName, expectedLabel }) =>
      Effect.gen(function* () {
        const { manager } = yield* createManager(5, {
          subprocessPollIntervalMs: 1_000,
          processKillGraceMs: 0,
          processTable: Effect.succeed([
            { pid: 9000, ppid: 1, name: "zsh" },
            { pid: 200, ppid: 9000, name: processName },
          ]),
        }).pipe(Effect.provide(layerWithHostPlatform("darwin")));
        const label = yield* Deferred.make<string>();
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "activity"
            ? Deferred.succeed(label, event.label).pipe(Effect.asVoid)
            : Effect.void,
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        yield* manager.open(openInput());
        yield* TestClock.adjust("1 second");

        expect(yield* Deferred.await(label)).toBe(expectedLabel);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("backs off polling a steady command and still sees it exit within five seconds", () =>
    Effect.gen(function* () {
      const shell = { pid: 9000, ppid: 1, name: "zsh" };
      let table = [shell, { pid: 200, ppid: 9000, name: "node" }];
      let queries = 0;
      const { manager, ptyAdapter, getEvents } = yield* createManager(5, {
        subprocessPollIntervalMs: 1_000,
        processKillGraceMs: 0,
        processTable: Effect.sync(() => {
          queries += 1;
          return table;
        }),
      }).pipe(Effect.provide(layerWithHostPlatform("linux")));
      const activity = Effect.map(getEvents, (events) =>
        events.flatMap((event) =>
          event.type === "activity" ? [event.hasRunningSubprocess ? event.label : null] : [],
        ),
      );
      yield* manager.open(openInput());

      yield* TestClock.adjust("10 minutes");
      expect(yield* activity).toEqual(["node"]);
      expect(queries).toBeGreaterThanOrEqual(115);
      expect(queries).toBeLessThanOrEqual(125);

      table = [...table, { pid: 201, ppid: 200, name: "esbuild" }];
      ptyAdapter.processes[0]!.emitData("rebuilt\r\n");
      queries = 0;
      yield* TestClock.adjust("1 second");
      expect(queries).toBe(1);

      yield* TestClock.adjust("1 minute");
      table = [shell];
      yield* TestClock.adjust("5 seconds");
      expect(yield* activity).toEqual(["node", null]);
      yield* manager.close({ threadId: "thread-1" });
    }).pipe(Effect.provide(TestClock.layer())),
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
    createManager(5, { subprocessPollIntervalMs: 1_000, processKillGraceMs: 0 }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(layerWithHostPlatform(platform)),
    );

  it.effect.each(["linux", "win32"] as const)(
    "reports activity from a slow but successful %s process-table query",
    (platform) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const queries: Array<{ start: number; end?: number }> = [];
        const { manager, getEvents } = yield* createFallbackManager(
          platform,
          slowProcessTable(platform, "5 seconds", queries, [started]),
        );

        yield* manager.open(openInput());
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(started);
        yield* TestClock.adjust("5 seconds");

        expect(
          (yield* getEvents).some(
            (event) =>
              event.type === "activity" && event.hasRunningSubprocess && event.label === "node",
          ),
        ).toBe(true);
        yield* manager.close({ threadId: "thread-1" });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("idles at least as long as a slow process-table query took before the next", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const queries: Array<{ start: number; end?: number }> = [];
      const { manager } = yield* createFallbackManager(
        "linux",
        slowProcessTable("linux", "5 seconds", queries, [started]),
      );

      yield* manager.open(openInput());
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(started);
      yield* TestClock.adjust("5 seconds");
      yield* TestClock.adjust(Duration.millis(19_999));

      expect(queries).toHaveLength(1);
      yield* TestClock.adjust("1 millis");
      const [slow, next] = queries;
      expect(next?.start).toBe(slow!.end! + 20_000);
      yield* manager.close({ threadId: "thread-1" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("ends a hung process-table query and paces the retry", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const queries: Array<{ start: number; end?: number }> = [];
      const { manager } = yield* createFallbackManager(
        "win32",
        slowProcessTable("win32", "1 day", queries, [started]),
      );

      yield* manager.open(openInput());
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(started);
      yield* TestClock.adjust("2 minutes");
      yield* TestClock.adjust("2 minutes");

      const [hung, next] = queries;
      expect(hung!.end! - hung!.start).toBe(15_000);
      expect(next!.start - hung!.end!).toBe(60_000);
      yield* manager.close({ threadId: "thread-1" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    ["linux", 1_000],
    ["win32", 1_500],
  ] as const)(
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

  it.effect("keeps terminals that get input or output while closeIdle checks them", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      let duringCheck: (pid: number) => Effect.Effect<void> = () => Effect.void;
      const { manager } = yield* createManager(5, {
        ptyAdapter,
        subprocessPollIntervalMs: 60_000,
        subprocessInspector: (pid) =>
          duringCheck(pid).pipe(
            Effect.as({ hasRunningSubprocess: false, childCommand: null, processIds: [] }),
          ),
      });
      const outputSeen = yield* Deferred.make<void>();
      const unsubscribeOutput = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(outputSeen, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeOutput));
      yield* manager.open(openInput({ terminalId: "typed" }));
      yield* manager.open(openInput({ terminalId: "echoed" }));
      const [typed, echoed] = ptyAdapter.processes;
      duringCheck = (pid) =>
        pid === typed!.pid
          ? manager
              .write({ threadId: "thread-1", terminalId: "typed", data: "make build\r" })
              .pipe(Effect.orDie)
          : Effect.gen(function* () {
              echoed!.emitData("make build\r\n");
              yield* Deferred.await(outputSeen);
            }).pipe(Effect.orDie);

      yield* manager.closeIdle({ threadId: "thread-1" });

      expect(ptyAdapter.processes.map((process) => process.killed)).toEqual([false, false]);
    }),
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
        yield* TestClock.adjust("30 minutes");
        expiryWindow = true;
        yield* TestClock.adjust("2 minutes");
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

  it.effect("caps incrementally appended history without losing partial or empty lines", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(3);
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("line1\n");
      process.emitData("\n");
      process.emitData("line3");
      process.emitData("-continued\nline4");
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history).toBe("\nline3-continued\nline4");
    }),
  );

  it.effect("bounds persisted and attached history without truncating live output", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager(5, { historyByteLimit: 10 });
      const attachEvents = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const unsubscribe = yield* manager.attachStream(openInput(), (event) =>
        Ref.update(attachEvents, (events) => [...events, event]),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const writes = ["a".repeat(32), "😀\rEND"];
      const process = ptyAdapter.processes[0]!;
      for (const text of writes) process.emitData(text);
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe("aa😀\rEND");

      const reopened = yield* manager.open(openInput());
      const events = yield* Ref.get(attachEvents);
      expect(events.filter((event) => event.type === "output").map((event) => event.data)).toEqual(
        writes,
      );
      const snapshot = events.filter((event) => event.type === "snapshot").at(-1)?.snapshot;
      expect(snapshot?.history).toBe("aa😀\rEND");
      expect(snapshot?.sequence).toBe(reopened.sequence);
    }),
  );

  it.effect("clears a terminal that keeps printing while its history is saved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let printWhileSaving = Effect.void;
      const printing = FileSystem.FileSystem.of({
        ...fs,
        writeFileString: (filePath, data, options) =>
          printWhileSaving.pipe(Effect.andThen(fs.writeFileString(filePath, data, options))),
      });
      const { manager, ptyAdapter, getEvents } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, printing),
      );
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // Each save sees fresh output, so the history worker never goes idle.
      printWhileSaving = Effect.gen(function* () {
        const printed = yield* Deferred.make<void>();
        const unsubscribe = yield* manager.subscribe((event) =>
          event.type === "output" ? Deferred.succeed(printed, undefined) : Effect.void,
        );
        process.emitData("tick\n");
        yield* Deferred.await(printed);
        unsubscribe();
      });

      yield* manager.clear({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID });

      expect((yield* getEvents).map((event) => event.type)).toContain("cleared");
    }),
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

  it.effect("restores a log tail that starts inside a control sequence without its remainder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      for (const [persisted, restored] of [
        ["\u001b]0;x\u0007ABCD", "ABCD"],
        ["名\u001b]0;名\u0007ABCD", "ABCD"],
        ["\u001b]0;x\u0007\u001b[31mABCD", "ABCD"],
      ] as const) {
        const { manager, logsDir } = yield* createManager(5, { historyByteLimit: 8 });
        const path = yield* historyLogPath(logsDir);
        yield* fs.makeDirectory(logsDir, { recursive: true });
        yield* fs.writeFileString(path, persisted);
        expect((yield* manager.open(openInput())).history).toBe(restored);
        expect(yield* fs.readFileString(path)).toBe(restored);
      }
    }),
  );

  it.effect("persists small terminal updates without rewriting the retained history", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const writes = yield* Queue.unbounded<number>();
      const maxBytes = 64 * 1024;
      let logPath: string;
      const { manager, ptyAdapter, logsDir } = yield* createManager(5_000, {
        historyByteLimit: maxBytes,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (path, data, options) =>
            fs
              .writeFileString(path, data, options)
              .pipe(
                Effect.tap(() =>
                  path === logPath && data.length > 0
                    ? Queue.offer(writes, Buffer.byteLength(data))
                    : Effect.void,
                ),
              ),
        }),
      );
      logPath = yield* historyLogPath(logsDir);
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      process.emitData("a".repeat(maxBytes));
      let written = yield* Queue.take(writes);
      for (let index = 0; index < 16; index += 1) {
        process.emitData("b".repeat(1024));
        written += yield* Queue.take(writes);
      }
      expect(written).toBeLessThan(maxBytes * 2);
      const expected = "a".repeat(maxBytes - 16 * 1024) + "b".repeat(16 * 1024);
      const persisted = yield* fs.readFileString(logPath);
      expect(Buffer.byteLength(persisted)).toBe(maxBytes + 16 * 1024);
      for (const failure of [undefined, "write", "rename"] as const) {
        let failed = false;
        const fail = () => {
          failed = true;
          return Effect.fail(
            PlatformError.systemError({
              _tag: "Unknown",
              module: "FileSystem",
              method: failure === "write" ? "writeFileString" : "rename",
              cause: { code: "ENOSPC" },
            }),
          );
        };
        const recovered = yield* createManager(5_000, { historyByteLimit: maxBytes }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (file, data, options) =>
              failure === "write" && !failed && data === expected
                ? fs.writeFileString(file, "partial", options).pipe(Effect.andThen(fail))
                : fs.writeFileString(file, data, options),
            rename: (from, to) => (failure === "rename" && !failed ? fail() : fs.rename(from, to)),
          }),
        );
        const recoveredPath = yield* historyLogPath(recovered.logsDir);
        yield* fs.makeDirectory(recovered.logsDir, { recursive: true });
        yield* fs.writeFileString(recoveredPath, persisted);
        const snapshot = yield* recovered.manager.open(openInput());
        expect(snapshot.status).toBe("running");
        expect(snapshot.history).toBe(expected);
        expect(failed).toBe(failure !== undefined);
        expect(yield* fs.readFileString(recoveredPath)).toBe(
          failure === undefined ? expected : persisted,
        );
        expect(yield* fs.readDirectory(recovered.logsDir)).toHaveLength(1);
      }
      yield* manager.close({ threadId: "thread-1" });
      expect((yield* manager.open(openInput())).history).toBe(expected);
      expect(yield* fs.readFileString(logPath)).toBe(expected);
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

  it.effect("retains plain Unicode and control characters around a split query", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // Mojibake like "â€\u009d" (for ”) carries C1 code points that libghostty prints as text.
      const before = "café\t界🙂\u0007\u009c\u0085 â€\u009d Ð\u0090 \u009e\u009f\u009b6n";
      const after = "e\u0301\r\n";

      process.emitData(before);
      process.emitData("\u001b[5");
      process.emitData(`n${after}`);
      yield* manager.close({ threadId: "thread-1" });

      expect((yield* manager.open(openInput())).history).toBe(before + after);
    }),
  );

  it.effect("strips replayable CSI, DCS and OSC traffic while preserving setters", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("prompt ");
      process.emitData("\u001b[?2026$p\u001b[?2026;2$y\u001b[>q\u001b[?u\u001b[?31u");
      process.emitData("\u001b[=c\u001b[=0c\u001bZ");
      process.emitData("\u001bP$q m\u001b\\\u001bP1$r0m\u001b\\");
      process.emitData("\u001bP+q544e\u001b\\\u001bP1+r544e=1b\u001b\\");
      // BEL is DCS payload, not a terminator: only ST ends the string.
      process.emitData("\u001bP$qm\u0007hidden\u001b\\\u001bP+q544e\u0007hidden\u001b\\");
      process.emitData('\u001b[!p\u001b["p\u001b[4 q\u001b[u');
      process.emitData("\u001b]11;rgb:44/55/66\u0007\u001b]12;rgb:A/BC/def\u001b\\");
      process.emitData("\u001b]11;rgb:ffff/ffff/ffff\u0007\u001b]10;rgb:1/2/3\n;?\u0007");
      // Ghostty sets a colour beside a query, skips an LF, an empty field and a last index with no
      // colour in an OSC, and runs an OSC that CAN ends or that the next ESC cuts short.
      process.emitData("\u001b]4;1;red;2;?\u0007\u001b]0;t\u001b]\n4;1;?;;2;?;3\u0018\u001b]4;3;?");
      process.emitData("\u001b]0;x\u001b\u001b[?2026$p");
      // A long setter split across chunks is kept whole.
      process.emitData(`\u001b[${"0".repeat(5000)}`);
      process.emitData("31mX");
      process.emitData("done\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(
        reopened.history.startsWith(
          'prompt \u001b[!p\u001b["p\u001b[4 q\u001b[u' +
            "\u001b]11;rgb:44/55/66\u0007\u001b]12;rgb:A/BC/def\u001b\\" +
            "\u001b]4;1;red;2;?\u0007\u001b]0;t\u001b\\\u001b]4;3;?\u001b]0;x\u001b" +
            `\u001b[${"0".repeat(5000)}31mXdone\n`,
        ),
      ).toBe(true);
    }),
  );

  // Ghostty executes 0x00-0x0F inside a CSI and ignores DEL and 0x10-0x1F; none change the query.
  it.effect.each([
    { name: "NUL in DA", data: "A\u001b[0\u0000cB", history: "AB" },
    { name: "DEL in DA", data: "A\u001b[0\u007fcB", history: "AB" },
    { name: "NUL in DECRQM", data: "A\u001b[?2026\u0000$pB", history: "AB" },
    { name: "CR in DSR", data: "AB\u001b[5\rnC", history: "AB\rC" },
    { name: "DLE in DSR", data: "AB\u001b[5\u0010nC", history: "ABC" },
    // Ghostty reads non-ASCII there as UTF-8 bytes: it drops é and runs 0x80-0x9F as C1 controls.
    { name: "é in DA", data: "A\u001b[0écB", history: "AB" },
    { name: "DECID byte in a CSI", data: "A\u001b[嚠B", history: "A\ufffdB" },
    {
      name: "C1 DCS then C1 CSI in DSR",
      data: "A\u001b[\u0090\u009b6nB",
      history: "A\u001bP\u009cB",
    },
    { name: "ESC in DSR", data: "A\u001b[5\u001b[6nB", history: "AB" },
  ])(
    "strips a query with an embedded control but keeps what the terminal ran ($name)",
    ({ data, history }) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        ptyAdapter.processes[0]!.emitData(data);
        yield* manager.close({ threadId: "thread-1" });

        const reopened = yield* manager.open(openInput());
        const restored = reopened.history.replaceAll("\u0000", "");
        expect(restored.split("\u001b[?1049h")[0]).toBe(history);
      }),
  );

  // Ghostty aborts a CSI at a non-ASCII code point and prints it and what follows.
  it.effect("keeps a CSI interrupted by non-ASCII text in history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      ptyAdapter.processes[0]!.emitData("A\u001b[界nB");
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history.split("\u001b[?1049h")[0]).toBe("A\u001b[界nB");
    }),
  );

  it.effect.each([
    { name: "OSC", sequence: "\u001b]0;unfinished" },
    { name: "DCS", sequence: "\u001bPunfinished" },
    { name: "PM", sequence: "\u001b^unfinished" },
    { name: "APC", sequence: "\u001b_unfinished" },
    { name: "CSI", sequence: "\u001b[5" },
  ])("keeps output after a cancelled $name sequence in history", ({ sequence }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(10);
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // A new escape sequence also aborts one, as in xterm.js; keep it last so CAN cannot end it.
      for (const cancel of ["\u0018", "\u001a", "\u001b[0m"]) {
        process.emitData(sequence);
        process.emitData(cancel);
        process.emitData("next line\n");
        process.emitData(`${sequence}${cancel}next line\n`);
      }
      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      expect(reopened.history.match(/next line/g)).toHaveLength(6);
    }),
  );

  it.effect("handles CSI and DCS query sequences split across output chunks", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0];
      expect(process).toBeDefined();
      if (!process) return;

      process.emitData("before ");
      process.emitData("\u001b[?2026$");
      process.emitData("pafter ");
      process.emitData("\u001bP$q ");
      process.emitData("m\u001b");
      process.emitData("\\after ");
      process.emitData("\u001b[?3");
      process.emitData("1uafter ");
      process.emitData("\u001bP+q544e");
      process.emitData("\u001b\\after\n");

      yield* manager.close({ threadId: "thread-1" });

      const reopened = yield* manager.open(openInput());
      assert.equal(reopened.history, "before after after after after\n");
    }),
  );

  it.effect("keeps a decoded U+009C inside a stripped OSC query out of history", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      // libghostty receives UTF-8 (c2 9c), which is OSC payload; only ESC \ ends this string.
      process.emitData("A\u001b]11;?\u009cHIDDEN\u001b\\B\n");
      // A DCS string does end at U+009C there, so the text after it stays visible.
      process.emitData("C\u001bP$qm\u009cSHOWN\u001b\\D\n");
      yield* manager.close({ threadId: "thread-1" });

      expect((yield* manager.open(openInput())).history).toMatch(/^AB\nCSHOWN\u001b\\D\n/);
    }),
  );

  it.effect("starts a snapshot inside the sequence the terminal has not finished", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const outputs = yield* Queue.unbounded<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" ? Queue.offer(outputs, undefined).pipe(Effect.asVoid) : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const historyAfter = Effect.fnUntraced(function* (data: string) {
        process.emitData(data);
        yield* Queue.take(outputs);
        return (yield* manager.open(openInput())).history;
      });

      expect(yield* historyAfter("A\u001b]0;ti")).toBe("A\u001b]0;ti");
      // A long string would push history out of the client's budget, so its payload is left out.
      expect(yield* historyAfter("x".repeat(4_096))).toBe("A\u001b]");
      // Past the limit only the introducer is left to replay.
      expect(yield* historyAfter("x".repeat(DEFAULT_MAX_TERMINAL_BUFFER_BYTES))).toBe(
        "A\u001b\\\u001b]",
      );
      expect(yield* historyAfter("\u0007B")).toBe("A\u001b\\B");

      // Saved history has no live output to finish the sequence.
      process.emitData("\u001b]0;open");
      yield* Queue.take(outputs);
      yield* manager.close({ threadId: "thread-1" });
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe("A\u001b\\B");
    }),
  );

  it.effect.each([
    { name: "NUL padding", body: "31" + "\u0000".repeat(4_096) + "\r", replay: "31\r" },
    { name: "DEL padding", body: "31" + "\u007f".repeat(4_096) + "\r", replay: "31\r" },
    { name: "non-ASCII padding", body: "31" + "é".repeat(4_096) + "\r", replay: "31\r" },
    { name: "over-budget parameters", body: "1".repeat(5_000) + "\r", replay: "\r" },
    {
      name: "parameters filling the budget",
      body: "1".repeat(4_094) + "\r",
      replay: "1".repeat(4_094),
    },
    { name: "repeated carriage returns", body: "31" + "\r".repeat(4_094), replay: "31\r" },
    {
      name: "over-budget line feeds",
      body: "31" + "\n".repeat(4_094),
      replay: "31" + "\n".repeat(4_092),
    },
  ])("replays an unfinished CSI with $name on attach", ({ body, replay }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      const live = yield* Stream.toPull(manager.attachOutputStream(input, "live"));
      yield* live;
      const process = ptyAdapter.processes[0]!;
      process.emitData("prompt\u001b[" + body);
      yield* live;

      const joining = yield* Stream.toPull(manager.attachOutputStream(input, "joining"));
      const [event] = yield* joining;
      if (event?.type !== "snapshot") throw new Error("Expected a terminal snapshot");
      process.emitData("mX");
      const [output] = yield* joining;
      if (output?.type !== "output") throw new Error("Expected live terminal output");

      expect(event.snapshot.history + output.data).toBe("prompt\u001b[" + replay + "mX");
    }),
  );

  it.effect("preserves large chunked OSC 52 and DCS strings across reopen", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const outputSeen = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === "done\n"
          ? Deferred.succeed(outputSeen, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const sequences = [
        { prefix: `\u001b]52;c;${"YWJj".repeat(16_384)}\u001b`, terminator: "\\" },
        { prefix: `\u001bPq${"?".repeat(65_536)}`, terminator: "\u001b\\" },
      ];
      const stripped = "\u001b]11;?\u0007\u001bP$q m\u001b\\";
      const preserved = "\u001b[31m\u001b]52;c;YWJj\u0007";
      const expected =
        sequences.map(({ prefix, terminator }) => prefix + terminator + preserved).join("") +
        "done\n";

      // Counts reads of strings larger than one emitted chunk, so rescanning the
      // pending prefix on every chunk shows up as quadratic work.
      const charCodeAt = String.prototype.charCodeAt;
      let largeStringReads = 0;
      yield* Effect.gen(function* () {
        // eslint-disable-next-line no-extend-native -- Count reads without retaining millions of spy call records.
        String.prototype.charCodeAt = function (this: string, index: number) {
          if (this.length > 4_096) largeStringReads += 1;
          return charCodeAt.call(this, index);
        };
        for (const { prefix, terminator } of sequences) {
          for (let offset = 0; offset < prefix.length; offset += 4_096) {
            process.emitData(prefix.slice(offset, offset + 4_096));
          }
          process.emitData(terminator + stripped + preserved);
        }
        process.emitData("done\n");
        yield* Deferred.await(outputSeen);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            // eslint-disable-next-line no-extend-native -- Restore the counting hook even when the test fails.
            String.prototype.charCodeAt = charCodeAt;
          }),
        ),
      );
      yield* manager.close({ threadId: "thread-1" });

      expect(largeStringReads).toBeLessThan(2 * expected.length);
      expect(yield* readFileString(yield* historyLogPath(logsDir))).toBe(expected);
      expect((yield* manager.open(openInput())).history.startsWith(expected)).toBe(true);
    }),
  );

  it.effect(
    "preserves chunk-split ESC sequences with intermediate bytes without leaking final bytes",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        yield* manager.open(openInput());
        const process = ptyAdapter.processes[0];
        expect(process).toBeDefined();
        if (!process) return;

        process.emitData("before ");
        process.emitData("\u001b(");
        process.emitData("Bafter\n");

        yield* manager.close({ threadId: "thread-1" });

        const reopened = yield* manager.open(openInput());
        expect(reopened.history.startsWith("before \u001b(Bafter\n")).toBe(true);
      }),
  );

  it.effect.each([
    {
      label: "subagent",
      threadId:
        "thread:provider:claudeAgent:native-thread:provider-thread%3Aprovider%3AclaudeAgent%3Anative-thread%3Apending%253Arun%253Athread%253A9175fb53-52d7-4d4d-9be7-25a76cf84b91%253Aordinal%253A7%3Aad899ae84c7a131b0",
    },
    // Also too long for the legacy `<sanitized id>.log` lookup.
    { label: "300-character", threadId: "x".repeat(300) },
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

  // Case-insensitive filesystems resolve "Terminal_YQ.log" to thread "a"'s "terminal_YQ.log",
  // so the mixed-case file stands in for that alias on case-sensitive hosts.
  it.effect.each(["terminal_", "Terminal_"])(
    "never resolves a %s legacy history name to another thread's history file",
    (prefix) =>
      Effect.gen(function* () {
        const { manager, logsDir } = yield* createManager();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const threadId = `${prefix}${Base64Url.encode("a")}`;
        const otherThreadPath = path.join(logsDir, `${threadId}.log`);
        yield* fs.makeDirectory(logsDir, { recursive: true });
        yield* fs.writeFileString(otherThreadPath, "thread a\n");

        expect((yield* manager.open(openInput({ threadId }))).history).toBe("");
        yield* manager.close({ threadId, terminalId: DEFAULT_TERMINAL_ID, deleteHistory: true });
        yield* manager.close({ threadId, deleteHistory: true });

        expect(yield* fs.readFileString(otherThreadPath)).toBe("thread a\n");
      }),
  );

  it.effect("keeps reading and deleting history at an encoded path that already fit", () =>
    Effect.gen(function* () {
      const threadId = "x".repeat(48);
      const { manager, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      const logPath = yield* historyLogPath(logsDir, threadId);
      yield* fs.makeDirectory(logsDir, { recursive: true });
      yield* fs.writeFileString(logPath, "before upgrade\n");

      expect((yield* manager.open(openInput({ threadId }))).history).toBe("before upgrade\n");
      // A long terminal id pushes only this terminal's name past the limit, so the thread's
      // history is split across both forms and deleting the thread must remove both.
      yield* manager.open(openInput({ threadId, terminalId: "t".repeat(128) }));

      yield* manager.close({ threadId, deleteHistory: true });
      expect(yield* fs.exists(logPath)).toBe(false);
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect.each([
    {
      label: "delegated setup",
      threadId:
        "thread:delegated-task:command%3Amcp%3A00000000-0000-4000-8000-000000000000%3Adelegate-task%3Aexample-r4-workspace-prepare-engine3",
      terminalId: "setup-setup-worktree-2",
    },
    { label: "long thread", threadId: "t".repeat(400), terminalId: DEFAULT_TERMINAL_ID },
    { label: "Unicode thread", threadId: "项目😀".repeat(60), terminalId: "setup" },
    { label: "long terminal", threadId: "short", terminalId: "t".repeat(128) },
    { label: "142-byte boundary", threadId: "t".repeat(48), terminalId: "s".repeat(48) },
    { label: "144-byte boundary", threadId: "t".repeat(49), terminalId: "s".repeat(48) },
  ])("persists $label history with a 143-byte filename limit", ({ threadId, terminalId }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const check = (filePath: string) =>
        Buffer.byteLength(path.basename(filePath)) <= 143
          ? Effect.void
          : Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "access",
                pathOrDescriptor: filePath,
                cause: { code: "ENAMETOOLONG" },
              }),
            );
      const limited = FileSystem.FileSystem.of({
        ...fs,
        exists: (filePath) => Effect.andThen(check(filePath), fs.exists(filePath)),
        open: (filePath, options) => Effect.andThen(check(filePath), fs.open(filePath, options)),
        writeFileString: (filePath, data, options) =>
          Effect.andThen(check(filePath), fs.writeFileString(filePath, data, options)),
        remove: (filePath, options) =>
          Effect.andThen(check(filePath), fs.remove(filePath, options)),
      });
      const { manager, ptyAdapter, logsDir } = yield* createManager().pipe(
        Effect.provideService(FileSystem.FileSystem, limited),
      );
      yield* manager.open(openInput({ threadId, terminalId }));
      ptyAdapter.processes[0]!.emitData("setup output\n");
      yield* manager.close({ threadId, terminalId });
      const names = yield* fs.readDirectory(logsDir);
      expect(names).toHaveLength(1);
      expect(Buffer.byteLength(names[0]!)).toBeLessThanOrEqual(143);
      expect((yield* manager.open(openInput({ threadId, terminalId }))).history).toBe(
        "setup output\n",
      );
      const otherThread = `${threadId}-other`;
      expect((yield* manager.open(openInput({ threadId: otherThread, terminalId }))).history).toBe(
        "",
      );
      ptyAdapter.processes[2]!.emitData("other output\n");
      yield* manager.close({ threadId: otherThread, terminalId });
      expect(yield* fs.readDirectory(logsDir)).toHaveLength(2);
      yield* manager.close({ threadId, terminalId, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toHaveLength(1);
      yield* manager.close({ threadId: otherThread, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect.each([
    { source: "encoded", terminalId: DEFAULT_TERMINAL_ID },
    { source: "encoded", terminalId: "setup-setup-worktree-2" },
    { source: "sanitized", terminalId: DEFAULT_TERMINAL_ID },
  ])("migrates oversized $source history for $terminalId", ({ source, terminalId }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { manager, logsDir } = yield* createManager();
      const threadId = "m".repeat(100);
      const oldPath =
        source === "encoded"
          ? path.join(
              logsDir,
              `terminal_${Base64Url.encode(threadId)}${terminalId === DEFAULT_TERMINAL_ID ? "" : `_${Base64Url.encode(terminalId)}`}.log`,
            )
          : path.join(logsDir, `${threadId}.log`);
      yield* fs.writeFileString(oldPath, "old output\n");
      expect((yield* manager.open(openInput({ threadId, terminalId }))).history).toBe(
        "old output\n",
      );
      const names = yield* fs.readDirectory(logsDir);
      expect(names).toHaveLength(1);
      expect(Buffer.byteLength(names[0]!)).toBeLessThanOrEqual(143);
      expect(yield* fs.exists(oldPath)).toBe(false);
      expect(yield* fs.readFileString(path.join(logsDir, names[0]!))).toBe("old output\n");
      yield* manager.close({ threadId, terminalId, deleteHistory: true });
      expect(yield* fs.readDirectory(logsDir)).toEqual([]);
    }),
  );

  it.effect.each(["terminal", "thread"] as const)(
    "deletes compact and older encoded history when closing a %s",
    (scope) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { manager, logsDir } = yield* createManager();
        const threadId = "d".repeat(100);
        const terminalId = "setup-setup-worktree-2";
        yield* manager.open(openInput({ threadId, terminalId }));
        yield* manager.close({ threadId, terminalId });
        const oldPath = path.join(
          logsDir,
          `terminal_${Base64Url.encode(threadId)}_${Base64Url.encode(terminalId)}.log`,
        );
        yield* fs.writeFileString(oldPath, "stale copy\n");
        yield* fs.writeFileString(path.join(logsDir, "unrelated.log"), "keep\n");
        if (scope === "terminal") {
          yield* manager.close({ threadId, terminalId, deleteHistory: true });
        } else {
          yield* manager.close({ threadId, deleteHistory: true });
        }
        expect(yield* fs.readDirectory(logsDir)).toEqual(["unrelated.log"]);
      }),
  );

  it.effect("prefers bounded history over a stale encoded copy", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, logsDir } = yield* createManager();
      const fs = yield* FileSystem.FileSystem;
      const threadId = "p".repeat(100);
      yield* manager.open(openInput({ threadId }));
      ptyAdapter.processes[0]!.emitData("current\n");
      yield* manager.close({ threadId });
      const oldPath = yield* historyLogPath(logsDir, threadId);
      yield* fs.writeFileString(oldPath, "stale\n");

      expect((yield* manager.open(openInput({ threadId }))).history).toBe("current\n");
      yield* manager.close({ threadId, terminalId: DEFAULT_TERMINAL_ID, deleteHistory: true });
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

  it.effect("migrates legacy transcript filenames to terminal-scoped history path on open", () =>
    Effect.gen(function* () {
      const { manager, logsDir } = yield* createManager();
      const path = yield* Path.Path;
      const legacyPath = path.join(logsDir, "thread-1.log");
      const nextPath = yield* historyLogPath(logsDir);
      yield* writeFileString(legacyPath, "legacy-line\n");

      const snapshot = yield* manager.open(openInput());

      assert.equal(snapshot.history, "legacy-line\n");
      expect(yield* pathExists(nextPath)).toBe(true);
      expect(yield* readFileString(nextPath)).toBe("legacy-line\n");
      expect(yield* pathExists(legacyPath)).toBe(false);
    }),
  );

  it.effect("keeps a startup failure in the snapshot every later attachment receives", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
      const startupFailure = {
        type: "snapshot",
        snapshot: {
          status: "error",
          error: expect.stringContaining("Failed to spawn PTY process"),
        },
      };
      const record = (events: TerminalAttachStreamEvent[]) => (event: TerminalAttachStreamEvent) =>
        Effect.sync(() => events.push(event));

      const creating: TerminalAttachStreamEvent[] = [];
      (yield* manager.attachStream(openInput(), record(creating)))();
      const resumed: TerminalAttachStreamEvent[] = [];
      (yield* manager.attachStream({ ...openInput(), resume: true }, record(resumed)))();
      const observed: TerminalAttachStreamEvent[] = [];
      (yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        record(observed),
      ))();
      expect([creating, resumed, observed]).toMatchObject([
        [startupFailure],
        [startupFailure],
        [startupFailure],
      ]);

      const restarted = yield* manager.open(openInput());
      expect(restarted.status).toBe("running");
      expect(restarted).not.toHaveProperty("error");
    }),
  );

  it.effect("retries with fallback shells when preferred shell spawn fails", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const missingShell =
        platform === "win32" ? "C:\\definitely\\missing-shell.exe" : "/definitely/missing-shell -l";
      const { manager, ptyAdapter } = yield* createManager(5, {
        shellResolver: () => missingShell,
      });
      ptyAdapter.spawnFailures.push(new Error("posix_spawnp failed."));

      const snapshot = yield* manager.open(openInput());

      assert.equal(snapshot.status, "running");
      expect(ptyAdapter.spawnInputs.length).toBeGreaterThanOrEqual(2);
      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(
        platform === "win32" ? missingShell : "/definitely/missing-shell",
      );

      if (platform === "win32") {
        expect(
          ptyAdapter.spawnInputs.some(
            (input) =>
              input.shell === "pwsh.exe" ||
              input.shell === "powershell.exe" ||
              input.shell === "cmd.exe",
          ),
        ).toBe(true);
      } else {
        expect(
          ptyAdapter.spawnInputs
            .slice(1)
            .some((input) => input.shell !== "/definitely/missing-shell"),
        ).toBe(true);
      }
    }),
  );

  it.effect("starts an existing $SHELL whose path contains spaces before a dash", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-shell-path-" });
      const bin = join(root, "Jane -Doe Smith", ".local", "bin");
      yield* fs.makeDirectory(bin, { recursive: true });
      yield* fs.writeFileString(join(bin, "fish"), "");
      // Temp dirs are not POSIX-absolute on Windows, so stat maps a fixed POSIX prefix onto them.
      const fixtureFs = FileSystem.FileSystem.of({
        ...fs,
        stat: (filePath) =>
          fs.stat(
            filePath.startsWith("/shell-fixture/")
              ? join(root, filePath.slice("/shell-fixture/".length))
              : filePath,
          ),
      });
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { SHELL: "/shell-fixture/Jane -Doe Smith/.local/bin/fish -l" },
      }).pipe(
        Effect.provide(layerWithHostPlatform("darwin")),
        Effect.provideService(FileSystem.FileSystem, fixtureFs),
      );

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual([
        "/shell-fixture/Jane -Doe Smith/.local/bin/fish",
      ]);
    }),
  );

  it.effect("keeps missing or quoted $SHELL paths that contain spaces", () =>
    Effect.gen(function* () {
      for (const [shell, expected] of [
        ["/Users/Jane Doe/.local/bin/fish", "/Users/Jane Doe/.local/bin/fish"],
        ['"/opt/my -shell/fish" -l', "/opt/my -shell/fish"],
      ]) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          env: { SHELL: shell },
        }).pipe(Effect.provide(layerWithHostPlatform("darwin")));

        yield* manager.open(openInput());

        expect(
          ptyAdapter.spawnInputs.map((input) => input.shell),
          shell,
        ).toEqual([expected]);
      }
    }),
  );

  it.effect(
    "writes completion syntax for the fallback shell instead of the configured fish shell",
    () =>
      Effect.gen(function* () {
        const env = { SHELL: "/missing/fish" };
        const { manager, ptyAdapter, baseDir } = yield* createManager(5, { env }).pipe(
          Effect.provide(layerWithHostPlatform("linux")),
        );
        ptyAdapter.spawnFailures.push(new Error("spawn fish ENOENT"));
        const written = yield* Deferred.make<void>();
        const terminals = TerminalManager.TerminalManager.of({
          ...manager,
          write: (input) =>
            manager.write(input).pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
        });
        const runner = yield* ProjectSetupScriptRunner.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(TerminalManager.TerminalManager, terminals),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: () => Effect.succeed(null),
              }),
              ServerSettings.layerTest(),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(HostProcess.Environment, env),
            ),
          ),
        );
        yield* runner.runForThread({
          threadId: "thread-setup-fallback",
          worktreePath: baseDir,
          project: {
            id: ProjectId.make("project-setup-fallback"),
            workspaceRoot: baseDir,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo setup-ready",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
          },
          observeCompletion: {},
        });
        const process = ptyAdapter.processes[0]!;
        process.emitData("\x1b[?2004h");
        yield* Deferred.await(written);
        const command = process.writes[0]!;
        expect(command).toContain('"$?"');
      }),
  );

  it.effect.each([
    { platform: "win32", shell: String.raw`C:\Program Files\Git\bin\bash.exe` },
    { platform: "linux", shell: "/opt/custom shell/bin/bash" },
  ] as const)("prefers the configured terminal shell on $platform: $shell", ({ platform, shell }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_TERMINAL_SHELL: ` ${shell} `, SHELL: "/bin/zsh" },
      }).pipe(Effect.provide(layerWithHostPlatform(platform)));

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs[0]?.shell).toBe(shell);
    }),
  );

  it.effect("lets script terminals keep the default shell without changing other terminals", () =>
    Effect.gen(function* () {
      const gitBash = String.raw`C:\Program Files\Git\bin\bash.exe`;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_TERMINAL_SHELL: gitBash },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));

      yield* manager.open(openInput({ env: { T3CODE_TERMINAL_SHELL: "" } }));
      yield* manager.open(openInput({ terminalId: "interactive" }));

      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual(["pwsh.exe", gitBash]);
    }),
  );

  // POSIX exec failures are asynchronous in node-pty; ConPTY has a separate readiness protocol.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "resolves configured shells and falls back from invalid paths with the real PTY adapter",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-real-shell-" });
        const nonExecutable = path.join(baseDir, "not-executable");
        yield* fs.writeFileString(nonExecutable, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(nonExecutable, 0o644);
        const ptyAdapter = yield* PtyAdapter.PtyAdapter.pipe(Effect.provide(NodePtyAdapter.layer));
        const toolsDir = path.join(baseDir, "tools");
        const customShell = path.join(toolsDir, "custom-shell");
        yield* fs.makeDirectory(toolsDir);
        yield* fs.writeFileString(customShell, "#!/bin/sh\nexec /bin/sh\n");
        yield* fs.chmod(customShell, 0o755);
        const spacedDir = path.join(baseDir, "shells ");
        const spacedShell = path.join(spacedDir, "custom-shell");
        yield* fs.makeDirectory(spacedDir);
        yield* fs.writeFileString(spacedShell, "#!/bin/sh\nexec /bin/sh\n");
        yield* fs.chmod(spacedShell, 0o755);
        for (const { shell, searchPath, cwd, expectedShell } of [
          { shell: path.join(baseDir, "missing"), searchPath: "/bin", expectedShell: "/bin/sh" },
          { shell: nonExecutable, searchPath: "/bin", expectedShell: "/bin/sh" },
          { shell: "custom-shell", searchPath: "./tools", expectedShell: customShell },
          { shell: "custom-shell", searchPath: toolsDir, expectedShell: customShell },
          { shell: "custom-shell", searchPath: '"./tools"', expectedShell: customShell },
          { shell: "custom-shell", searchPath: ":/bin", cwd: toolsDir, expectedShell: customShell },
          { shell: "custom-shell", searchPath: `${spacedDir}:/bin`, expectedShell: spacedShell },
        ] as ReadonlyArray<{
          shell: string;
          searchPath: string;
          cwd?: string;
          expectedShell: string;
        }>) {
          const spawnedShells: string[] = [];
          const manager = yield* TerminalManager.makeWithOptions({
            logsDir: path.join(baseDir, "logs"),
            ptyAdapter: {
              spawn: (input) => {
                spawnedShells.push(input.shell);
                return ptyAdapter.spawn(input);
              },
            },
            shellResolver: () => "/bin/sh",
            env: { ...process.env, T3CODE_TERMINAL_SHELL: shell, PATH: searchPath },
          });
          const snapshot = yield* manager.open(openInput({ cwd: cwd ?? baseDir }));
          expect(spawnedShells).toEqual([expectedShell]);
          expect(snapshot.status).toBe("running");
          yield* manager.close({ threadId: "thread-1" });
        }
      }),
  );

  it.effect("preserves Windows Path casing when appending managed ACP binaries", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-terminal-acp-path-",
      });
      const installBin = path.join(
        cacheDir,
        "tools",
        "example-agent",
        "1.2.3",
        "windows-x86_64",
        "bin",
      );
      yield* fileSystem.makeDirectory(installBin, { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cacheDir, "acp-registry"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(cacheDir, "acp-registry", "registry.json"),
        encodeUnknownJson({
          version: "1.0.0",
          agents: [
            {
              id: "example-agent",
              name: "Example Agent",
              version: "1.2.3",
              description: "ACP Registry test agent",
              distribution: {
                binary: {
                  "windows-x86_64": {
                    archive: "https://registry.test/example-agent.zip",
                    cmd: "bin/example-agent.exe",
                  },
                },
              },
            },
          ],
        }),
      );
      const { manager, ptyAdapter } = yield* createManager(5, {
        managedBinaryCacheDir: cacheDir,
        managedBinaryToolsDir: path.join(cacheDir, "tools"),
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          Path: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(
        Effect.provide(
          Layer.merge(
            layerWithHostPlatform("win32"),
            Layer.succeed(HostProcess.Architecture, "x64"),
          ),
        ),
      );

      yield* manager.open(openInput());

      const spawnEnv = ptyAdapter.spawnInputs[0]?.env;
      expect(spawnEnv?.PATH).toBeUndefined();
      expect(spawnEnv?.Path).toBe(`C:\\Windows\\System32;${installBin}`);
    }),
  );

  it.effect("falls back to built-in PowerShell by absolute path on Windows", () =>
    Effect.gen(function* () {
      const ptyAdapter = new FakePtyAdapter();
      const { manager } = yield* createManager(5, {
        ptyAdapter,
        env: {
          T3CODE_TERMINAL_SHELL: "C:\\missing\\custom-shell.exe",
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          PATH: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
        },
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      ptyAdapter.spawnFailures.push(
        new Error("spawn custom-shell.exe ENOENT"),
        new Error("spawn pwsh.exe ENOENT"),
      );

      yield* manager.open(openInput());

      expect(ptyAdapter.spawnInputs.map((input) => input.shell)).toEqual([
        "C:\\missing\\custom-shell.exe",
        "pwsh.exe",
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ]);
      expect(ptyAdapter.spawnInputs[1]?.args).toEqual(POWERSHELL_ARGS);
      expect(ptyAdapter.spawnInputs[2]?.args).toEqual(POWERSHELL_ARGS);
    }),
  );

  it.effect("closes an idle cmd fallback before rejecting its completion wrapper", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, baseDir } = yield* createManager(5, {
        env: { SystemRoot: "C:\\Windows" },
        subprocessInspector: () =>
          Effect.succeed({
            hasRunningSubprocess: false,
            childCommand: null,
            processIds: [],
          }),
      }).pipe(Effect.provide(layerWithHostPlatform("win32")));
      ptyAdapter.spawnFailures.push(
        new Error("spawn pwsh ENOENT"),
        new Error("spawn WindowsPowerShell ENOENT"),
        new Error("spawn powershell ENOENT"),
      );
      const runner = yield* ProjectSetupScriptRunner.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(TerminalManager.TerminalManager, manager),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(null),
            }),
            ServerSettings.layerTest(),
          ),
        ),
      );
      const error = yield* runner
        .runForThread({
          threadId: "thread-cmd-fallback",
          worktreePath: baseDir,
          project: {
            id: ProjectId.make("project-cmd-fallback"),
            workspaceRoot: baseDir,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo setup-ready",
                icon: "play",
                runOnWorktreeCreate: true,
              },
            ],
          },
          observeCompletion: {},
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("ProjectSetupScriptUnsupportedShellError");
      expect(ptyAdapter.spawnInputs.at(-1)?.shell).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(ptyAdapter.processes[0]?.writes).toEqual([]);
      expect(ptyAdapter.processes[0]?.killed).toBe(true);
    }),
  );

  it.effect("turns off fish terminal queries unless the user chose query-term", () =>
    Effect.gen(function* () {
      for (const [platform, env, runtimeEnv, expected] of [
        ["linux", {}, {}, { fish_features: "no-query-term" }],
        [
          "linux",
          { fish_features: "qmark-noglob" },
          {},
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "linux",
          { fish_features: "qmark-noglob,query-term" },
          {},
          { fish_features: "qmark-noglob,query-term" },
        ],
        [
          "linux",
          { fish_features: "qmark-noglob,no-query-term" },
          {},
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "linux",
          { fish_features: "query-term" },
          { fish_features: "qmark-noglob" },
          { fish_features: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "qmark-noglob" },
          {},
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { Fish_Features: "qmark-noglob,query-term" },
          {},
          { Fish_Features: "qmark-noglob,query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
          {},
          { FISH_FEATURES: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { Fish_Features: "query-term" },
          { fish_features: "qmark-noglob" },
          { Fish_Features: "qmark-noglob,no-query-term" },
        ],
        [
          "win32",
          { FISH_FEATURES: "no-query-term" },
          { fish_features: "qmark-noglob,query-term" },
          { FISH_FEATURES: "qmark-noglob,query-term" },
        ],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          env,
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput({ env: runtimeEnv }));
        const fishFeatures = Object.fromEntries(
          Object.entries(ptyAdapter.spawnInputs[0]!.env).filter(
            ([key]) => key.toLowerCase() === "fish_features",
          ),
        );
        expect.soft(fishFeatures, JSON.stringify({ platform, env, runtimeEnv })).toEqual(expected);
      }
    }),
  );

  it.effect.each([
    {
      platform: "linux",
      parentEnv: { TERM_PROGRAM: "Apple_Terminal", TERM_PROGRAM_VERSION: "455" },
      runtimeEnv: { TERM_PROGRAM: "", TERM_PROGRAM_VERSION: "custom-version" },
    },
    {
      platform: "win32",
      parentEnv: { term_program: "Apple_Terminal", Term_Program_Version: "455" },
      runtimeEnv: { Term_Program: "", term_program_version: "custom-version" },
    },
  ] as const)(
    "identifies as T3 Code unless the terminal env overrides it on $platform",
    ({ platform, parentEnv, runtimeEnv }) =>
      Effect.gen(function* () {
        const originalEnv = { ...parentEnv };
        const env = Object.freeze(parentEnv);
        const { manager, ptyAdapter } = yield* createManager(5, { env }).pipe(
          Effect.provide(layerWithHostPlatform(platform)),
        );

        yield* manager.open(openInput());
        yield* manager.open(openInput({ terminalId: "override", env: runtimeEnv }));

        expect(ptyAdapter.spawnInputs).toHaveLength(2);
        for (const [index, expected] of [
          { TERM_PROGRAM: "t3code", TERM_PROGRAM_VERSION: packageJson.version },
          { TERM_PROGRAM: "", TERM_PROGRAM_VERSION: "custom-version" },
        ].entries()) {
          const spawnEnv = ptyAdapter.spawnInputs[index]!.env;
          for (const [key, value] of Object.entries(expected)) {
            expect
              .soft(
                Object.entries(spawnEnv)
                  .filter(([candidate]) => candidate.toUpperCase() === key)
                  .map(([, entryValue]) => entryValue),
                `${index === 0 ? "default" : "override"} ${key}`,
              )
              .toEqual([value]);
          }
        }
        expect(env).toEqual(originalEnv);
      }),
  );

  it.effect("filters app runtime env variables from terminal sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          PORT: "5173",
          T3CODE_PORT: "3773",
          T3CODE_THREAD_ID: "server-thread",
          VITE_DEV_SERVER_URL: "http://localhost:5173",
          TEST_TERMINAL_KEEP: "keep-me",
          TMUX: "/tmp/tmux-1000/default,1234,0",
          TMUX_PANE: "%3",
          ZELLIJ_SESSION_NAME: "work",
          ZELLIJ_CONFIG_DIR: "/home/user/.config/zellij",
        },
      });
      yield* manager.open(openInput());
      yield* manager.open(
        openInput({
          terminalId: "explicit",
          env: { TMUX_PANE: "%9", T3CODE_THREAD_ID: "client-thread" },
        }),
      );
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.env.PORT).toBeUndefined();
      expect(spawnInput.env.T3CODE_PORT).toBeUndefined();
      expect(spawnInput.env.T3CODE_THREAD_ID).toBe("thread-1");
      expect(ptyAdapter.spawnInputs[1]?.env.T3CODE_THREAD_ID).toBe("thread-1");
      expect(spawnInput.env.VITE_DEV_SERVER_URL).toBeUndefined();
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
      expect(spawnInput.env.TMUX).toBeUndefined();
      expect(spawnInput.env.TMUX_PANE).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_SESSION_NAME).toBeUndefined();
      expect(spawnInput.env.ZELLIJ_CONFIG_DIR).toBe("/home/user/.config/zellij");
      expect(ptyAdapter.spawnInputs[1]?.env.TMUX_PANE).toBe("%9");
    }),
  );

  it.effect("strips AppImage runtime env from terminal sessions", () =>
    Effect.gen(function* () {
      const appDir = "/tmp/.mount_T3Codeabc123";
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: {
          APPIMAGE: "/home/user/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/user/T3-Code.AppImage",
          OWD: "/home/user/project",
          PATH: `${appDir}/usr/bin:${appDir}:/usr/local/bin:/usr/bin:/bin`,
          LD_LIBRARY_PATH: `${appDir}/usr/lib:/home/user/.local/lib`,
          XDG_DATA_DIRS: `${appDir}/usr/share:/usr/local/share:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
          TEST_TERMINAL_KEEP: "keep-me",
        },
      });
      yield* manager.open(openInput());
      const spawnInput = ptyAdapter.spawnInputs[0];
      expect(spawnInput).toBeDefined();
      if (!spawnInput) return;

      expect(spawnInput.env.APPIMAGE).toBeUndefined();
      expect(spawnInput.env.APPDIR).toBeUndefined();
      expect(spawnInput.env.ARGV0).toBeUndefined();
      expect(spawnInput.env.OWD).toBeUndefined();
      expect(spawnInput.env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
      expect(spawnInput.env.LD_LIBRARY_PATH).toBe("/home/user/.local/lib");
      expect(spawnInput.env.XDG_DATA_DIRS).toBe("/usr/local/share:/usr/share");
      expect(spawnInput.env.GSETTINGS_SCHEMA_DIR).toBeUndefined();
      expect(spawnInput.env.TEST_TERMINAL_KEEP).toBe("keep-me");
    }),
  );

  it.effect("resolves a provider instance environment before spawning", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { T3CODE_SECRET: "server-only" },
        resolveProviderInstanceEnvironment: (requestedId, env) =>
          Effect.succeed({
            ...env,
            PROVIDER_SECRET: requestedId === providerInstanceId ? "secret-value" : "wrong",
            CODEX_HOME: "/accounts/codex-work",
          }),
      });

      const snapshot = yield* manager.open(
        openInput({ providerInstanceId, env: { CLIENT_FLAG: "1" } }),
      );

      expect(ptyAdapter.spawnInputs[0]?.env.PROVIDER_SECRET).toBe("secret-value");
      expect(ptyAdapter.spawnInputs[0]?.env.CODEX_HOME).toBe("/accounts/codex-work");
      expect(ptyAdapter.spawnInputs[0]?.env.CLIENT_FLAG).toBe("1");
      expect(ptyAdapter.spawnInputs[0]?.env.T3CODE_SECRET).toBeUndefined();
      expect(snapshot).not.toHaveProperty("env");
      expect(snapshot).not.toHaveProperty("providerInstanceId");
    }),
  );

  it.effect("expands a provider home named in any case on Windows", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* HostProcess.HomeDirectory;
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { GROK_HOME: "C:\\inherited-grok" },
      });

      yield* manager.open(openInput({ env: { grok_home: "~/.grok-work" } }));

      expect(ptyAdapter.spawnInputs[0]?.env.GROK_HOME).toBe(path.join(home, ".grok-work"));
    }).pipe(Effect.provide(layerWithHostPlatform("win32"))),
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

  it.effect.each([
    {
      name: "Codex home",
      driver: "codex",
      variable: "CODEX_HOME",
      config: { homePath: "/configured/codex" },
      expectedHome: "/configured/codex",
    },
    {
      name: "Codex shadow home",
      driver: "codex",
      variable: "CODEX_HOME",
      config: { homePath: "/configured/codex", shadowHomePath: "/configured/codex-shadow" },
      expectedHome: "/configured/codex-shadow",
    },
    {
      name: "Claude home",
      driver: "claudeAgent",
      variable: "CLAUDE_CONFIG_DIR",
      config: { homePath: "/configured/claude" },
      expectedHome: "/configured/claude",
    },
  ])("prefers $name over the instance environment", ({ driver, variable, config, expectedHome }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const environment = yield* TerminalManager.resolveProviderInstanceTerminalEnvironment({
        deriveProviderInstanceConfigMap,
        serverSettings,
        path,
        rawProviderInstanceId: "configured_home",
        env: undefined,
      });

      expect(environment[variable]).toBe(path.resolve(expectedHome));
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("configured_home")]: {
              driver: ProviderDriverKind.make(driver),
              environment: [{ name: variable, value: "~/.environment-account", sensitive: false }],
              config,
            },
          },
        }),
      ),
    ),
  );

  it.effect("restarts a running terminal when the resolved provider environment changes", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      let providerSecret = "first-secret";
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: () =>
          Effect.succeed({ PROVIDER_SECRET: providerSecret }),
      });

      yield* manager.open(openInput({ providerInstanceId }));
      providerSecret = "second-secret";
      yield* manager.open(openInput({ providerInstanceId }));

      expect(ptyAdapter.processes[0]?.killed).toBe(true);
      expect(ptyAdapter.spawnInputs).toHaveLength(2);
      expect(ptyAdapter.spawnInputs[1]?.env.PROVIDER_SECRET).toBe("second-secret");
    }),
  );

  it.effect("force-kills a closed terminal that ignores SIGTERM when the manager shuts down", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const { manager, ptyAdapter } = yield* createManager(5, {
        processKillGraceMs: 1_000,
      }).pipe(Effect.provideService(Scope.Scope, scope));
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const sigterm = yield* Deferred.make<void>();
      process.onKill = (signal) => {
        if (signal === "SIGTERM") Deferred.doneUnsafe(sigterm, Effect.void);
      };
      yield* manager.close({ threadId: "thread-1" });
      yield* Deferred.await(sigterm);

      const shutdown = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(shutdown);

      const platform = yield* HostProcess.Platform;
      expect(process.killSignals).toEqual(
        platform === "win32" ? ["SIGTERM", "SIGKILL"] : ["SIGHUP", "SIGTERM", "SIGKILL"],
      );
      expect(process.exitListenerCount).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("attaches to a running provider terminal without resolving the provider again", () =>
    Effect.gen(function* () {
      const providerInstanceId = ProviderInstanceId.make("codex_work");
      let providerAvailable = true;
      const { manager, ptyAdapter } = yield* createManager(5, {
        resolveProviderInstanceEnvironment: (requestedId) =>
          providerAvailable
            ? Effect.succeed({ PROVIDER_SECRET: "secret-value" })
            : Effect.fail(
                new TerminalProviderInstanceNotFoundError({
                  providerInstanceId: ProviderInstanceId.make(requestedId),
                }),
              ),
      });
      yield* manager.open(openInput({ providerInstanceId }));
      providerAvailable = false;
      const events: TerminalAttachStreamEvent[] = [];

      const unsubscribe = yield* manager.attachStream(
        { ...openInput({ providerInstanceId }), restartIfNotRunning: true },
        (event) => Effect.sync(() => events.push(event)),
      );
      unsubscribe();

      expect(events[0]?.type).toBe("snapshot");
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(ptyAdapter.processes[0]?.killed).toBe(false);
    }),
  );

  it.effect("starts bash as a login shell on macOS and Windows", () =>
    Effect.gen(function* () {
      for (const [platform, shell, args] of [
        ["darwin", "/bin/bash", ["-l"]],
        ["darwin", "/opt/homebrew/bin/bash", ["-l"]],
        ["linux", "/bin/bash", undefined],
        ["win32", "C:\\Program Files\\Git\\bin\\bash.exe", ["--login", "-i"]],
        ["win32", "C:/Program Files/Git/bin/bash.exe", ["--login", "-i"]],
        ["darwin", "/bin/zsh", ["-o", "nopromptsp"]],
        ["linux", "/bin/zsh", ["-o", "nopromptsp"]],
        ["linux", "/opt/team\\zsh", undefined],
        ["win32", "pwsh.exe", POWERSHELL_ARGS],
      ] as const) {
        const { manager, ptyAdapter } = yield* createManager(5, {
          shellResolver: () => shell,
        }).pipe(Effect.provide(layerWithHostPlatform(platform)));
        yield* manager.open(openInput());
        expect.soft(ptyAdapter.spawnInputs[0]?.args, `${platform} ${shell}`).toEqual(args);
      }
    }),
  );
  it.effect("removes evicted terminals from an existing metadata subscription", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        maxRetainedInactiveSessions: 1,
      });
      const first = openInput({ threadId: "first" });
      const second = openInput({ threadId: "second" });
      const exited = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const liveIds = new Set<string>();
      const unsubscribe = yield* manager.subscribeMetadata((event) =>
        Effect.gen(function* () {
          if (event.type === "snapshot") {
            liveIds.clear();
            for (const terminal of event.terminals) liveIds.add(terminal.threadId);
          } else if (event.type === "upsert") {
            liveIds.add(event.terminal.threadId);
            if (event.terminal.threadId === first.threadId && event.terminal.status === "exited") {
              yield* Deferred.succeed(exited, undefined);
            }
          } else {
            liveIds.delete(event.threadId);
            if (event.threadId === second.threadId) yield* Deferred.succeed(closed, undefined);
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* manager.open(first);
      yield* manager.open(second);
      ptyAdapter.processes[0]!.emitExit({ exitCode: 0, signal: null });
      yield* Deferred.await(exited);
      expect(liveIds.has(first.threadId)).toBe(true);

      yield* manager.close(second);
      yield* Deferred.await(closed);

      const freshIds: string[] = [];
      const stop = yield* manager.subscribeMetadata((event) =>
        Effect.sync(() => {
          if (event.type === "snapshot") {
            freshIds.push(...event.terminals.map((terminal) => terminal.threadId));
          }
        }),
      );
      stop();
      expect(freshIds).toEqual([]);
      expect(liveIds.has(first.threadId)).toBe(false);
    }),
  );

  it.effect("keeps a slow terminal available for reattachment after another terminal starts", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const { manager, baseDir } = yield* createManager(5, {
        ptyAdapter,
        maxRetainedInactiveSessions: 1,
      });
      const slow = openInput({ threadId: "first", cwd: baseDir });
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      yield* Effect.addFinalizer(() => Deferred.succeed(gate.release, undefined));
      ptyAdapter.gate = gate;
      const opening = yield* manager.open(slow).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      yield* Effect.gen(function* () {
        yield* manager.open(openInput({ threadId: "second" }));
        ptyAdapter.spawnFailures.push(new Error("forkpty(3) failed."));
        expect((yield* manager.open(openInput({ threadId: "third" }))).status).toBe("error");
      }).pipe(Effect.ensuring(Deferred.succeed(gate.release, undefined)));
      expect((yield* Fiber.join(opening)).status).toBe("running");

      const events: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream({ ...slow, resume: true }, (event) =>
        Effect.sync(() => events.push(event)),
      );
      stop();
      expect(events[0]?.type).toBe("snapshot");
    }),
  );

  it.effect("removes terminal metadata subscriptions when initial delivery fails", () =>
    Effect.gen(function* () {
      const { manager } = yield* createManager();
      yield* manager.open(openInput({ threadId: "existing-thread" }));

      const leakedLiveEvents = yield* Ref.make(0);
      const exit = yield* Effect.exit(
        manager.subscribeMetadata((event) =>
          event.type === "snapshot"
            ? Effect.die("snapshot listener failed")
            : Ref.update(leakedLiveEvents, (count) => count + 1),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);

      yield* manager.open(openInput({ threadId: "new-thread" }));
      expect(yield* Ref.get(leakedLiveEvents)).toBe(0);
    }),
  );

  it.effect("finishes shell startup when its creating attachment is cancelled", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const { manager } = yield* createManager(5, { ptyAdapter });
      const input = openInput();
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const consumer = yield* Stream.runDrain(
        terminalOutputStream(
          (listener, registerCleanup) => manager.attachStream(input, listener, registerCleanup),
          (listener, registerCleanup) => manager.resyncStream(input, listener, registerCleanup),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      const cancelled = yield* Fiber.interrupt(consumer).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(cancelled);

      const snapshots: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          snapshots.push(event);
        }),
      );
      stop();
      expect(snapshots).toMatchObject([
        { type: "snapshot", snapshot: { status: "running", pid: ptyAdapter.processes[0]?.pid } },
      ]);
      expect(ptyAdapter.processes).toHaveLength(1);
    }),
  );

  it.effect("attaches to a working shell after the original open is interrupted", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const { manager } = yield* createManager(5, { ptyAdapter });
      const input = openInput();
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const opening = yield* manager.open(input).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      const cancelled = yield* Fiber.interrupt(opening).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(cancelled);

      const events: TerminalAttachStreamEvent[] = [];
      const stop = yield* manager.attachStream(input, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      );
      stop();
      const first = events[0];
      expect(first?.type === "snapshot" ? first.snapshot.status : first?.type).toBe("running");
    }),
  );

  it.effect("resyncs bounded history and follows close/reopen across a stalled stream", () =>
    Effect.gen(function* () {
      const ptyAdapter = new GatedPtyAdapter();
      const historyByteLimit = 64 * 1024;
      const { manager } = yield* createManager(5, { ptyAdapter, historyByteLimit });
      const input = openInput();
      const pull = yield* Stream.toPull(
        terminalOutputStream(
          (listener, registerCleanup) => manager.attachStream(input, listener, registerCleanup),
          (listener, registerCleanup) => manager.resyncStream(input, listener, registerCleanup),
        ),
      );
      expect(yield* pull).toMatchObject([{ type: "snapshot", snapshot: { history: "" } }]);
      const process = ptyAdapter.processes[0]!;
      yield* publishPastOutputBudget(manager, process);

      const resumed = yield* pull;
      expect(resumed).toHaveLength(1);
      expect(resumed[0]?.type).toBe("snapshot");
      if (resumed[0]?.type !== "snapshot") throw new Error("Expected a recovery snapshot");
      expect(Buffer.byteLength(resumed[0].snapshot.history)).toBeLessThanOrEqual(historyByteLimit);
      expect(resumed[0].snapshot.history.endsWith("last\n")).toBe(true);
      process.emitData("after recovery\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "after recovery\n" }]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);

      yield* publishPastOutputBudget(manager, process);
      yield* manager.close(input);
      expect(yield* pull).toEqual([
        { type: "closed", threadId: input.threadId, terminalId: input.terminalId },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      yield* manager.open(input);
      expect(yield* pull).toMatchObject([
        { type: "snapshot", snapshot: { status: "running", pid: ptyAdapter.processes[1]!.pid } },
      ]);
      const reopenedProcess = ptyAdapter.processes[1]!;
      reopenedProcess.emitData("after reopen\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "after reopen\n" }]);

      yield* publishPastOutputBudget(manager, reopenedProcess);
      // Queue close/reopen ahead of recovery while another spawn owns the thread lock.
      const gate = {
        spawning: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      ptyAdapter.gate = gate;
      const holder = yield* manager
        .open(openInput({ terminalId: "other" }))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(gate.spawning);
      const closed = yield* manager.close(input).pipe(Effect.forkChild({ startImmediately: true }));
      const reopened = yield* manager
        .open(input)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const recovery = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      reopenedProcess.emitData("old session\n");
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(closed);
      yield* Fiber.join(reopened);

      const batch = yield* Fiber.join(recovery);
      expect(batch).toHaveLength(1);
      expect(batch[0]).toMatchObject({
        type: "snapshot",
        snapshot: { status: "running", pid: ptyAdapter.processes.at(-1)!.pid },
      });
      ptyAdapter.processes.at(-1)!.emitData("new session only\n");
      expect(yield* pull).toMatchObject([{ type: "output", data: "new session only\n" }]);
      expect(ptyAdapter.spawnInputs).toHaveLength(4);
    }),
  );

  it.effect.each([
    { recovered: true, label: "after recovery" },
    { recovered: false, label: "when cancelled before recovery" },
  ])("keeps a stalled viewer's size until its attach stream ends ($label)", ({ recovered }) =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const restored = yield* Deferred.make<void>();
      const stopWide = yield* manager.attachStream(
        openInput({ cols: 130, rows: 15 }),
        (event) =>
          event.type === "activity" && event.cols === 130 && event.rows === 15
            ? Deferred.succeed(restored, undefined).pipe(Effect.asVoid)
            : Effect.void,
        undefined,
        "wide",
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopWide));
      const process = ptyAdapter.processes[0]!;

      yield* Effect.gen(function* () {
        const pull = yield* Stream.toPull(
          manager.attachOutputStream(openInput({ cols: 54, rows: 15 }), "narrow"),
        );
        expect(yield* pull).toMatchObject([{ type: "snapshot" }]);
        expect(process.resizeCalls.at(-1)).toEqual({ cols: 54, rows: 15 });
        // Overflow releases the inner subscription before any recovery pull.
        yield* publishPastOutputBudget(manager, process);
        yield* manager.resize(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 50, rows: 12 },
          "narrow",
        );
        expect(process.resizeCalls.at(-1)).toEqual({ cols: 50, rows: 12 });
        if (!recovered) return;

        expect(yield* pull).toMatchObject([{ type: "snapshot" }]);
        yield* manager.resize(
          { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID, cols: 48, rows: 12 },
          "narrow",
        );
        expect(process.resizeCalls.at(-1)).toEqual({ cols: 48, rows: 12 });
      }).pipe(Effect.scoped);

      yield* Deferred.await(restored);
      expect(process.resizeCalls.at(-1)).toEqual({ cols: 130, rows: 15 });
    }),
  );

  it.effect("sends bounded attach streams only the history the client retains", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const maxHistoryBytes = 9;
      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const published = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === "yz\n"
          ? Deferred.succeed(published, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData("aaaa\nx名😀");
      process.emitData("yz\n");
      yield* Deferred.await(published);
      unsubscribe();

      const full = yield* Stream.toPull(manager.attachOutputStream(openInput(), "full"));
      const bounded = yield* Stream.toPull(
        manager.attachOutputStream({ ...openInput(), maxHistoryBytes }, "bounded"),
      );
      const expectRetained = Effect.fnUntraced(function* () {
        const [fullEvents, boundedEvents] = [yield* full, yield* bounded];
        const fullSnapshot = fullEvents.at(-1);
        if (fullSnapshot?.type !== "snapshot") throw new Error("Expected a full snapshot");
        expect(boundedEvents.at(-1)).toEqual({
          ...fullSnapshot,
          snapshot: {
            ...fullSnapshot.snapshot,
            history: retainedTerminalHistory(fullSnapshot.snapshot.history, maxHistoryBytes),
          },
        });
        return fullSnapshot.snapshot.history;
      });

      expect(yield* expectRetained()).toBe("aaaa\nx名😀yz\n");
      // The cap starts inside 名, so the tail begins at the next code point.
      expect(retainedTerminalHistory("aaaa\nx名😀yz\n", maxHistoryBytes)).toBe("😀yz\n");
      process.emitData("after\n");
      expect(yield* full).toEqual(yield* bounded);

      yield* publishPastOutputBudget(manager, process);
      expect(yield* expectRetained()).toMatch(/last\n$/);

      process.emitExit({ exitCode: 0, signal: 0 });
      expect(yield* full).toEqual(yield* bounded);
      yield* manager.attachStream({ ...openInput(), restartIfNotRunning: true }, () => Effect.void);
      yield* expectRetained();
    }),
  );

  it.effect(
    "keeps a title update hidden when the history limit cuts through the previous title",
    () =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const input = openInput();
        const live = yield* Stream.toPull(manager.attachOutputStream(input, "live"));
        yield* live;
        const process = ptyAdapter.processes[0]!;
        // UTF-8 exceeds the wire history budget while the string fits the parser's held text limit.
        process.emitData("\u001b]0;");
        yield* live;
        const titleChunk = "界".repeat(8_192);
        for (let index = 0; index < 24; index += 1) {
          process.emitData(titleChunk);
          yield* live;
        }
        // The second OSC's escape ends the first title without a separate terminator.
        process.emitData("\u001b]0;Build ");
        yield* live;

        const joining = yield* Stream.toPull(
          manager.attachOutputStream(
            { ...input, maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES },
            "joining",
          ),
        );
        const [event] = yield* joining;
        if (event?.type !== "snapshot") throw new Error("Expected a terminal snapshot");
        process.emitData("progress\u0007ready\r\n");
        const [output] = yield* joining;
        if (output?.type !== "output") throw new Error("Expected live terminal output");

        const state = terminalSequenceStateAfter(0, event.snapshot.history);
        const firstVisible = terminalSequenceEnd(state, output.data);
        expect(output.data.slice(firstVisible)).toBe("ready\r\n");
      }),
  );

  it.effect.each([
    {
      name: "title with no history budget",
      pending: "\u001b]0;Build ",
      tail: "progress\u0007",
      budget: 0,
      history: "",
      viewer: "attach",
      supportsSnapshotSequenceState: true,
    },
    {
      name: "title beyond the pending prefix limit",
      pending: "\u001b]0;" + "x".repeat(4_096),
      tail: "progress\u0007",
      budget: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
      history: "before\r\n",
      viewer: "attach",
      supportsSnapshotSequenceState: true,
    },
    ...(["attach", "observe", "resync"] as const).map((viewer) => ({
      name: `long title for a legacy ${viewer} viewer`,
      pending: "\u001b]0;" + "x".repeat(4_096),
      tail: "progress\u0007",
      budget: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
      history: "before\r\n\u001b]",
      viewer,
      supportsSnapshotSequenceState: false,
    })),
  ] as const)(
    "keeps a snapshot's $name out of visible output",
    ({ pending, tail, budget, history, viewer, supportsSnapshotSequenceState }) =>
      Effect.gen(function* () {
        const { manager, ptyAdapter } = yield* createManager();
        const input = openInput();
        const live = yield* Stream.toPull(manager.attachOutputStream(input, "live"));
        yield* live;
        const process = ptyAdapter.processes[0]!;
        process.emitData("before\r\n" + pending);
        yield* live;

        const viewerInput = { ...input, supportsSnapshotSequenceState };
        const joining = yield* Stream.toPull(
          viewer === "attach"
            ? manager.attachOutputStream({ ...viewerInput, maxHistoryBytes: budget }, "joining")
            : terminalOutputStream((listener, cleanup) =>
                viewer === "observe"
                  ? manager.observeStream(viewerInput, listener, cleanup)
                  : manager.resyncStream(viewerInput, listener, cleanup),
              ),
        );
        const [event] = yield* joining;
        if (event?.type !== "snapshot") throw new Error("Expected a terminal snapshot");
        // The parser state must survive the wire schema's bounds check.
        const wireEvent = Schema.fromJsonString(TerminalAttachStreamEvent);
        const decoded = yield* Schema.decodeEffect(wireEvent)(
          yield* Schema.encodeEffect(wireEvent)(event),
        );
        if (decoded.type !== "snapshot") throw new Error("Expected a terminal snapshot");
        expect(decoded.snapshot.history).toBe(history);
        const omitted = decoded.snapshot.historySequenceState;
        expect(omitted !== undefined).toBe(supportsSnapshotSequenceState);
        const state = omitted ?? terminalSequenceStateAfter(0, decoded.snapshot.history);

        process.emitData(tail + "ready");
        const [output] = yield* joining;
        if (output?.type !== "output") throw new Error("Expected terminal output");
        expect(output.data.slice(terminalSequenceEnd(state, output.data))).toBe("ready");
      }),
  );

  it.effect("does not replay in-flight output already included in an observer snapshot", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const input = openInput();
      yield* manager.open(input);
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      // The snapshot sees history before this earlier fanout listener releases it.
      const unsubscribe = yield* manager.subscribe((event) =>
        event.type === "output" && event.data === "in flight\n"
          ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      ptyAdapter.processes[0]!.emitData("in flight\n");
      yield* Deferred.await(reached);
      const observed: TerminalAttachStreamEvent[] = [];
      const stopObserving = yield* manager.observeStream(input, (event) =>
        Effect.gen(function* () {
          observed.push(event);
          if (event.type === "output" && event.data === "after\n") {
            yield* Deferred.succeed(delivered, undefined);
          }
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopObserving));
      expect(observed).toMatchObject([{ type: "snapshot", snapshot: { history: "in flight\n" } }]);
      yield* Deferred.succeed(release, undefined);
      ptyAdapter.processes[0]!.emitData("after\n");
      yield* Deferred.await(delivered);
      expect(observed.filter((event) => event.type === "output")).toMatchObject([
        { data: "after\n" },
      ]);
    }),
  );

  it.effect("observes terminal history and live output without changing the process", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const opened = yield* manager.open(openInput({ env: { OBSERVER_TEST: "original" } }));
      const process = ptyAdapter.processes[0]!;
      const historyReceived = yield* Deferred.make<void>();
      const unsubscribeHistory = yield* manager.subscribe((event) =>
        event.type === "output"
          ? Deferred.succeed(historyReceived, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitData("existing history\n");
      yield* Deferred.await(historyReceived);
      unsubscribeHistory();

      const observed = yield* Ref.make<ReadonlyArray<TerminalAttachStreamEvent>>([]);
      const liveReceived = yield* Deferred.make<void>();
      const unsubscribe = yield* manager.observeStream(
        { threadId: opened.threadId, terminalId: opened.terminalId },
        (event) =>
          Ref.update(observed, (events) => [...events, event]).pipe(
            Effect.andThen(
              event.type === "output"
                ? Deferred.succeed(liveReceived, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          ),
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      process.emitData("live output\n");
      yield* Deferred.await(liveReceived);

      expect(yield* Ref.get(observed)).toMatchObject([
        {
          type: "snapshot",
          snapshot: {
            cwd: opened.cwd,
            worktreePath: opened.worktreePath,
            pid: opened.pid,
            history: "existing history\n",
          },
        },
        { type: "output", data: "live output\n" },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(ptyAdapter.spawnInputs[0]?.env.OBSERVER_TEST).toBe("original");
      expect(process.resizeCalls).toEqual([]);
      expect(process.writes).toEqual([]);
      expect(process.killSignals).toEqual([]);
    }),
  );

  it.effect("observes exited terminals without restarting and rejects missing sessions", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager();
      const missingEvents: TerminalAttachStreamEvent[] = [];
      const missing = yield* manager
        .observeStream({ threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID }, (event) =>
          Effect.sync(() => {
            missingEvents.push(event);
          }),
        )
        .pipe(Effect.flip);
      expect(missing._tag).toBe("TerminalSessionLookupError");
      expect(ptyAdapter.spawnInputs).toEqual([]);

      yield* manager.open(openInput());
      const process = ptyAdapter.processes[0]!;
      const exited = yield* Deferred.make<void>();
      const unsubscribeExit = yield* manager.subscribe((event) =>
        event.type === "exited"
          ? Deferred.succeed(exited, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      process.emitExit({ exitCode: 7, signal: 0 });
      yield* Deferred.await(exited);
      unsubscribeExit();

      const events: TerminalAttachStreamEvent[] = [];
      const unsubscribe = yield* manager.observeStream(
        { threadId: "thread-1", terminalId: DEFAULT_TERMINAL_ID },
        (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      );
      unsubscribe();
      expect(events).toMatchObject([
        { type: "snapshot", snapshot: { status: "exited", exitCode: 7, pid: null } },
      ]);
      expect(ptyAdapter.spawnInputs).toHaveLength(1);
      expect(process.resizeCalls).toEqual([]);
      expect(process.writes).toEqual([]);
      expect(process.killSignals).toEqual([]);
      expect(missingEvents).toEqual([]);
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
