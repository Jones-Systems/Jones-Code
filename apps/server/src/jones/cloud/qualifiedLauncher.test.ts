// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import { assert, it as serialIt } from "@effect/vitest";
import { aroundAll, aroundEach, expect, vi } from "vite-plus/test";
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeDiagnosticsChannel from "node:diagnostics_channel";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { acquireServiceSelectionLock } from "../../cloud/serviceSelectionLock.ts";
import { observeSlowReservationDurability } from "./qualifiedLauncher.testFixtures.ts";
import packageJson from "../../../package.json" with { type: "json" };
import { Launcher, main, readServiceState, writeServiceState } from "../../serviceLauncher.ts";
import {
  QUALIFIED_STARTUP_STATE_FILES,
  readQualifiedBackupReceipt,
  removeQualifiedRecoveryPayload,
  type QualifiedBackupAdapter,
} from "./qualifiedBackup.ts";
import {
  assertQualifiedResumeUnreserved,
  qualifiedResumeReservationPath,
} from "./qualifiedStartup.ts";
import {
  archiveUpdateOperation,
  assertNoUnreconciledUpdateOperations,
  FailedOperationUnsettledError,
  operationBinding,
  publishUpdateOperationSettlement,
  readOperationReservation,
  readUpdateOperationCause,
  readUpdateOperationSettlement,
  reconcileUpdateOperation,
  reserveUpdateOperation,
  writeFailedUpdateOperation,
} from "../updates/launcherOperation.ts";
import {
  currentQualifiedRuntimeBinding,
  enrollQualifiedRuntime,
  qualifiedPayloadDigest,
  stageQualifiedRuntime,
  QUALIFIED_RUNTIME_RECEIPT,
  type QualifiedRuntimeReceipt,
  type StagedQualifiedRuntime,
} from "./qualifiedRuntime.ts";
import {
  parseServiceState,
  type ServiceLauncherChildMessage,
  type ServiceState,
} from "../../cloud/serviceProtocol.ts";

import { privateStagePath, reserveStageStorage } from "./stageStorage.ts";
import { retainStagedSelection } from "../updates/stagedSelection.ts";
import {
  bootstrapLauncherPointer,
  readLauncherPointer,
  readLauncherHandoff,
} from "./launcherPointer.ts";
import { assertStageNotRevoked } from "../updates/stageRevocation.ts";
import { readMigrationPlan } from "../updates/migrationPlan.ts";
import { withStoppedServerOwnership } from "./stoppedServerOwnership.ts";

const baseline = "0.0.0-preview.20261002.100";
const target = "0.0.0-preview.20261002.101.1";
const previousId = "abcd1234-1234-4234-8234-123456789abc";
const laterTarget = "0.0.0-preview.20261002.102.1";
const trialMigration = [1, "TrialOnly"] as const;
// oxlint-disable-next-line t3code/no-global-process-runtime -- These controlled launcher executables must bind the actual native fixture host.
const fixturePlatform = NodeOS.platform() === "darwin" ? "darwin" : "linux";
const readMarker = (file: string) => {
  const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    return database.prepare("SELECT value FROM marker").get()?.value;
  } finally {
    database.close();
  }
};

// Each scenario owns its home and children. Only production main changes the worker's environment.
const it = serialIt.concurrent;
const fixture = new NodeAsyncHooks.AsyncLocalStorage<{
  stderr?: (line: string) => void;
  /** Runtimes answer after a minute, so a shorter limit on one has already run out. */
  coldStart?: boolean;
  /** Receives a process that never answers, started in place of a runtime's check. */
  silentCheck?: (child: NodeChildProcess.ChildProcess) => void;
  handoff?: {
    onMessage: (message: unknown) => void;
    arm: (callback: () => void) => NodeJS.Timeout | undefined;
    cancel: (timer: unknown) => void;
  };
}>();
aroundEach((runTest) => fixture.run({}, runTest));

// Install the process-wide hooks once. Only the launching test can consume its timers or logs.
const schedule = globalThis.setTimeout;
const cancel = globalThis.clearTimeout;
aroundAll(async (runSuite) => {
  const children = NodeDiagnosticsChannel.channel("child_process");
  const observeChild = (event: unknown) => {
    const scope = fixture.getStore();
    if (!scope || !event || typeof event !== "object" || !("process" in event)) return;
    const child = event.process;
    if (!(child instanceof NodeChildProcess.ChildProcess)) return;
    // IPC drives the launcher's promise queue. Re-enter the spawning test for every child event.
    const emit = NodeAsyncHooks.AsyncLocalStorage.bind(child.emit.bind(child));
    child.once("spawn", () => {
      if (!child.connected) return;
      child.emit = emit;
      if (scope.handoff) child.on("message", scope.handoff.onMessage);
    });
  };
  const write = process.stderr.write.bind(process.stderr);
  using _stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk, ...args) => {
    const capture = fixture.getStore()?.stderr;
    if (!capture) return write(chunk, ...args);
    capture(String(chunk));
    return true;
  });
  using _schedule = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((callback, delay, ...args) => {
      if (delay === 2_000) {
        const timer = fixture.getStore()?.handoff?.arm(() => callback(...args));
        if (timer !== undefined) return timer;
      }
      // oxlint-disable-next-line effecttsgo/global-timers -- Forward every other timeout to Node.
      return schedule(callback, delay, ...args);
    });
  using _cancel = vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
    fixture.getStore()?.handoff?.cancel(timer);
    cancel(timer);
  });
  // The launcher's named import follows this object once the exports are synced.
  const childProcess = process.getBuiltinModule("node:child_process");
  const { execFile } = childProcess;
  const execFileSpy = vi.spyOn(childProcess, "execFile").mockImplementation(((
    file: string,
    args: string[],
    options: NodeChildProcess.ExecFileOptions,
    done: () => void,
  ) => {
    const scope = fixture.getStore();
    if (scope?.silentCheck && "timeout" in options) {
      const child = execFile(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], options, done);
      scope.silentCheck(child);
      return child;
    }
    const expired =
      scope?.coldStart === true && "timeout" in options && Number(options.timeout) <= 60_000;
    return execFile(file, args, expired ? { ...options, timeout: 1 } : options, done);
  }) as typeof execFile);
  NodeModule.syncBuiltinESMExports();
  children.subscribe(observeChild);
  try {
    await runSuite();
  } finally {
    children.unsubscribe(observeChild);
    execFileSpy.mockRestore();
    NodeModule.syncBuiltinESMExports();
  }
});

const preparedClockReads = ["received", "validated", "before-pointer-write"] as const;

/**
 * How each armed 2-second handoff may advance: after the active child's expected IPC reply,
 * or (for a child that ignores acceptance) as soon as the launcher yields after arming it.
 */
type HandoffTrigger = "receipt" | "armed";

async function runWithAdvancedHandoff(
  base: string,
  run: () => Promise<void>,
  triggers: readonly HandoffTrigger[] = ["receipt"],
  receipt = "observed-active-launcher.json",
) {
  const runtime = NodePath.join(base, "runtime");
  const receiptPath = NodePath.join(runtime, receipt);
  const scope = fixture.getStore()!;
  const pending = [...triggers];
  let handoff: { timer: NodeJS.Timeout; fire: () => void; trigger: HandoffTrigger } | undefined;
  let advanced = 0;
  let published = false;
  const advanceIfReady = () => {
    if (handoff === undefined) return;
    if (handoff.trigger === "receipt" && (!published || !NodeFS.existsSync(receiptPath))) return;
    published = false;
    cancel(handoff.timer);
    advanced += 1;
    handoff.fire();
  };
  try {
    scope.handoff = {
      onMessage(message) {
        if (message !== receiptPath) return;
        published = true;
        if (handoff?.trigger === "receipt") advanceIfReady();
      },
      arm(callback) {
        const trigger = pending.shift();
        if (trigger === undefined) return undefined;
        const fire = () => {
          handoff = undefined;
          callback();
        };
        // A missing reply must let the launcher reap its child but never count as an advance.
        // oxlint-disable-next-line effecttsgo/global-timers -- Native cancellation handle and fixture watchdog.
        const timer = schedule(fire, 10_000);
        handoff = { timer, fire, trigger };
        // The child may have published the receipt before this handle was assigned.
        if (trigger === "receipt") queueMicrotask(advanceIfReady);
        else setImmediate(advanceIfReady);
        return timer;
      },
      cancel(timer) {
        if (handoff !== undefined && timer === handoff.timer) handoff = undefined;
      },
    };
    await run();
    assert.equal(advanced, triggers.length, "Expected to advance every armed handoff");
  } finally {
    delete scope.handoff;
    if (handoff !== undefined) cancel(handoff.timer);
  }
}

/** Runs a launcher expected to fail, advancing its affirmative handoffs as they are armed. */
async function rejectsWithAdvancedHandoff(
  base: string,
  launcher: Launcher,
  expected: RegExp,
  triggers: readonly HandoffTrigger[],
) {
  let failure: unknown;
  await runWithAdvancedHandoff(
    base,
    () =>
      launcher.run().then(
        () => {
          throw new Error("Unexpected launcher completion");
        },
        (cause: unknown) => {
          failure = cause;
        },
      ),
    triggers,
  );
  assert.match(String(failure), expected);
}

async function runScenario(
  mode:
    | "commit"
    | "commit-then-rollback"
    | "rollback"
    | "timeout"
    | "stale-child"
    | "missing-gate"
    | "wrong-gate"
    | "blocked-candidate",
  body: (base: string, launcherFailure: unknown) => Promise<void>,
  onLauncher?: (launcher: Launcher) => void,
  options: {
    readonly advanceHandoff?: true | readonly HandoffTrigger[];
    readonly backupAdapter?: QualifiedBackupAdapter;
    readonly stateRecovery?: "clone-required" | "clone-or-copy";
    readonly productionMain?: boolean;
    readonly privateStage?: true;
    readonly startupGateProtocol?: 1 | "missing";
    readonly historicalReceipt?: "supported" | "missing-child" | "missing-target";
    readonly operationFailure?: "archive" | "reserve";
    readonly afterOperationReserve?: (baseDir: string) => void | Promise<void>;
    readonly retryWithDifferentOperation?: boolean;
    /** The child asks how its Install and an unknown operation ended right after requesting. */
    readonly outcomeQueries?: boolean;
    readonly delayedGracefulClose?: boolean;
    readonly retirementRace?: "accept-first" | "retire-first";
    readonly now?: () => number;
    readonly preparedClock?: (
      read: (typeof preparedClockReads)[number],
      statePath: string,
    ) => number;
    readonly reserveAfterCleanup?: boolean;
    readonly cleanupFailure?: boolean;
    readonly previous?: "committed" | "rolled-back" | "failed" | "accepted";
    readonly previousFault?: "directory" | "binding" | "restore-intent";
    readonly recoveryOnly?: boolean;
    readonly settlementRetry?: boolean;
    readonly settlementRequests?: readonly ServiceLauncherChildMessage[];
    readonly settlementActiveDrift?: boolean;
    readonly clearRestoreAfterReply?: boolean;
    readonly beforeLaunch?: (base: string, staged: StagedQualifiedRuntime) => Promise<void>;
    readonly recoveryIO?: NonNullable<ConstructorParameters<typeof Launcher>[2]>["recoveryIO"];
    readonly preparedTimeoutMs?: number;
    readonly applyTrialMigration?: boolean;
    readonly launcherHandoff?: "accept" | "defer" | "corrupt" | "replaced";
    /** A launcher build older than the active one, as adoption or a missed handoff leaves it. */
    readonly olderLauncher?: string;
    readonly handoffResume?: "healthy" | "silent";
    /** The scenario stops the launcher itself, so its run resolves instead of failing. */
    readonly stoppedByTest?: true;
    readonly stateDirOwnerPollMs?: number;
    /**
     * After an Install the launcher recorded as `state-dir-owned`, the resumed previous server asks
     * to settle it (unless `skip-reconcile` exists beside `retry-settled`) and then to install again.
     */
    readonly reinstallAfterRefusal?: true;
  } = {},
) {
  const allocated = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-launcher-test-"));
  try {
    const base = await NodeFSP.realpath(allocated);
    const userdata = NodePath.join(base, "userdata");
    await NodeFSP.mkdir(userdata, { mode: 0o700 });
    const dbPath = NodePath.join(userdata, "statev2.sqlite");
    const database = new NodeSqlite.DatabaseSync(dbPath);
    database.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES ('before');",
    );
    database.close();
    await NodeFSP.writeFile(
      NodePath.join(userdata, "environment-id"),
      "synthetic-jones-environment",
    );
    await NodeFSP.writeFile(NodePath.join(userdata, "settings.json"), "before-settings");
    // Load each role's TypeScript helpers only where used. Each preflight and restart is a new process.
    const child = `#!${process.execPath}
import {
  readFileSync,
  existsSync,
  writeFileSync,
  mkdirSync,
  renameSync,
} from "node:fs";

import * as NodeSqlite from "node:sqlite";
function publishReply(file, reply) {
  writeFileSync(file + ".pending", JSON.stringify(reply));
  renameSync(file + ".pending", file);
  // Signal the exact published file over IPC. Directory notifications can be coalesced on macOS.
  if (${JSON.stringify(options.advanceHandoff !== undefined)}) process.send(file);
}
if (process.argv.includes("__service-preflight")) {
  const isBaseline = process.argv[1] === ${JSON.stringify(NodePath.join(base, "runtime", "versions", baseline, "t3"))};
  const version = isBaseline ? ${JSON.stringify(baseline)} : ${JSON.stringify(target)};
  if (${JSON.stringify(mode)} === "blocked-candidate") {
    console.log(JSON.stringify({status:"blocked",version,reason:"candidate-older-than-database"}));
    process.exit(1);
  }
  const databasePath = process.argv[process.argv.indexOf("--database-path") + 1];
  let plan;
  if (isBaseline || ${options.applyTrialMigration !== undefined}) {
    const { readMigrationPlan } = await import("${NodePath.join(import.meta.dirname, "../updates/migrationPlan.ts")}");
    plan = readMigrationPlan({databasePath,
      upstream: !isBaseline && ${options.applyTrialMigration === true} ? [${JSON.stringify(trialMigration)}] : [], jones: []});
  }
  if (plan?.status === "blocked") {
    console.log(JSON.stringify({...plan,version}));
    process.exit(0);
  }
  console.log(JSON.stringify({status:"ready",version,launcherProtocol:4,
    ...(plan === undefined ? {} : {migrationPlan:plan.migrationPlan}),
    ...(${JSON.stringify(options.historicalReceipt !== undefined && options.historicalReceipt !== "missing-target")} ? {qualifiedRecoveryProtocol:1} : {}),
    ...(${JSON.stringify(mode)} === "missing-gate" ? {} : {startupGateProtocol:${JSON.stringify(mode)} === "wrong-gate" ? 2 : 1})}));
  process.exit(0);
}
const ownership = new NodeSqlite.DatabaseSync(${JSON.stringify(NodePath.join(userdata, "server-owner.sqlite"))});
// A real server refuses a home another server owns with exit 78, before it touches any state.
try { ownership.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;"); } catch { process.exit(78); }
const rawContext = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
const context = ${JSON.stringify(options.historicalReceipt !== undefined)}
  ? (await import("${NodePath.join(import.meta.dirname, "../../cloud/serviceProtocol.ts")}")).decodeServiceLauncherContext(process.env.T3_SERVICE_LAUNCHER_CONTEXT)
  : rawContext;
if (context === undefined) throw new Error("Historical stage rejected by child context decoder");
if (${JSON.stringify(options.settlementRequests !== undefined)}) {
  const requests = ${JSON.stringify(options.settlementRequests ?? [])};
  const replies = [];
  if (${JSON.stringify(options.settlementActiveDrift === true)}) {
    const file = ${JSON.stringify(NodePath.join(base, "runtime", "versions", baseline, QUALIFIED_RUNTIME_RECEIPT))};
    writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file, "utf8")), sourceSha:${JSON.stringify("e".repeat(40))}}));
  }
  process.on("message", async m => {
    if (m.type !== "update-reconciled") return;
    replies.push(m);
    if (${JSON.stringify(options.clearRestoreAfterReply === true)} && replies.length === 1) {
      const {unlinkSync} = await import("node:fs");
      unlinkSync(${JSON.stringify(NodePath.join(base, "runtime", "db-backup", previousId, ".restore-pending"))});
    }
    if (replies.length < requests.length) process.send(requests[replies.length]);
    else {writeFileSync(${JSON.stringify(NodePath.join(base, "runtime", "settlement-replies.json"))}, JSON.stringify({context, replies})); process.exit(0);}
  });
  process.send(requests[0]);
  setInterval(() => {}, 1000);
} else if (${JSON.stringify(options.settlementRetry === true)} && context.update?.status === "failed" && existsSync(${JSON.stringify(NodePath.join(base, "runtime", "retry-settled"))})) {
  const install = {type:"request-update", targetVersion:${JSON.stringify(target)}, dbPath:${JSON.stringify(dbPath)}, stagedHandle:readFileSync(${JSON.stringify(NodePath.join(base, "runtime", "test-handle"))}, "utf8"), operationId:context.update.id};
  let rejections = 0;
  process.on("message", m => {
    if (m.type !== "update-rejected") return;
    writeFileSync(${JSON.stringify(NodePath.join(base, "runtime", "settlement-rejection-"))} + (++rejections) + ".json", JSON.stringify(m));
    if (rejections === 1) process.send({...install, operationId:"32345678-1234-4234-8234-123456789abc"});
    else process.exit(0);
  });
  process.send(install);
  setInterval(() => {}, 1000);
} else if (${JSON.stringify(options.reinstallAfterRefusal === true)} && context.update?.status === "failed" && context.update.reason === "state-dir-owned" && existsSync(${JSON.stringify(NodePath.join(base, "runtime", "retry-settled"))})) {
  const install = {type:"request-update", targetVersion:${JSON.stringify(target)}, dbPath:${JSON.stringify(dbPath)}, stagedHandle:readFileSync(${JSON.stringify(NodePath.join(base, "runtime", "test-handle"))}, "utf8"), operationId:"32345678-1234-4234-8234-123456789abc"};
  process.on("message", m => {
    if (m.type === "update-reconciled") {
      writeFileSync(${JSON.stringify(NodePath.join(base, "runtime", "reconcile-reply.json"))}, JSON.stringify(m));
      process.send(install);
    }
    if (m.type === "update-rejected") {
      writeFileSync(${JSON.stringify(NodePath.join(base, "runtime", "install-rejection.json"))}, JSON.stringify(m));
      process.exit(0);
    }
  });
  process.send(existsSync(${JSON.stringify(NodePath.join(base, "runtime", "skip-reconcile"))})
    ? install
    : {type:"reconcile-failed-update", operationId:context.update.id, requestId:"22345678-1234-4234-8234-123456789abc"});
  setInterval(() => {}, 1000);
} else if (${JSON.stringify(options.retirementRace !== undefined)} && context.update === undefined) {
  const handle = readFileSync(${JSON.stringify(NodePath.join(base, "runtime", "test-handle"))}, "utf8");
  const install = {type:"request-update", targetVersion:${JSON.stringify(target)}, dbPath:${JSON.stringify(dbPath)}, stagedHandle:handle, operationId:"12345678-1234-4234-8234-123456789abc"};
  const retire = {type:"request-retire-update", operationId:install.operationId, stagedHandle:handle, currentVersion:${JSON.stringify(baseline)}, environmentId:"synthetic-jones-environment", expectedInstalledSource:${JSON.stringify("c".repeat(40))}, targetSource:${JSON.stringify("a".repeat(40))}};
  let rejected = 0;
  process.on("message", m => {
    if (m.type === "update-retired") {
      publishReply(${JSON.stringify(NodePath.join(base, "runtime", "retirement-result.json"))}, m);
      if (${JSON.stringify(options.retirementRace)} === "retire-first") process.send(install);
    }
    if (m.type === "update-rejected") {
      writeFileSync(${JSON.stringify(NodePath.join(base, "runtime", "late-rejection-"))} + (++rejected) + ".json", JSON.stringify(m));
      if (rejected === 1) {const {operationId, ...manual} = install; process.send(manual);}
      else process.exit(0);
    }
  });
  // The second IPC message reaches the launcher while the first request is
  // still in its asynchronous candidate preflight. It must wait for acceptance.
  if (${JSON.stringify(options.retirementRace)} === "accept-first") process.send(install);
  process.send(retire);
  setInterval(() => {}, 1000);
} else if (context.update?.status === "pending") {
  const db = new NodeSqlite.DatabaseSync(${JSON.stringify(dbPath)});
  if (${options.applyTrialMigration === true}) {
    db.exec("CREATE TABLE effect_sql_migrations(migration_id INTEGER PRIMARY KEY, name TEXT)");
    db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)").run(...${JSON.stringify(trialMigration)});
  }
  db.exec("UPDATE marker SET value='after'"); db.close();
  writeFileSync(${JSON.stringify(NodePath.join(userdata, "settings.json"))}, "after-settings");
  writeFileSync(${JSON.stringify(NodePath.join(userdata, "keybindings.json"))}, "created-by-trial");
  if (${JSON.stringify(mode)} === "rollback" || (${JSON.stringify(mode)} === "commit-then-rollback" && context.update.fromVersion !== ${JSON.stringify(baseline)})) process.exit(1);
  if (${JSON.stringify(mode)} === "timeout") { await new Promise(() => setInterval(() => {}, 1000)); }
  const NodeNet = await import("node:net");
  const server = NodeNet.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const socket = server.address();
  const { makeQualifiedTrialReceipt, reserveQualifiedResume, sameQualifiedTrialIdentity } = await import("${NodePath.join(import.meta.dirname, "qualifiedStartup.ts")}");
  const receipt = await makeQualifiedTrialReceipt({
    updateId: context.update.id, qualified: context.update.qualified,
    witness: {
      home: process.env.T3CODE_HOME, databasePath: ${JSON.stringify(dbPath)},
      serviceUserdata: ${JSON.stringify(userdata)},
      environmentId: readFileSync(${JSON.stringify(NodePath.join(userdata, "environment-id"))}, "utf8").trim(),
      version: ${JSON.stringify(target)},
      buildMetadata: {jonesSource: {repository:"Jones-Systems/Jones-Code", sha:${JSON.stringify("a".repeat(40))}, tree:${JSON.stringify("b".repeat(40))}}},
      processId: process.pid,
      listener: {_tag:"InetAddressV4",address:{toString:()=>socket.address},port:socket.port},
    },
  });
  if (${JSON.stringify(mode)} === "stale-child") receipt.processId += 1;
  process.on("message", async m => {
    if (${JSON.stringify(options.launcherHandoff !== undefined)} && m.type === "runtime-ready-accepted") {
      process.send({type:"request-launcher-handoff", queryId:2}); return;
    }
    if (${JSON.stringify(options.launcherHandoff !== undefined)} && m.type === "launcher-handoff-outcome") {
      writeFileSync(${JSON.stringify(NodePath.join(base, "runtime", "launcher-handoff-outcome.json"))}, JSON.stringify(m));
      if (m.outcome !== "accepted") process.exit(0);
      return;
    }
    if (m.type !== "committed") return;
    if (m.startupGateProtocol !== 1 || m.qualified?.generation !== context.update.id ||
      !sameQualifiedTrialIdentity(receipt, m.qualified)) process.exit(2);
    writeFileSync(${JSON.stringify(NodePath.join(base, "runtime", "observed-trial-launcher.json"))}, JSON.stringify({
      receipt: JSON.parse(readFileSync(${JSON.stringify(NodePath.join(base, "runtime", "jones-launcher-capability.json"))}, "utf8")), childPid:process.pid,
    }));
    if (${JSON.stringify(options.reserveAfterCleanup === true)}) {
      const databaseCopy = ${JSON.stringify(NodePath.join(base, "runtime", "db-backup"))} + "/" + context.update.id + "/database";
      const deadline = Date.now() + 5000;
      while (existsSync(databaseCopy)) {
        if (Date.now() >= deadline) throw new Error("Recovery payload cleanup did not finish");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    await reserveQualifiedResume({receipt});
    if (${JSON.stringify(options.launcherHandoff === "corrupt")}) {
      const executable = ${JSON.stringify(NodePath.join(base, "runtime", "versions", target, "t3"))};
      writeFileSync(executable, readFileSync(executable, "utf8") + "// corrupted after commit");
    }
    if (${JSON.stringify(options.launcherHandoff === "replaced")}) {
      const file = ${JSON.stringify(NodePath.join(base, "runtime", "versions", baseline, QUALIFIED_RUNTIME_RECEIPT))};
      writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file, "utf8")), sourceSha:${JSON.stringify("7".repeat(40))}}));
    }

    if (${JSON.stringify(mode)} === "commit-then-rollback") {
      const NodeAssert = await import("node:assert/strict");
      const operationId = context.update.id;
      NodeAssert.equal(m.updateId, operationId);
      const queryId = 1;
      // The correlated reply fences the prepared handler's awaited cleanup and retention.
      const outcome = await new Promise(resolve => {
        const onOutcome = reply => {
          if (reply.type !== "update-outcome" || reply.operationId !== operationId || reply.queryId !== queryId) return;
          process.off("message", onOutcome);
          resolve(reply);
        };
        process.on("message", onOutcome);
        process.send({type:"reconcile-update", operationId, queryId});
      });
      NodeAssert.equal(outcome.outcome, "accepted");
      const committed = JSON.parse(readFileSync(${JSON.stringify(NodePath.join(base, "runtime", "service-state.json"))}, "utf8"));
      NodeAssert.equal(committed.update?.id, operationId);
      NodeAssert.equal(committed.update?.status, "committed");
      NodeAssert.equal(committed.activeVersion, ${JSON.stringify(target)});
      NodeAssert.equal(committed.update?.targetVersion, ${JSON.stringify(target)});
      const { protocol, payloadSha256, ...artifact } = JSON.parse(readFileSync(${JSON.stringify(NodePath.join(base, "runtime", "versions", target, QUALIFIED_RUNTIME_RECEIPT))}, "utf8"));
      const { currentQualifiedRuntimeBinding, stageQualifiedRuntime } = await import("${NodePath.join(import.meta.dirname, "qualifiedRuntime.ts")}");
      const { retainStagedSelection } = await import("${NodePath.join(import.meta.dirname, "../updates/stagedSelection.ts")}");
      const staged = await stageQualifiedRuntime({
        artifact: {...artifact, version:${JSON.stringify(laterTarget)}, sourceSha:${JSON.stringify("e".repeat(40))}, installedSourceSha:artifact.sourceSha, runId:102, payloadDirectory:${JSON.stringify(NodePath.join(base, "later-payload"))}},
        binding: await currentQualifiedRuntimeBinding(process.env.T3CODE_HOME, context.childVersion),
        validate: async () => {},
      });
      await retainStagedSelection(staged);
      process.send({type:"request-update", targetVersion:${JSON.stringify(laterTarget)}, dbPath:${JSON.stringify(dbPath)}, stagedHandle:staged.stagedHandle});
    } else if (${JSON.stringify(options.launcherHandoff !== undefined)}) process.send({type:"runtime-ready", childVersion:context.childVersion, queryId:1});
    else process.exit(0);
  });
  if (${JSON.stringify(options.cleanupFailure === true)}) {
    mkdirSync(${JSON.stringify(NodePath.join(base, "runtime", "db-backup"))} + "/" + context.update.id + "/database-shm");
  }
  process.send({type:"prepared", updateId:context.update.id, startupGateProtocol:1, qualified:receipt});
} else if (${JSON.stringify(options.handoffResume !== undefined)} && context.update?.status === "committed") {
  process.on("message", m => {
    if (m.type === "runtime-ready-accepted") process.exit(0);
  });
  if (${JSON.stringify(options.handoffResume === "healthy")}) process.send({type:"runtime-ready", childVersion:context.childVersion, queryId:1});
  setInterval(() => {}, 1000);
} else if (context.update === undefined && ${JSON.stringify(options.outcomeQueries === true)}) {
  const handle = readFileSync(${JSON.stringify(NodePath.join(base, "runtime", "test-handle"))}, "utf8");
  const operationId = "12345678-1234-4234-8234-123456789abc";
  const outcomes = [];
  let rejection;
  process.on("message", m => {
    if (m.type === "update-accepted") writeFileSync(${JSON.stringify(NodePath.join(base, "runtime", "observed-active-launcher.json"))}, JSON.stringify(m));
    if (m.type === "update-rejected") rejection = m;
    if (m.type !== "update-outcome") return;
    outcomes.push(m);
    if (outcomes.length < 2) return;
    publishReply(${JSON.stringify(NodePath.join(base, "runtime", "outcomes.json"))}, { context, outcomes, rejection });
    if (rejection !== undefined) setImmediate(() => process.exit(0));
  });
  // Pipelined behind the request: IPC order puts both questions after its handler.
  process.send({type:"request-update", targetVersion:${JSON.stringify(target)}, dbPath:${JSON.stringify(dbPath)}, stagedHandle:handle, operationId});
  process.send({type:"reconcile-update", operationId, queryId:1});
  process.send({type:"reconcile-update", operationId:"42345678-1234-4234-8234-123456789abc", queryId:2});
  setInterval(() => {}, 1000);
} else if (context.update === undefined || (${JSON.stringify(options.previous !== undefined && options.recoveryOnly !== true)} && context.update.id === ${JSON.stringify(previousId)})) {
  const handle = readFileSync(${JSON.stringify(NodePath.join(base, "runtime", "test-handle"))}, "utf8");
  if (${JSON.stringify(options.delayedGracefulClose === true)}) process.once("SIGTERM", () => {
    setTimeout(() => {
      const db = new NodeSqlite.DatabaseSync(${JSON.stringify(dbPath)});
      try { db.exec("UPDATE marker SET value='gracefully-drained'"); } finally { db.close(); }
      process.exit(0);
    }, 10);
  });
  let rejections = 0;
  process.on("message", m => {if (m.type === "update-accepted") {
    const receiptPath = ${JSON.stringify(NodePath.join(base, "runtime", "observed-active-launcher.json"))};
    publishReply(receiptPath, {
      receipt: JSON.parse(readFileSync(${JSON.stringify(NodePath.join(base, "runtime", "jones-launcher-capability.json"))}, "utf8")), childPid:process.pid,
    });
  } else if (m.type === "update-rejected") {
    rejections += 1;
    if (${JSON.stringify(options.retryWithDifferentOperation === true)} && rejections === 1) {
      process.send({type:"request-update", targetVersion:${JSON.stringify(target)}, dbPath:${JSON.stringify(dbPath)}, stagedHandle:handle,
        operationId:"32345678-1234-4234-8234-123456789abc"});
      return;
    }
    writeFileSync(${JSON.stringify(NodePath.join(base, "runtime", "rejected.json"))}, JSON.stringify(m));
    setImmediate(() => {
      writeFileSync(${JSON.stringify(NodePath.join(base, "runtime", "old-child-survived.json"))}, JSON.stringify({pid:process.pid, context}));
      process.exit(0);
    });
  }});
  process.send({type:"request-update", targetVersion:${JSON.stringify(target)}, dbPath:${JSON.stringify(dbPath)}, stagedHandle:handle,
    ...(${JSON.stringify(options.historicalReceipt !== undefined && options.historicalReceipt !== "missing-child")} ? {qualifiedRecoveryProtocol:1} : {}),
    ...(${JSON.stringify(options.stateRecovery !== undefined)} ? {stateRecovery:${JSON.stringify(options.stateRecovery ?? "clone-or-copy")}} : {}),
    ...(${JSON.stringify(options.operationFailure !== undefined || options.afterOperationReserve !== undefined)} ? {operationId:"12345678-1234-4234-8234-123456789abc"} : {})});
  setInterval(() => {}, 1000);
} else {
  writeFileSync(${JSON.stringify(NodePath.join(base, "runtime", "restart-context.json"))}, JSON.stringify(context));
  process.exit(0);
}
`;
    const active = NodePath.join(base, "runtime", "versions", baseline);
    const payload = NodePath.join(base, "payload");
    for (const directory of [active, payload]) {
      await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
      await NodeFSP.writeFile(
        NodePath.join(directory, "t3"),
        child +
          (options.launcherHandoff === undefined
            ? ""
            : "\n// " + (directory === active ? "baseline" : "target") + "\n"),
        { mode: 0o755 },
      );
    }
    if (mode === "commit-then-rollback") {
      const laterPayload = NodePath.join(base, "later-payload");
      await NodeFSP.mkdir(laterPayload, { mode: 0o700 });
      await NodeFSP.writeFile(
        NodePath.join(laterPayload, "t3"),
        child.replaceAll(target, laterTarget).replaceAll("a".repeat(40), "e".repeat(40)),
        { mode: 0o755 },
      );
    }
    const metadata: Omit<QualifiedRuntimeReceipt, "payloadSha256"> = {
      protocol: 1,
      repository: "Jones-Systems/Jones-Code",
      channel: "jones-main",
      version: baseline,
      sourceSha: "c".repeat(40),
      sourceTree: "b".repeat(40),
      installedSourceSha: "d".repeat(40),
      workflow:
        fixturePlatform === "darwin"
          ? ".github/workflows/artifact-desktop-mac.yml"
          : ".github/workflows/artifact-cli-linux.yml",
      runId: 100,
      runAttempt: 1,
      artifactId: 99,
      artifactDigest: `sha256:${"e".repeat(64)}`,
      archiveSha256: "f".repeat(64),
      platform: fixturePlatform,
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher fixture must match the native host running its controlled executable.
      architecture: NodeOS.arch() === "arm64" ? "arm64" : "x64",
    };
    await NodeFSP.writeFile(
      NodePath.join(active, QUALIFIED_RUNTIME_RECEIPT),
      JSON.stringify({ ...metadata, payloadSha256: await qualifiedPayloadDigest(active) }),
      { mode: 0o600 },
    );
    await NodeFSP.writeFile(NodePath.join(active, ".install-complete"), baseline);
    if (options.olderLauncher !== undefined) {
      const older = NodePath.join(base, "runtime", "versions", options.olderLauncher);
      await NodeFSP.mkdir(older, { mode: 0o700 });
      await NodeFSP.writeFile(NodePath.join(older, "t3"), child + "\n// older\n", { mode: 0o755 });
      await NodeFSP.writeFile(
        NodePath.join(older, QUALIFIED_RUNTIME_RECEIPT),
        JSON.stringify({
          ...metadata,
          version: options.olderLauncher,
          sourceSha: "7".repeat(40),
          payloadSha256: await qualifiedPayloadDigest(older),
        }),
        { mode: 0o600 },
      );
      await NodeFSP.writeFile(NodePath.join(older, ".install-complete"), options.olderLauncher);
    }
    const { protocol: _protocol, ...candidate } = metadata;
    const artifact = {
      ...candidate,
      version: target,
      sourceSha: "a".repeat(40),
      installedSourceSha: metadata.sourceSha,
      runId: 101,
      payloadDirectory: payload,
    };
    if (options.historicalReceipt !== undefined)
      await enrollQualifiedRuntime({
        artifact: { ...artifact, installedSourceSha: "9".repeat(40) },
        baseDir: base,
        host: { platform: metadata.platform, architecture: metadata.architecture },
        validate: async () => {},
      });
    const privateHandle = options.privateStage === true ? NodeCrypto.randomUUID() : undefined;
    if (privateHandle !== undefined) {
      const scratch = await NodeFSP.mkdtemp(NodePath.join(base, "fixture-reserve-"));
      await reserveStageStorage(
        base,
        scratch,
        1,
        {
          handle: privateHandle,
          version: target,
          mode: "private",
        },
        scratch,
      );
    }
    const staged = await stageQualifiedRuntime({
      ...(privateHandle === undefined ? {} : { stagedHandle: privateHandle, privateStage: true }),
      artifact,
      binding: await currentQualifiedRuntimeBinding(base, baseline),
      validate: async () => {},
    });
    await retainStagedSelection(staged);
    await NodeFSP.writeFile(NodePath.join(base, "runtime", "test-handle"), staged.stagedHandle);
    const statePath = NodePath.join(base, "runtime", "service-state.json");
    let previousUpdate;
    if (options.previous !== undefined) {
      const previousQualified =
        options.previous === "committed"
          ? {
              ...staged,
              receipt: {
                ...staged.receipt,
                version: baseline,
                sourceSha: metadata.sourceSha,
                installedSourceSha: metadata.installedSourceSha,
              },
              binding: {
                ...staged.binding,
                activeVersion: "0.0.0-preview.20261002.99",
                activeSourceSha: metadata.installedSourceSha,
              },
            }
          : staged;
      const generation = NodePath.join(base, "runtime", "db-backup", previousId);
      await NodeFSP.mkdir(generation, { recursive: true, mode: 0o700 });
      await NodeFSP.copyFile(dbPath, NodePath.join(generation, "database"));
      await NodeFSP.writeFile(
        NodePath.join(generation, "paired-binding.json"),
        JSON.stringify(
          options.previousFault === "binding"
            ? {}
            : { transactionId: previousId, qualified: previousQualified },
        ),
      );
      await NodeFSP.writeFile(NodePath.join(generation, "paired-settings.json"), "[]");
      await NodeFSP.writeFile(NodePath.join(generation, "resume-dispatched.json"), "keep");
      await NodeFSP.writeFile(NodePath.join(generation, "unknown-extra"), "keep");
      if (options.previousFault === "directory")
        await NodeFSP.mkdir(NodePath.join(generation, "database-shm"));
      if (options.previousFault === "restore-intent")
        await NodeFSP.writeFile(NodePath.join(generation, ".database-restore.json"), "{}");
      if (options.previous === "rolled-back") {
        const source = NodePath.join(generation, "database");
        const temporary = `${dbPath}.restore-${NodeCrypto.createHash("sha256").update(source).digest("hex").slice(0, 16)}`;
        await NodeFSP.writeFile(
          NodePath.join(generation, ".database-restore.json"),
          JSON.stringify({ source, target: dbPath, temporary }),
        );
        await NodeFSP.writeFile(
          NodePath.join(generation, ".database-restore.json.complete"),
          JSON.stringify({ device: "0", inode: "0" }),
        );
        await NodeFSP.writeFile(NodePath.join(generation, ".restore-pending"), "");
      }
      previousUpdate = {
        id: previousId,
        fromVersion: previousQualified.binding.activeVersion,
        targetVersion: previousQualified.receipt.version,
        qualified: previousQualified,
        ...(options.previous === "accepted"
          ? { status: "pending" as const, phase: "accepted" as const, dbPath }
          : { status: options.previous }),
      };
    }
    await writeServiceState(statePath, {
      protocol: 4,
      activeVersion: baseline,
      ...(previousUpdate === undefined ? {} : { update: previousUpdate }),
    });
    await options.beforeLaunch?.(base, staged);
    const launcherVersion = options.olderLauncher ?? baseline;
    if (options.launcherHandoff !== undefined)
      await bootstrapLauncherPointer(
        base,
        launcherVersion,
        "[Service]\nExecStart=synthetic-retained\n",
      );
    let reservations = 0;
    let preparedRead = 0;
    const preparedClock = options.preparedClock;
    const now =
      preparedClock === undefined
        ? options.now
        : () => {
            // The trial sends prepared only after this selection is durable.
            const state = parseServiceState(NodeFS.readFileSync(statePath, "utf8"));
            if (state?.update?.status !== "pending" || state.update.phase !== "trial-ready")
              return 0;
            const read = preparedClockReads[preparedRead++];
            return read === undefined ? 0 : preparedClock(read, statePath);
          };
    const launcher = new Launcher(base, await readServiceState(statePath), {
      ...(options.launcherHandoff === undefined
        ? {}
        : {
            launcherVersion,
            handoffProcessesQuiet: async () => options.launcherHandoff !== "defer",
          }),
      ...(options.startupGateProtocol === "missing" ? {} : { startupGateProtocol: 1 as const }),
      ...(options.backupAdapter === undefined ? {} : { backupAdapter: options.backupAdapter }),
      ...(options.recoveryIO === undefined ? {} : { recoveryIO: options.recoveryIO }),
      ...(options.operationFailure === undefined && options.afterOperationReserve === undefined
        ? {}
        : {
            updateOperationIO: {
              archive:
                options.operationFailure === "archive"
                  ? async () => {
                      throw Object.assign(new Error("fixture archive EIO"), { code: "EIO" });
                    }
                  : archiveUpdateOperation,
              reserve: async (...args: Parameters<typeof reserveUpdateOperation>) => {
                await reserveUpdateOperation(...args);
                await options.afterOperationReserve?.(args[0]);
                if (options.operationFailure === "reserve" && ++reservations === 1) {
                  // A receipt can exist even though its final durability step failed.
                  throw Object.assign(new Error("fixture reserve fsync EIO"), { code: "EIO" });
                }
              },
            },
          }),
      ...(now === undefined ? {} : { now }),
      ...(options.stateDirOwnerPollMs === undefined
        ? {}
        : { stateDirOwnerPollMs: options.stateDirOwnerPollMs }),
      ...(options.preparedTimeoutMs === undefined
        ? {}
        : { preparedTimeoutMs: options.preparedTimeoutMs }),
    });
    onLauncher?.(launcher);
    const unchangedLive =
      options.recoveryOnly ||
      (options.previous === "committed" && options.previousFault !== undefined)
        ? await Promise.all(
            [
              dbPath,
              NodePath.join(userdata, "settings.json"),
              NodePath.join(userdata, "environment-id"),
            ].map(async (path) => ({
              path,
              bytes: await NodeFSP.readFile(path),
              stat: await NodeFSP.stat(path, { bigint: true }),
            })),
          )
        : [];
    // Captured children exit or are reaped before the launcher settles; cleanup never polls by process name.
    const previousHome = process.env.T3CODE_HOME;
    let launcherFailure: unknown;
    try {
      if (options.productionMain) process.env.T3CODE_HOME = base;
      const run = () =>
        (options.productionMain ? main() : launcher.run()).then(
          () => {
            if (options.launcherHandoff !== "accept" && options.stoppedByTest !== true)
              throw new Error("Unexpected launcher completion");
          },
          (cause: unknown) => {
            launcherFailure = cause;
          },
        );
      if (options.advanceHandoff !== undefined)
        await runWithAdvancedHandoff(
          base,
          run,
          options.advanceHandoff === true ? undefined : options.advanceHandoff,
          options.outcomeQueries
            ? "outcomes.json"
            : options.retirementRace
              ? "retirement-result.json"
              : undefined,
        );
      else await run();
    } finally {
      if (options.productionMain) {
        if (previousHome === undefined) delete process.env.T3CODE_HOME;
        else process.env.T3CODE_HOME = previousHome;
      }
    }
    for (const file of unchangedLive) {
      const stat = await NodeFSP.stat(file.path, { bigint: true });
      assert.equal(stat.dev, file.stat.dev);
      assert.equal(stat.ino, file.stat.ino);
      assert.deepEqual(await NodeFSP.readFile(file.path), file.bytes);
    }
    await body(base, launcherFailure);
  } finally {
    await NodeFSP.rm(allocated, { recursive: true, force: true });
    await NodeAssert.rejects(NodeFSP.lstat(allocated), { code: "ENOENT" });
  }
}

async function assertRecoveryPayloadRemoved(base: string, updateId: string) {
  const backup = NodePath.join(base, "runtime", "db-backup", updateId);
  for (const name of [
    "database",
    "database-wal",
    "database-shm",
    ...QUALIFIED_STARTUP_STATE_FILES,
  ]) {
    await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(backup, name)), { code: "ENOENT" });
  }
  if (NodeFS.existsSync(NodePath.join(backup, ".restore-pending"))) {
    const advanced = NodePath.join(backup, "advanced-state");
    assert.isTrue((await NodeFSP.lstat(advanced)).isDirectory());
    for (const name of ["rename-journal.json", "paired-settings.json"])
      assert.isTrue((await NodeFSP.lstat(NodePath.join(advanced, name))).isFile());
    for (const name of [
      "database",
      "database-wal",
      "database-shm",
      ...QUALIFIED_STARTUP_STATE_FILES,
    ])
      await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(advanced, name)), { code: "ENOENT" });
    for (const name of [".database-restore.json", ".database-restore.json.complete"])
      assert.isTrue((await NodeFSP.lstat(NodePath.join(backup, name))).isFile());
  }
  const directory = await NodeFSP.lstat(backup);
  assert.isTrue(directory.isDirectory());
  assert.isFalse(directory.isSymbolicLink());
  assert.equal(directory.mode & 0o777, 0o700);
  assert.isDefined(await readQualifiedBackupReceipt(base, updateId));
}

it.each(["commit", "rollback"] as const)(
  "F2 removes the recovery copy after a durable %s outcome",
  async (mode) => {
    await runScenario(
      mode,
      async (base) => {
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(state.update?.status, mode === "commit" ? "committed" : "rolled-back");
        assert.equal(
          readMarker(NodePath.join(base, "userdata", "statev2.sqlite")),
          mode === "commit" ? "after" : "before",
        );
        await assertRecoveryPayloadRemoved(base, state.update!.id);
        if (mode === "commit") {
          assert.deepEqual(
            JSON.parse(
              await NodeFSP.readFile(
                qualifiedResumeReservationPath(state.update!.startupReceipt!),
                "utf8",
              ),
            ),
            state.update!.startupReceipt,
          );
          await NodeAssert.rejects(
            assertQualifiedResumeUnreserved(state.update!.startupReceipt!),
            /already reserved/,
          );
        }
      },
      undefined,
      { advanceHandoff: true, reserveAfterCleanup: mode === "commit" },
    );
  },
);

it.each(["clone", "copy"] as const)(
  "F2 keeps the SQLite sentinel through a %s snapshot lifecycle",
  async (method) => {
    const flags: number[] = [];
    await runScenario(
      "commit",
      async (base, failure) => {
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(state.update?.status, "committed", String(failure));
        assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "after");
        assert.isTrue(flags.some((flag) => (flag & NodeFS.constants.COPYFILE_FICLONE_FORCE) !== 0));
        if (method === "copy") assert.include(flags, NodeFS.constants.COPYFILE_EXCL);
        await assertRecoveryPayloadRemoved(base, state.update!.id);
      },
      undefined,
      {
        advanceHandoff: true,
        backupAdapter: {
          availableBytes: async () => 100 * 1024 * 1024,
          copyFile: async (source, target, flag) => {
            flags.push(flag);
            if (method === "copy" && flag & NodeFS.constants.COPYFILE_FICLONE_FORCE)
              throw Object.assign(new Error("synthetic unsupported clone"), { code: "ENOTSUP" });
            await NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL);
          },
        },
      },
    );
  },
);

it.each(["archive", "reserve"] as const)(
  "keeps the active child and pointer unchanged when operation %s fails before acceptance",
  async (operationFailure) => {
    await runScenario(
      "commit",
      async (base, failure) => {
        const rejected = JSON.parse(
          await NodeFSP.readFile(NodePath.join(base, "runtime", "rejected.json"), "utf8"),
        );
        assert.match(rejected.reason, /^operation-reconciliation-required:/);
        assert.equal(rejected.operationId, "12345678-1234-4234-8234-123456789abc");
        const survived = JSON.parse(
          await NodeFSP.readFile(NodePath.join(base, "runtime", "old-child-survived.json"), "utf8"),
        );
        assert.equal(survived.context.childVersion, baseline);
        assert.isAbove(survived.pid, 0);
        assert.match(String(failure), /exited unexpectedly/);
        assert.deepEqual(
          await readServiceState(NodePath.join(base, "runtime", "service-state.json")),
          { protocol: 4, activeVersion: baseline },
        );
        assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
        await NodeAssert.rejects(
          NodeFSP.access(NodePath.join(base, "runtime", "observed-active-launcher.json")),
          { code: "ENOENT" },
        );
        assert.deepEqual(await NodeFSP.readdir(NodePath.join(base, "runtime", "db-backup")), []);
        const reserved = NodePath.join(
          base,
          "runtime",
          "jones-update-operations",
          `${rejected.operationId}.json`,
        );
        if (operationFailure === "reserve") {
          await NodeFSP.access(reserved);
          // The refusal proved the reservation can never start.
          assert.equal(
            (await reconcileUpdateOperation(base, rejected.operationId, undefined)).state,
            "rejected",
          );
        } else await NodeAssert.rejects(NodeFSP.access(reserved), { code: "ENOENT" });
      },
      undefined,
      { operationFailure },
    );
  },
);

it("admits a different operation once the refused reservation is recorded as rejected", async () => {
  const first = "12345678-1234-4234-8234-123456789abc";
  const second = "32345678-1234-4234-8234-123456789abc";
  await runScenario(
    "commit",
    async (base, failure) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.update?.id, second, String(failure));
      assert.equal(state.update?.status, "committed");
      assert.equal((await reconcileUpdateOperation(base, first, state.update)).state, "rejected");
      assert.equal((await reconcileUpdateOperation(base, second, state.update)).state, "committed");
      assert.deepEqual(
        (await NodeFSP.readdir(NodePath.join(base, "runtime", "jones-update-operations"))).sort(),
        [`${first}.json`, `${first}.outcome.json`, `${second}.json`],
      );
    },
    undefined,
    { advanceHandoff: true, operationFailure: "reserve", retryWithDifferentOperation: true },
  );
});

it("a fresh launcher records only an abandoned reservation as rejected", async () => {
  const accepted = "12345678-1234-4234-8234-123456789abc";
  const abandoned = "52345678-1234-4234-8234-123456789abc";
  await runScenario(
    "commit",
    async (base) => {
      const statePath = NodePath.join(base, "runtime", "service-state.json");
      const state = await readServiceState(statePath);
      assert.equal(state.update?.id, accepted);
      // A launcher that died between reserving and accepting left only this reservation.
      await reserveUpdateOperation(base, abandoned, {
        environmentId: "synthetic-jones-environment",
        currentVersion: target,
        expectedInstalledSource: "a".repeat(40),
        targetSource: "e".repeat(40),
        stagedHandle: "62345678-1234-4234-8234-123456789abc",
        baseDir: base,
        dbPath: NodePath.join(base, "userdata", "statev2.sqlite"),
        targetVersion: laterTarget,
      });
      assert.equal(
        (await reconcileUpdateOperation(base, abandoned, state.update)).state,
        "blocked",
      );
      await NodeAssert.rejects(
        new Launcher(base, state, { startupGateProtocol: 1 }).run(),
        /Active child exited unexpectedly/,
      );
      const recovered = await readServiceState(statePath);
      assert.equal(
        (await reconcileUpdateOperation(base, abandoned, recovered.update)).state,
        "rejected",
      );
      // The operation native state names is never rejected, even without an outcome receipt.
      assert.equal(
        (await reconcileUpdateOperation(base, accepted, recovered.update)).state,
        "committed",
      );
      assert.deepEqual(
        (await NodeFSP.readdir(NodePath.join(base, "runtime", "jones-update-operations"))).sort(),
        [`${accepted}.json`, `${abandoned}.json`, `${abandoned}.outcome.json`],
      );
    },
    undefined,
    { advanceHandoff: true, afterOperationReserve: () => {} },
  );
});

it("answers a pipelined outcome question only after the slow Install it follows is accepted", async () => {
  const operationId = "12345678-1234-4234-8234-123456789abc";
  let window: string | undefined;
  await runScenario(
    "commit",
    async (base, failure) => {
      const { outcomes, rejection } = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "outcomes.json"), "utf8"),
      );
      // HFR-440-F1: the receipts alone showed a reservation without an outcome.
      assert.equal(window, "blocked");
      assert.isUndefined(rejection);
      assert.deepEqual(outcomes, [
        { type: "update-outcome", operationId, queryId: 1, outcome: "accepted" },
        {
          type: "update-outcome",
          operationId: "42345678-1234-4234-8234-123456789abc",
          queryId: 2,
          outcome: "rejected",
          reason: "The launcher holds no reservation for this operation.",
        },
      ]);
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.update?.id, operationId, String(failure));
      assert.equal(state.update?.status, "committed");
    },
    undefined,
    {
      advanceHandoff: true,
      outcomeQueries: true,
      afterOperationReserve: async (baseDir) => {
        window = await observeSlowReservationDurability(baseDir, operationId);
      },
    },
  );
});

it("answers rejected, durably, for an Install refused after its reservation", async () => {
  const operationId = "12345678-1234-4234-8234-123456789abc";
  let clock = 0;
  await runScenario(
    "commit",
    async (base) => {
      const { outcomes, rejection, context } = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "outcomes.json"), "utf8"),
      );
      assert.equal(context.updateOutcomeProtocol, 1);
      assert.match(rejection.reason, /^request-expired:/);
      assert.equal(outcomes[0].outcome, "rejected");
      assert.equal(outcomes[0].queryId, 1);
      assert.equal(outcomes[1].outcome, "rejected");
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.update, undefined);
      assert.equal(
        (await reconcileUpdateOperation(base, operationId, undefined)).state,
        "rejected",
      );
      await NodeAssert.rejects(
        NodeFSP.access(NodePath.join(base, "runtime", "observed-active-launcher.json")),
      );
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
    },
    undefined,
    {
      outcomeQueries: true,
      now: () => clock,
      afterOperationReserve: () => {
        clock += 60_000;
      },
    },
  );
});

it("waits for graceful child drain before capturing the rollback database", async () => {
  let snapshot: unknown;
  await runScenario(
    "commit",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.update?.status, "committed");
      assert.equal(snapshot, "gracefully-drained");
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "after");
    },
    undefined,
    {
      advanceHandoff: true,
      delayedGracefulClose: true,
      backupAdapter: {
        availableBytes: async () => 100 * 1024 * 1024,
        copyFile: async (source, target, flags) => {
          if (source.endsWith("statev2.sqlite")) snapshot = readMarker(source);
          await NodeFSP.copyFile(source, target, flags);
        },
      },
    },
  );
});

it("commits a qualified trial and retains the resume guard after snapshot cleanup", async () => {
  await runScenario(
    "commit",
    async (base) => {
      for (const [role, childVersion] of [
        ["active", baseline],
        ["trial", target],
      ] as const) {
        const observed = JSON.parse(
          await NodeFSP.readFile(
            NodePath.join(base, "runtime", `observed-${role}-launcher.json`),
            "utf8",
          ),
        );
        assert.deepEqual(observed.receipt, {
          schema: 1,
          baseDir: base,
          launcherVersion: packageJson.version,
          launcherPid: process.pid,
          launcherProtocol: 4,
          privateStageProtocol: 1,
          qualifiedUpdatesProtocol: 1,
          startupGateProtocol: 1,
          updateSettlementProtocol: 1,
          signedMacBuildProtocol: 1,
          childPid: observed.childPid,
          childVersion,
        });
      }
      await NodeAssert.rejects(
        NodeFSP.access(NodePath.join(base, "runtime", "jones-launcher-capability.json")),
      );
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, target);
      assert.equal(state.update?.status, "committed");
      assert.equal(state.update?.startupReceipt?.startupGateProtocol, 1);
      await assertRecoveryPayloadRemoved(base, state.update!.id);
      const digestTimingPath = NodePath.join(
        base,
        "runtime",
        "jones-update-timing",
        `${state.update!.id}.json`,
      );
      const digestTimingBytes = await NodeFSP.readFile(digestTimingPath, "utf8");
      const digestTiming = JSON.parse(digestTimingBytes);
      assert.equal(digestTiming.operationId, state.update!.id);
      for (const role of ["staging", "launcher-activation"])
        assert.equal(
          digestTiming.records.filter(
            (record: { role: string; runtime: string; result: string }) =>
              record.role === role && record.runtime === target && record.result === "match",
          ).length,
          1,
          JSON.stringify({ role, records: digestTiming.records }),
        );

      const timing = await readQualifiedBackupReceipt(base, state.update!.id);
      assert.isNumber(timing?.copyMs);
      assert.isNumber(timing?.syncMs);
      assert.isAtLeast(timing!.copyMs!, 0);
      assert.isAtLeast(timing!.syncMs!, 0);
      assert.isAtMost(timing!.copyMs! + timing!.syncMs!, timing!.durationMs);
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "after");
      await NodeFSP.access(NodePath.join(base, "runtime", "versions", baseline, "t3"));
      const reservation = qualifiedResumeReservationPath(state.update!.startupReceipt!);
      assert.deepEqual(
        JSON.parse(await NodeFSP.readFile(reservation, "utf8")),
        state.update!.startupReceipt,
      );
      const statePath = NodePath.join(base, "runtime", "service-state.json");
      const beforeRecovery = await NodeFSP.readFile(statePath, "utf8");
      const beforeReservation = await NodeFSP.readFile(reservation, "utf8");
      await NodeAssert.rejects(
        assertQualifiedResumeUnreserved(state.update!.startupReceipt!),
        /already reserved/,
      );
      await NodeAssert.rejects(
        new Launcher(base, state, {
          startupGateProtocol: 1,
        }).run(),
        /Active child exited unexpectedly/,
      );
      assert.equal(await NodeFSP.readFile(statePath, "utf8"), beforeRecovery);
      assert.equal(await NodeFSP.readFile(reservation, "utf8"), beforeReservation);
      const restarted = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "restart-context.json"), "utf8"),
      );
      assert.equal(restarted.childVersion, target);
      assert.equal(restarted.update.status, "committed");
      assert.equal(restarted.startupGateProtocol, 1);
      assert.equal(await NodeFSP.readFile(digestTimingPath, "utf8"), digestTimingBytes);
    },
    undefined,
    { advanceHandoff: true },
  );
});

it("holds a stale child transaction until the lifetime owner releases the home", async () => {
  await runScenario(
    "stale-child",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, baseline);
      assert.equal(state.update?.status, "pending");
      assert.equal(state.update?.startupReceipt, undefined);
      const backup = NodePath.join(base, "runtime", "db-backup", state.update!.id);
      assert.equal(readMarker(NodePath.join(backup, "database")), "before");
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "after");
      await NodeAssert.rejects(NodeFSP.access(NodePath.join(backup, "resume-dispatched.json")));
      const statePath = NodePath.join(base, "runtime", "service-state.json");
      const beforeRecovery = await NodeFSP.readFile(statePath, "utf8");
      const owner = new NodeSqlite.DatabaseSync(
        NodePath.join(base, "userdata", "server-owner.sqlite"),
      );
      owner.exec("BEGIN EXCLUSIVE;");
      try {
        await NodeAssert.rejects(
          new Launcher(base, state, { startupGateProtocol: 1 }).run(),
          /state-dir-owned/,
        );
        assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "after");
        assert.equal(readMarker(NodePath.join(backup, "database")), "before");
      } finally {
        owner.close();
      }
      assert.equal(await NodeFSP.readFile(statePath, "utf8"), beforeRecovery);
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "after");
      await NodeAssert.rejects(
        new Launcher(base, state, {
          startupGateProtocol: 1,
        }).run(),
        /Active child exited unexpectedly/,
      );
      const recovered = await readServiceState(statePath);
      assert.equal(recovered.activeVersion, baseline);
      assert.equal(recovered.update?.status, "rolled-back");
      assert.equal(
        recovered.update?.status === "pending" ? undefined : recovered.update?.reason,
        "launcher-restarted",
      );
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
      await assertRecoveryPayloadRemoved(base, state.update!.id);
    },
    undefined,
    { advanceHandoff: true },
  );
});

it("rejects insufficient copy capacity before accepting Install or stopping the active child", async () => {
  await runScenario(
    "commit",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.update, undefined);
      assert.equal(state.activeVersion, baseline);
      const rejected = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "rejected.json"), "utf8"),
      );
      assert.match(rejected.reason, /recovery-capacity/);
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
      assert.deepEqual(await NodeFSP.readdir(NodePath.join(base, "runtime", "db-backup")), []);
    },
    undefined,
    {
      backupAdapter: {
        availableBytes: async (directory) => {
          const userdata = NodePath.resolve(directory, "../../userdata");
          let bytes = 0;
          for (const name of [
            "statev2.sqlite",
            "statev2.sqlite-wal",
            "statev2.sqlite-shm",
            ...QUALIFIED_STARTUP_STATE_FILES,
          ]) {
            bytes += await NodeFSP.stat(NodePath.join(userdata, name)).then(
              (stat) => stat.size,
              (cause) => {
                if (cause.code === "ENOENT") return 0;
                throw cause;
              },
            );
          }
          return 2 * bytes + Math.ceil(0.05 * bytes) + 1024 * 1024 - 1;
        },
        copyFile: async () => {
          throw Object.assign(new Error("synthetic unsupported clone"), { code: "ENOTSUP" });
        },
      },
    },
  );
});

serialIt("binds the qualified startup gate through production main", async () => {
  await runScenario(
    "commit",
    async (base, launcherFailure) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(
        state.activeVersion,
        target,
        `Launcher failure: ${String(launcherFailure)}; state: ${JSON.stringify(state)}`,
      );
      assert.equal(state.update?.status, "committed");
    },
    undefined,
    { advanceHandoff: true, productionMain: true },
  );
});

it("rejects a staged Install when the launcher's startup gate is absent", async () => {
  await runScenario(
    "commit",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.update, undefined);
      const rejected = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "rejected.json"), "utf8"),
      );
      assert.match(rejected.reason, /bootstrap-required/);
    },
    undefined,
    { startupGateProtocol: "missing" },
  );
});

it("reports a candidate's bound migration refusal before accepting or stopping the server", async () => {
  await runScenario("blocked-candidate", async (base) => {
    const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
    assert.equal(state.update, undefined);
    assert.equal(state.activeVersion, baseline);
    const rejected = JSON.parse(
      await NodeFSP.readFile(NodePath.join(base, "runtime", "rejected.json"), "utf8"),
    );
    assert.equal(rejected.reason, "candidate-older-than-database");
    assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
    await NodeAssert.rejects(NodeFSP.access(NodePath.join(base, "runtime", "db-backup")));
  });
});

it("promotes a private stage only for an accepted Install, then commits the qualified trial", async () => {
  await runScenario(
    "commit",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, target);
      assert.equal(state.update?.status, "committed");
      assert.equal(state.update?.qualified?.privateStage, true);
      await NodeFSP.access(NodePath.join(base, "runtime", "versions", target, ".install-complete"));
      await NodeAssert.rejects(
        NodeFSP.lstat(privateStagePath(base, state.update!.qualified!.stagedHandle)),
        { code: "ENOENT" },
      );
    },
    undefined,
    {
      advanceHandoff: true,
      privateStage: true,
      beforeLaunch: async (base, staged) => {
        await NodeAssert.rejects(
          NodeFSP.lstat(NodePath.join(base, "runtime", "versions", target)),
          {
            code: "ENOENT",
          },
        );
        await NodeFSP.access(
          NodePath.join(privateStagePath(base, staged.stagedHandle), ".install-complete"),
        );
      },
    },
  );
});

it("settles a busy private-stage promotion on restart and admits a fresh Install", async () => {
  let lock: NodeSqlite.DatabaseSync | undefined;
  try {
    await runScenario(
      "commit",
      async (base, failure) => {
        assert.match(String(failure), /Another updater already owns this home/);
        const statePath = NodePath.join(base, "runtime", "service-state.json");
        const accepted = await readServiceState(statePath);
        assert.equal(accepted.update?.status, "pending");
        assert.equal(accepted.activeVersion, baseline);
        const failedId = accepted.update!.id;
        assert.equal((await readUpdateOperationCause(base, failedId))?.step, "reverify");
        // The fenced old server does not outlive the refused promotion.
        const observed = JSON.parse(
          await NodeFSP.readFile(
            NodePath.join(base, "runtime", "observed-active-launcher.json"),
            "utf8",
          ),
        );
        NodeAssert.throws(() => process.kill(observed.childPid, 0), { code: "ESRCH" });
        await NodeAssert.rejects(
          NodeFSP.lstat(NodePath.join(base, "runtime", "versions", target)),
          {
            code: "ENOENT",
          },
        );

        lock?.close();
        lock = undefined;
        await NodeAssert.rejects(
          new Launcher(base, accepted, { startupGateProtocol: 1 }).run(),
          /Active child exited unexpectedly/,
        );
        const failed = await readServiceState(statePath);
        assert.equal(failed.update?.status, "failed");
        assert.equal(
          failed.update?.status === "pending" ? undefined : failed.update?.reason,
          "launcher-restarted",
        );
        assert.equal(failed.activeVersion, baseline);
        assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
        assert.equal(
          (await readUpdateOperationSettlement(base, failedId))?.basis,
          "launcher-recorded",
        );
        const restarted = JSON.parse(
          await NodeFSP.readFile(NodePath.join(base, "runtime", "restart-context.json"), "utf8"),
        );
        assert.equal(restarted.childVersion, baseline);

        await NodeFSP.writeFile(NodePath.join(base, "runtime", "retry-settled"), "");
        // The fixture child ignores acceptance on this retry, so its handoff advances once armed.
        await rejectsWithAdvancedHandoff(
          base,
          new Launcher(base, failed, { startupGateProtocol: 1 }),
          /Active child exited unexpectedly/,
          ["armed"],
        );
        const final = await readServiceState(statePath);
        const rejectionPath = NodePath.join(base, "runtime", "settlement-rejection-2.json");
        assert.equal(
          final.update?.status,
          "committed",
          NodeFS.existsSync(rejectionPath)
            ? await NodeFSP.readFile(rejectionPath, "utf8")
            : "Fresh Install must commit",
        );
        assert.equal(final.update?.id, "32345678-1234-4234-8234-123456789abc");
        assert.equal(final.activeVersion, target);
        await NodeFSP.access(
          NodePath.join(base, "runtime", "versions", target, ".install-complete"),
        );
      },
      undefined,
      {
        advanceHandoff: true,
        privateStage: true,
        settlementRetry: true,
        afterOperationReserve: () => undefined,
        beforeLaunch: async (base) => {
          // Another process, such as the preparation sweep, holds the runtime lock throughout.
          lock = new NodeSqlite.DatabaseSync(
            NodePath.join(base, "runtime", "qualified-runtime-lock.sqlite"),
          );
          lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
        },
      },
    );
  } finally {
    lock?.close();
  }
});

it("waits for a briefly held runtime lock before promoting an accepted private stage", async () => {
  let lock: NodeSqlite.DatabaseSync | undefined;
  let releaser: NodeJS.Timeout | undefined;
  try {
    await runScenario(
      "commit",
      async (base, failure) => {
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(
          state.update?.status,
          "committed",
          `Launcher failure: ${String(failure)}; state: ${JSON.stringify(state)}`,
        );
        assert.isUndefined(lock, "The lock must be released while promotion waits");
        assert.equal(state.activeVersion, target);
      },
      undefined,
      {
        advanceHandoff: true,
        privateStage: true,
        beforeLaunch: async (base) => {
          lock = new NodeSqlite.DatabaseSync(
            NodePath.join(base, "runtime", "qualified-runtime-lock.sqlite"),
          );
          lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
          const receipt = NodePath.join(base, "runtime", "observed-active-launcher.json");
          // Release one second after the advanced handoff starts promotion.
          // oxlint-disable-next-line effecttsgo/global-timers -- The fixture acts on the detached launcher's real clock.
          releaser = setInterval(() => {
            if (!NodeFS.existsSync(receipt)) return;
            clearInterval(releaser);
            // oxlint-disable-next-line effecttsgo/global-timers -- The fixture acts on the detached launcher's real clock.
            releaser = setTimeout(() => {
              lock?.close();
              lock = undefined;
            }, 1_000);
          }, 10);
        },
      },
    );
  } finally {
    if (releaser !== undefined) clearTimeout(releaser);
    lock?.close();
  }
});

it("promotes a private stage when the active child exits during the handoff delay", async () => {
  let killer: NodeJS.Timeout | undefined;
  try {
    await runScenario(
      "commit",
      async (base, failure) => {
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(
          state.update?.status,
          "committed",
          `Launcher failure: ${String(failure)}; state: ${JSON.stringify(state)}`,
        );
        assert.equal(state.activeVersion, target);
        await NodeFSP.access(
          NodePath.join(base, "runtime", "versions", target, ".install-complete"),
        );
        await NodeAssert.rejects(
          NodeFSP.lstat(privateStagePath(base, state.update!.qualified!.stagedHandle)),
          { code: "ENOENT" },
        );
      },
      undefined,
      {
        privateStage: true,
        beforeLaunch: async (base) => {
          const receipt = NodePath.join(base, "runtime", "observed-active-launcher.json");
          // The active child records acceptance; kill it well inside the 2-second delay.
          // oxlint-disable-next-line effecttsgo/global-timers -- The fixture acts on the detached launcher's real clock.
          killer = setInterval(() => {
            let pid: number;
            try {
              pid = JSON.parse(NodeFS.readFileSync(receipt, "utf8")).childPid;
            } catch {
              return;
            }
            clearInterval(killer);
            killer = undefined;
            process.kill(pid, "SIGKILL");
          }, 10);
        },
      },
    );
  } finally {
    if (killer !== undefined) clearInterval(killer);
  }
});

it("leaves a rejected private candidate out of the public cache and keeps the active runtime", async () => {
  await runScenario(
    "blocked-candidate",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.update, undefined);
      assert.equal(state.activeVersion, baseline);
      await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(base, "runtime", "versions", target)), {
        code: "ENOENT",
      });
      const handle = await NodeFSP.readFile(NodePath.join(base, "runtime", "test-handle"), "utf8");
      await NodeFSP.access(privateStagePath(base, handle));
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
    },
    undefined,
    { privateStage: true },
  );
});

it("rolls back an accepted private stage and preserves the previous runtime and database", async () => {
  await runScenario(
    "rollback",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, baseline);
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(state.update?.qualified?.privateStage, true);
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
      await NodeFSP.access(
        NodePath.join(base, "runtime", "versions", baseline, ".install-complete"),
      );
      await NodeFSP.access(NodePath.join(base, "runtime", "versions", target, ".install-complete"));
    },
    undefined,
    { advanceHandoff: true, privateStage: true },
  );
});

it("F2 resumes an interrupted restore marker before starting the previous runtime", async () => {
  await runScenario(
    "stale-child",
    async (base) => {
      const statePath = NodePath.join(base, "runtime", "service-state.json");
      const state = await readServiceState(statePath);
      const backup = NodePath.join(base, "runtime", "db-backup", state.update!.id);
      const advanced = NodePath.join(backup, "advanced-state");
      const database = NodePath.join(base, "userdata", "statev2.sqlite");
      await NodeFSP.mkdir(advanced, { mode: 0o700 });
      const names = ["database", ...QUALIFIED_STARTUP_STATE_FILES];
      const entries = [];
      for (const name of names) {
        const source = name === "database" ? database : NodePath.join(base, "userdata", name);
        const stat = await NodeFSP.stat(source, { bigint: true }).catch(
          (cause: NodeJS.ErrnoException) => {
            if (cause.code === "ENOENT") return undefined;
            throw cause;
          },
        );
        if (stat !== undefined)
          entries.push({ name, device: stat.dev.toString(), inode: stat.ino.toString() });
      }
      await NodeFSP.writeFile(
        NodePath.join(advanced, "rename-journal.json"),
        JSON.stringify(entries),
      );
      await NodeFSP.writeFile(NodePath.join(backup, ".restore-pending"), "");
      await NodeFSP.rename(database, NodePath.join(advanced, "database"));
      await NodeFSP.copyFile(NodePath.join(backup, "database"), database);
      await NodeAssert.rejects(
        new Launcher(base, state, {
          startupGateProtocol: 1,
        }).run(),
        /Active child exited unexpectedly/,
      );
      const recovered = await readServiceState(statePath);
      assert.equal(recovered.update?.status, "rolled-back");
      assert.equal(readMarker(database), "before");
      assert.equal(
        await NodeFSP.readFile(NodePath.join(base, "userdata", "settings.json"), "utf8"),
        "before-settings",
      );
      await assertRecoveryPayloadRemoved(base, state.update!.id);
      const restarted = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "restart-context.json"), "utf8"),
      );
      assert.equal(restarted.childVersion, baseline);
      assert.equal(restarted.update.status, "rolled-back");
    },
    undefined,
    { advanceHandoff: true },
  );
});

it("records stop intent during prepared validation before committing or granting qualified resume", async () => {
  let captured: Launcher | undefined;
  let stop: Promise<void> | undefined;
  await runScenario(
    "commit",
    async (base, failure) => {
      await stop;
      assert.match(String(failure), /Qualified child liveness or stop intent changed/);
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, baseline);
      assert.equal(state.update?.status, "pending");
      assert.equal(state.update?.startupReceipt, undefined);
      await NodeFSP.access(NodePath.join(base, "runtime", ".service-stopping"));
      await NodeAssert.rejects(
        NodeFSP.access(
          NodePath.join(base, "runtime", "db-backup", state.update!.id, "resume-dispatched.json"),
        ),
      );
    },
    (launcher) => {
      captured = launcher;
    },
    {
      advanceHandoff: true,
      preparedClock: (read) => {
        if (read === "validated") {
          if (captured === undefined) throw new Error("missing controlled launcher");
          stop = captured.stop("SIGTERM");
        }
        return 0;
      },
    },
  );
});

it("restores paired settings and SQLite before removing a failed trial snapshot", async () => {
  await runScenario(
    "rollback",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, baseline);
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
      assert.equal(
        await NodeFSP.readFile(NodePath.join(base, "userdata", "settings.json"), "utf8"),
        "before-settings",
      );
      assert.equal(
        await NodeFSP.lstat(NodePath.join(base, "userdata", "keybindings.json")).then(
          () => true,
          () => false,
        ),
        false,
      );
      await assertRecoveryPayloadRemoved(base, state.update!.id);
    },
    undefined,
    { advanceHandoff: true },
  );
});

it("does not accept an Install whose admission outlasted the server's exchange", async () => {
  let clock = 0;
  await runScenario(
    "commit",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.update, undefined);
      assert.equal(state.activeVersion, baseline);
      const rejected = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "rejected.json"), "utf8"),
      );
      assert.match(rejected.reason, /^request-expired:/);
      await NodeAssert.rejects(
        NodeFSP.access(NodePath.join(base, "runtime", "observed-active-launcher.json")),
      );
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
    },
    undefined,
    // Past the launcher's 25s exchange fence, but inside the 30s window in which an
    // unkeyed request still gets its rejection; later, upstream sends no reply.
    { now: () => (++clock === 1 ? 0 : 27_000) },
  );
});

it("preserves the active child and records the reservation rejected when receipt preparation expires the exchange", async () => {
  let clock = 0;
  await runScenario(
    "commit",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, baseline);
      assert.equal(state.update, undefined);
      const rejected = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "rejected.json"), "utf8"),
      );
      const operationId = "12345678-1234-4234-8234-123456789abc";
      assert.match(rejected.reason, /^request-expired:/);
      assert.equal(rejected.operationId, operationId);
      const reservation = await readOperationReservation(base, operationId);
      assert.equal(reservation?.binding.currentVersion, baseline);
      assert.equal(reservation?.binding.targetVersion, target);
      assert.equal(reservation?.binding.expectedInstalledSource, "c".repeat(40));
      assert.equal(
        (await reconcileUpdateOperation(base, operationId, state.update)).state,
        "rejected",
      );
      const survived = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "old-child-survived.json"), "utf8"),
      );
      assert.equal(survived.context.childVersion, baseline);
      await NodeAssert.rejects(
        NodeFSP.access(NodePath.join(base, "runtime", "observed-active-launcher.json")),
      );
      assert.deepEqual(await NodeFSP.readdir(NodePath.join(base, "runtime", "db-backup")), []);
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
    },
    undefined,
    {
      now: () => clock,
      afterOperationReserve: () => {
        clock += 60_000;
      },
    },
  );
});

it("rolls back instead of committing a pointer after the prepared exchange expired", async () => {
  await runScenario(
    "commit",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, baseline);
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(
        state.update?.status === "pending" ? undefined : state.update?.reason,
        "prepared-exchange-expired",
      );
      assert.equal(state.update?.startupReceipt, undefined);
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
      await NodeAssert.rejects(
        NodeFSP.access(
          NodePath.join(base, "runtime", "db-backup", state.update!.id, "resume-dispatched.json"),
        ),
      );
    },
    undefined,
    { advanceHandoff: true, preparedClock: (read) => (read === "received" ? 0 : 60_000) },
  );
});

it.each(["missing-gate", "wrong-gate"] as const)(
  "rejects candidate %s before recording or launching a qualified transaction",
  async (mode) => {
    await runScenario(mode, async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, baseline);
      assert.equal(state.update, undefined);
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
      assert.equal(
        await NodeFSP.readFile(NodePath.join(base, "userdata", "settings.json"), "utf8"),
        "before-settings",
      );
      await NodeAssert.rejects(NodeFSP.access(NodePath.join(base, "runtime", "db-backup")));
      await NodeFSP.access(NodePath.join(base, "runtime", "test-handle"));
    });
  },
);

it.each(["accept-first", "retire-first"] as const)(
  "serializes actual IPC retirement against %s delivery",
  async (retirementRace) => {
    await runScenario(
      "commit",
      async (base) => {
        const result = JSON.parse(
          await NodeFSP.readFile(NodePath.join(base, "runtime", "retirement-result.json"), "utf8"),
        );
        assert.equal(result.retired, retirementRace === "retire-first");
        const handle = await NodeFSP.readFile(
          NodePath.join(base, "runtime", "test-handle"),
          "utf8",
        );
        if (retirementRace === "accept-first") {
          assert.match(result.reason, /may have been accepted/);
          await assertStageNotRevoked(base, handle);
        } else {
          for (const index of [1, 2]) {
            const rejected = JSON.parse(
              await NodeFSP.readFile(
                NodePath.join(base, "runtime", `late-rejection-${index}.json`),
                "utf8",
              ),
            );
            assert.match(rejected.reason, /durably retired/);
          }
          assert.equal(
            (await readServiceState(NodePath.join(base, "runtime", "service-state.json"))).update,
            undefined,
          );
          await NodeAssert.rejects(assertStageNotRevoked(base, handle), /durably retired/);
        }
        assert.equal(
          typeof (await NodeFSP.readFile(
            NodePath.join(base, "runtime", "versions", target, "t3"),
            "utf8",
          )),
          "string",
        );
      },
      undefined,
      { retirementRace, ...(retirementRace === "accept-first" ? { advanceHandoff: true } : {}) },
    );
  },
);

it("names the pointer-write failure and retains the pending pair", async () => {
  await runScenario(
    "commit",
    async (base, failure) => {
      assert.match(String(failure), /Qualified pointer commit failed at step pointer-write/);
      assert.match(String(failure), /EISDIR/);
      const state = await readServiceState(NodePath.join(base, "runtime", "before-commit.json"));
      assert.equal(state.activeVersion, baseline);
      assert.equal(state.update?.status, "pending");
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "after");
      assert.equal(
        readMarker(NodePath.join(base, "runtime", "db-backup", state.update!.id, "database")),
        "before",
      );
    },
    undefined,
    {
      advanceHandoff: true,
      preparedClock: (read, statePath) => {
        if (read === "before-pointer-write") {
          // Preserve the pending selection after the lease has re-read it.
          NodeFS.renameSync(
            statePath,
            NodePath.join(NodePath.dirname(statePath), "before-commit.json"),
          );
          NodeFS.mkdirSync(statePath);
        }
        return 0;
      },
    },
  );
});

it("F2 restores the SQLite sentinel after a prepared timeout and removes the snapshot", async () => {
  await runScenario(
    "timeout",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, baseline);
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(
        state.update?.status === "pending" ? undefined : state.update?.reason,
        "prepared-timeout",
      );
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
      await assertRecoveryPayloadRemoved(base, state.update!.id);
    },
    undefined,
    { advanceHandoff: true, preparedTimeoutMs: 1000 },
  );
});

it("keeps a durable commit and its resume guard when recovery payload cleanup fails", async () => {
  const { output, restore } = captureStderr();
  try {
    await runScenario(
      "commit",
      async (base, failure) => {
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(state.activeVersion, target);
        assert.equal(state.update?.status, "committed");
        assert.match(String(failure), /Active child exited unexpectedly/);
        assert.notMatch(String(failure), /Qualified pointer commit failed/);
        assert.include(output.join(""), "Recovery payload cleanup did not finish");
        assert.deepEqual(
          JSON.parse(
            await NodeFSP.readFile(
              qualifiedResumeReservationPath(state.update!.startupReceipt!),
              "utf8",
            ),
          ),
          state.update!.startupReceipt,
        );
        await NodeAssert.rejects(
          assertQualifiedResumeUnreserved(state.update!.startupReceipt!),
          /already reserved/,
        );
        assert.isTrue(
          (
            await NodeFSP.lstat(
              NodePath.join(base, "runtime", "db-backup", state.update!.id, "database-shm"),
            )
          ).isDirectory(),
        );
      },
      undefined,
      { advanceHandoff: true, cleanupFailure: true },
    );
  } finally {
    restore();
  }
});

it("reports launcher drift when a qualified trial becomes active", async () => {
  const { output, restore } = captureStderr();
  try {
    await runScenario(
      "commit",
      async (base) => {
        assert.equal(
          (await readServiceState(NodePath.join(base, "runtime", "service-state.json")))
            .activeVersion,
          target,
        );
        assert.include(
          output.join(""),
          `Launcher ${packageJson.version} is supervising server ${target}.`,
        );
        assert.include(output.join(""), "planned restart");
      },
      undefined,
      { advanceHandoff: true },
    );
  } finally {
    restore();
  }
});

it("rolls back a later failed trial in the launcher that committed its predecessor", async () => {
  await runScenario(
    "commit-then-rollback",
    async (base, failure) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, target, String(failure));
      assert.equal(state.update?.targetVersion, laterTarget);
      assert.equal(state.update?.status, "rolled-back", String(failure));
      assert.match(String(failure), /Active child exited unexpectedly/);
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "after");
      const restarted = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "restart-context.json"), "utf8"),
      );
      assert.equal(restarted.childVersion, target);
      assert.equal(restarted.update.status, "rolled-back");
    },
    undefined,
    { advanceHandoff: ["receipt", "armed"] },
  );
});

it.each(["committed", "rolled-back"] as const)(
  "retries the previous %s payload before new Install capacity checks",
  async (previous) => {
    let capacityObserved = false;
    await runScenario(
      "commit",
      async (base, failure) => {
        assert.match(String(failure), /Active child exited unexpectedly/);
        assert.isTrue(capacityObserved);
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(state.update?.status, "committed");
        assert.notEqual(state.update?.id, previousId);
        const generation = NodePath.join(base, "runtime", "db-backup", previousId);
        await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(generation, "database")), {
          code: "ENOENT",
        });
        for (const name of [
          "paired-binding.json",
          "paired-settings.json",
          "resume-dispatched.json",
          "unknown-extra",
        ])
          assert.isTrue((await NodeFSP.lstat(NodePath.join(generation, name))).isFile());
        if (previous === "rolled-back") {
          assert.isTrue(
            (
              await NodeFSP.lstat(NodePath.join(generation, ".database-restore.json.complete"))
            ).isFile(),
          );
          assert.isTrue(
            (await NodeFSP.lstat(NodePath.join(generation, ".restore-pending"))).isFile(),
          );
        }
      },
      undefined,
      {
        advanceHandoff: true,
        previous,
        backupAdapter: {
          copyFile: async (source, target) =>
            NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL),
          availableBytes: async (directory) => {
            const generation = NodePath.join(directory, previousId);
            assert.isTrue((await NodeFSP.lstat(generation)).isDirectory());
            await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(generation, "database")), {
              code: "ENOENT",
            });
            capacityObserved = true;
            return Number.MAX_SAFE_INTEGER;
          },
        },
      },
    );
  },
);

it.each(["directory", "binding", "restore-intent"] as const)(
  "refuses a new Install and preserves the active child on prior cleanup %s",
  async (previousFault) => {
    await runScenario(
      "commit",
      async (base, failure) => {
        assert.match(String(failure), /Active child exited unexpectedly/);
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(state.update?.id, previousId);
        assert.equal(state.activeVersion, baseline);
        const rejection = JSON.parse(
          await NodeFSP.readFile(NodePath.join(base, "runtime", "rejected.json"), "utf8"),
        );
        assert.match(
          rejection.reason,
          /^recovery-cleanup-required: .*the current server remains active/,
        );
        const category = {
          directory: "unsafe-payload",
          binding: "binding-mismatch",
          "restore-intent": "restore-intent-unexpected",
        }[previousFault];
        assert.include(rejection.reason, `(${category})`);
        const survivor = JSON.parse(
          await NodeFSP.readFile(NodePath.join(base, "runtime", "old-child-survived.json"), "utf8"),
        );
        assert.equal(survivor.context.childVersion, baseline);
        assert.equal(survivor.context.update.id, previousId);
        assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
        assert.equal(
          readMarker(NodePath.join(base, "runtime", "db-backup", previousId, "database")),
          "before",
        );
      },
      undefined,
      { previous: "committed", previousFault },
    );
  },
);

it("leaves a previous failed generation held while permitting a later Install", async () => {
  await runScenario(
    "commit",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.update?.status, "committed");
      assert.notEqual(state.update?.id, previousId);
      assert.equal(
        readMarker(NodePath.join(base, "runtime", "db-backup", previousId, "database")),
        "before",
      );
    },
    undefined,
    { advanceHandoff: true, previous: "failed", previousFault: "restore-intent" },
  );
});

it.each([false, true])(
  "reconciles accepted pre-trial restart without changing live state (restore intent: %s)",
  async (hold) => {
    await runScenario(
      "commit",
      async (base, failure) => {
        assert.match(String(failure), /Active child exited unexpectedly/);
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(state.update?.id, previousId);
        assert.equal(state.update?.status, "failed");
        assert.equal(
          state.update?.status === "pending" ? undefined : state.update?.reason,
          "launcher-restarted",
        );
        assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
        const generation = NodePath.join(base, "runtime", "db-backup", previousId);
        if (hold) assert.equal(readMarker(NodePath.join(generation, "database")), "before");
        else
          await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(generation, "database")), {
            code: "ENOENT",
          });
        assert.isTrue(
          (await NodeFSP.lstat(NodePath.join(generation, "paired-binding.json"))).isFile(),
        );
      },
      undefined,
      {
        previous: "accepted",
        recoveryOnly: true,
        ...(hold ? { previousFault: "restore-intent" } : {}),
      },
    );
  },
);

it("settles a pre-trial re-verification failure before admitting a fresh Install ID", async () => {
  let original: Buffer | undefined;
  await runScenario(
    "commit",
    async (base, failure) => {
      assert.match(String(failure), /payload|digest/i);
      const statePath = NodePath.join(base, "runtime", "service-state.json");
      const accepted = await readServiceState(statePath);
      assert.equal(accepted.update?.status, "pending");
      const failedId = accepted.update!.id;
      await NodeFSP.writeFile(NodePath.join(base, "runtime", "versions", target, "t3"), original!);
      const recover = new Launcher(base, accepted, { startupGateProtocol: 1 });
      await NodeAssert.rejects(recover.run(), /Active child exited unexpectedly/);
      const failed = await readServiceState(statePath);
      assert.equal(failed.update?.status, "failed");
      assert.equal(failed.activeVersion, baseline);
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
      const settled = await readUpdateOperationSettlement(base, failedId);
      assert.equal(settled?.basis, "launcher-recorded");
      assert.equal((await readUpdateOperationCause(base, failedId))?.step, "reverify");
      await NodeFSP.writeFile(NodePath.join(base, "runtime", "retry-settled"), "");
      // The fixture child ignores acceptance on this retry, so its handoff advances once armed.
      await rejectsWithAdvancedHandoff(
        base,
        new Launcher(base, failed, { startupGateProtocol: 1 }),
        /Active child exited unexpectedly/,
        ["armed"],
      );
      const final = await readServiceState(statePath);
      const rejectionPath = NodePath.join(base, "runtime", "settlement-rejection-2.json");
      assert.equal(
        final.update?.status,
        "committed",
        NodeFS.existsSync(rejectionPath)
          ? await NodeFSP.readFile(rejectionPath, "utf8")
          : "Fresh Install must commit",
      );
      assert.equal(final.update?.id, "32345678-1234-4234-8234-123456789abc");
      const rejected = JSON.parse(
        await NodeFSP.readFile(
          NodePath.join(base, "runtime", "settlement-rejection-1.json"),
          "utf8",
        ),
      );
      assert.equal(rejected.operationId, failedId);
      assert.equal((await reconcileUpdateOperation(base, failedId, final.update)).state, "blocked");
    },
    undefined,
    {
      advanceHandoff: true,
      settlementRetry: true,
      afterOperationReserve: async (base) => {
        const entry = NodePath.join(base, "runtime", "versions", target, "t3");
        original = await NodeFSP.readFile(entry);
        await NodeFSP.appendFile(entry, "\n// synthetic changed payload\n");
      },
    },
  );
});

it.each(["reverify", "backup", "ownership", "cause-write"] as const)(
  "retains a qualified %s failure without changing live state and settles on restart",
  async (step) => {
    const injected = Object.assign(new Error("synthetic preparation failure at /private/fixture"), {
      code: "EIO",
    });
    await runScenario(
      "commit",
      async (base, failure) => {
        assert.equal(failure, injected);
        const statePath = NodePath.join(base, "runtime", "service-state.json");
        const accepted = await readServiceState(statePath);
        assert.equal(accepted.update?.status, "pending");
        const id = accepted.update!.id;
        const cause = await readUpdateOperationCause(base, id);
        if (step === "cause-write") assert.isUndefined(cause);
        else {
          assert.equal(cause?.step, step);
          assert.equal(cause?.code, "EIO");
          assert.notInclude(cause!.message, "/private/fixture");
        }
        await NodeAssert.rejects(
          new Launcher(base, accepted, { startupGateProtocol: 1 }).run(),
          /Active child exited unexpectedly/,
        );
        const failed = await readServiceState(statePath);
        assert.equal(failed.update?.status, "failed");
        assert.equal(failed.activeVersion, baseline);
        assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
        const settlement = await readUpdateOperationSettlement(base, id);
        assert.equal(settlement?.basis, "launcher-recorded");
        assert.isFalse(
          NodeFS.existsSync(NodePath.join(base, "runtime", "db-backup", id, "database")),
        );
        if (settlement?.basis !== "retired-exception")
          assert.equal(settlement?.evidence.cause, cause?.message ?? null);
      },
      undefined,
      {
        advanceHandoff: true,
        afterOperationReserve: async () => {},
        ...(step === "backup"
          ? {
              backupAdapter: {
                availableBytes: async () => 100 * 1024 * 1024,
                copyFile: async (source, destination, flags) => {
                  if (source.endsWith("statev2.sqlite")) throw injected;
                  await NodeFSP.copyFile(source, destination, flags);
                },
              },
            }
          : {}),
        recoveryIO: {
          ...(step === "reverify" || step === "cause-write"
            ? {
                verify: async () => {
                  throw injected;
                },
              }
            : {}),
          ...(step === "ownership"
            ? {
                ownership: async () => {
                  throw injected;
                },
              }
            : {}),
          ...(step === "cause-write"
            ? {
                cause: async () => {
                  throw new Error("diagnostic write failure");
                },
              }
            : {}),
        },
      },
    );
  },
);

async function seedSettlementFixture(
  base: string,
  qualified: StagedQualifiedRuntime,
  pending = false,
  reason = "launcher-restarted",
  shape: { readonly reserve?: boolean; readonly generation?: boolean } = {},
) {
  if (shape.reserve !== false)
    await reserveUpdateOperation(base, previousId, operationBinding(qualified));
  const update = {
    id: previousId,
    fromVersion: baseline,
    targetVersion: target,
    qualified,
    ...(pending
      ? { status: "pending" as const, phase: "accepted" as const, dbPath: qualified.binding.dbPath }
      : { status: "failed" as const, reason }),
  };
  const state: ServiceState = { protocol: 4, activeVersion: baseline, update };
  const backup = NodePath.join(base, "runtime", "db-backup", previousId);
  await NodeFSP.mkdir(shape.generation === false ? NodePath.dirname(backup) : backup, {
    recursive: true,
    mode: 0o700,
  });
  if (shape.generation !== false) {
    await NodeFSP.copyFile(qualified.binding.dbPath, NodePath.join(backup, "database"));
    await NodeFSP.writeFile(
      NodePath.join(backup, "paired-binding.json"),
      JSON.stringify({ transactionId: previousId, qualified }),
      { mode: 0o600 },
    );
  }
  await writeServiceState(NodePath.join(base, "runtime", "service-state.json"), state);
  return state;
}

it.each([
  "outcome",
  "cleanup",
  "written",
  "file-synced",
  "linked",
  "directory-synced",
  "native-state",
] as const)(
  "repeats the durable pre-trial settlement prefix after interruption at %s",
  async (phase) => {
    const interrupted = new Error(`synthetic interruption after ${phase}`);
    await runScenario(
      "commit",
      async (base, failure) => {
        assert.equal(failure, interrupted);
        const statePath = NodePath.join(base, "runtime", "service-state.json");
        const before = await readServiceState(statePath);
        assert.equal(before.update?.status, phase === "native-state" ? "failed" : "pending");
        const outcomePath = NodePath.join(
          base,
          "runtime",
          "jones-update-operations",
          `${previousId}.outcome.json`,
        );
        const outcomeBytes = await NodeFSP.readFile(outcomePath);
        assert.equal(JSON.parse(outcomeBytes.toString()).status, "failed");
        assert.notProperty(JSON.parse(outcomeBytes.toString()), "reason");
        await NodeAssert.rejects(
          new Launcher(base, before, { startupGateProtocol: 1 }).run(),
          /Active child exited unexpectedly/,
        );
        const after = await readServiceState(statePath);
        assert.equal(after.update?.status, "failed");
        assert.equal(after.activeVersion, baseline);
        assert.deepEqual(await NodeFSP.readFile(outcomePath), outcomeBytes);
        assert.equal(
          (await readUpdateOperationSettlement(base, previousId))?.basis,
          "launcher-recorded",
        );
        assert.isFalse(
          NodeFS.existsSync(NodePath.join(base, "runtime", "db-backup", previousId, "database")),
        );
        assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
      },
      undefined,
      {
        beforeLaunch: async (base, qualified) => {
          await seedSettlementFixture(base, qualified, true);
        },
        recoveryIO: {
          ...(phase === "outcome"
            ? {
                failedOutcome: async (...args: Parameters<typeof writeFailedUpdateOperation>) => {
                  await writeFailedUpdateOperation(...args);
                  throw interrupted;
                },
              }
            : {}),
          ...(phase === "cleanup"
            ? {
                cleanup: async (base, pending) => {
                  await removeQualifiedRecoveryPayload(
                    base,
                    pending.id,
                    pending.dbPath,
                    { transactionId: pending.id, qualified: pending.qualified },
                    "failed-before-trial",
                  );
                  throw interrupted;
                },
              }
            : {}),
          ...(["written", "file-synced", "linked", "directory-synced"].includes(phase)
            ? {
                settle: (base, receipt) =>
                  publishUpdateOperationSettlement(base, receipt, {
                    onPhase: async (current) => {
                      if (current === phase) throw interrupted;
                    },
                  }),
              }
            : {}),
          ...(phase === "native-state"
            ? {
                writeState: async (...args: Parameters<typeof writeServiceState>) => {
                  await writeServiceState(...args);
                  throw interrupted;
                },
              }
            : {}),
        },
      },
    );
  },
);

const reconciliationRequest = (requestId = "22345678-1234-4234-8234-123456789abc") => ({
  type: "reconcile-failed-update" as const,
  operationId: previousId,
  requestId,
});

it.each(["preimage", "published", "lock-release"] as const)(
  "reconciles admission failure with selection prefix %s",
  async (prefix) => {
    const operationId = "12345678-1234-4234-8234-123456789abc";
    let preimage: Buffer | undefined;
    let published = false;
    await runScenario(
      "commit",
      async (base, failure) => {
        const runtime = NodePath.join(base, "runtime");
        const selection = NodePath.join(runtime, "service-state.json");
        const selected = await readServiceState(selection);
        const evidence = await reconcileUpdateOperation(base, operationId, selected.update);
        if (prefix === "preimage") {
          assert.deepEqual(await NodeFSP.readFile(selection), preimage);
          assert.equal(evidence.state, "rejected");
          const response = JSON.parse(
            await NodeFSP.readFile(NodePath.join(runtime, "rejected.json"), "utf8"),
          );
          assert.equal(response.operationId, operationId);
          assert.isTrue(NodeFS.existsSync(NodePath.join(runtime, "old-child-survived.json")));
          return;
        }
        assert.match(
          String(failure),
          prefix === "lock-release"
            ? /Synthetic selection release failure/
            : /Service selection changed/,
        );
        assert.equal(selected.update?.id, operationId);
        assert.equal(selected.update?.status, "pending");
        assert.isFalse(NodeFS.existsSync(NodePath.join(runtime, "rejected.json")));
        assert.isFalse(NodeFS.existsSync(NodePath.join(runtime, "observed-active-launcher.json")));
        assert.equal(evidence.state, "pending");
        const reservationOnly = await reconcileUpdateOperation(base, operationId, undefined);
        assert.equal(reservationOnly.state, "blocked");
        if (reservationOnly.state === "blocked")
          assert.match(reservationOnly.reason ?? "", /no proven native outcome/);
        await NodeAssert.rejects(
          new Launcher(base, selected, { startupGateProtocol: 1 }).run(),
          /Active child exited unexpectedly/,
        );
        const recovered = await readServiceState(selection);
        assert.equal(recovered.activeVersion, baseline);
        assert.equal(recovered.update?.status, "failed");
        assert.equal(
          (await readUpdateOperationSettlement(base, operationId))?.basis,
          "launcher-recorded",
        );
        const restart = JSON.parse(
          await NodeFSP.readFile(NodePath.join(runtime, "restart-context.json"), "utf8"),
        );
        assert.equal(restart.childVersion, baseline);
      },
      undefined,
      {
        afterOperationReserve: async () => {},
        recoveryIO: {
          writeState: async (path, state) => {
            preimage = await NodeFSP.readFile(path);
            if (prefix === "preimage") throw new Error("Synthetic admission durability failure");
            await writeServiceState(path, state);
            if (prefix === "published") throw new Error("Synthetic admission durability failure");
            published = true;
          },
          selectionLock: async (path) => {
            const release = await acquireServiceSelectionLock(path);
            return () => {
              release();
              if (published && prefix === "lock-release") {
                published = false;
                throw new Error("Synthetic selection release failure");
              }
            };
          },
        },
      },
    );
  },
);

const stagingFixture = (base: string) =>
  NodePath.join(base, "runtime", "db-backup", `${previousId}.staging`);

/** What a launcher killed mid-copy leaves: a partly written snapshot, never live state. */
async function seedInterruptedSnapshot(base: string, qualified: StagedQualifiedRuntime) {
  const staging = stagingFixture(base);
  await NodeFSP.mkdir(NodePath.join(staging, "nested"), { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(NodePath.join(staging, "partial"), "retained");
  await NodeFSP.writeFile(NodePath.join(staging, "nested", "deeper"), "retained");
  await NodeFSP.writeFile(
    NodePath.join(staging, "paired-binding.json"),
    JSON.stringify({ transactionId: previousId, qualified }),
  );
  // A link inside it must never lead the cleanup to the live database it points at.
  await NodeFSP.symlink(qualified.binding.dbPath, NodePath.join(staging, "database-wal"));
}

const captureStderr = (onLine?: (line: string) => void) => {
  const scope = fixture.getStore()!;
  const output: string[] = [];
  scope.stderr = (line) => {
    output.push(line);
    onLine?.(line);
  };
  return {
    output,
    restore: () => {
      delete scope.stderr;
    },
  };
};

/**
 * Another Jones server (the desktop app) holds the home's ownership lock. It leaves the moment the
 * launcher reports that it is waiting, so the scenario needs no timing and cannot leave it held.
 */
function anotherServerOwnsHome() {
  let owner: NodeSqlite.DatabaseSync | undefined;
  const release = () => {
    owner?.close();
    owner = undefined;
  };
  const { output: logs, restore } = captureStderr((line) => {
    if (line.includes("owns this T3 home")) release();
  });
  return {
    logs,
    hold: (base: string) => {
      release();
      owner = new NodeSqlite.DatabaseSync(NodePath.join(base, "userdata", "server-owner.sqlite"));
      owner.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;");
    },
    restore: () => {
      release();
      restore();
    },
  };
}

it.each([
  { label: "reserved", reserve: true, generation: false },
  { label: "reserved beside a complete generation", reserve: true, generation: true },
  { label: "unreserved", reserve: false, generation: false },
] as const)(
  "settles an interrupted snapshot copy on restart and starts the previous server ($label)",
  async ({ reserve, generation }) => {
    const logs = captureStderr();
    try {
      await runScenario(
        "commit",
        async (base, failure) => {
          // The previous server was started (the fixture child exits on a settled state) rather
          // than the launcher failing on the leftover before settling.
          assert.match(String(failure), /Active child exited unexpectedly/);
          const statePath = NodePath.join(base, "runtime", "service-state.json");
          const state = await readServiceState(statePath);
          assert.equal(state.activeVersion, baseline);
          assert.equal(state.update?.status, "failed");
          assert.equal(
            state.update?.status === "failed" ? state.update.reason : undefined,
            "launcher-restarted",
          );
          const restartContext = JSON.parse(
            await NodeFSP.readFile(NodePath.join(base, "runtime", "restart-context.json"), "utf8"),
          );
          assert.equal(restartContext.update.status, "failed");
          await NodeAssert.rejects(NodeFSP.lstat(stagingFixture(base)), { code: "ENOENT" });
          if (reserve)
            assert.equal(
              (await readUpdateOperationSettlement(base, previousId))?.basis,
              "launcher-recorded",
            );
          // The live database was only linked to from inside the staging copy.
          assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
          assert.include(logs.output.join(""), "Discarded the incomplete snapshot copy");
          // A later restart sees a settled update and cannot fail on the old leftover again.
          await NodeAssert.rejects(
            new Launcher(base, state, { startupGateProtocol: 1 }).run(),
            /Active child exited unexpectedly/,
          );
          assert.equal((await readServiceState(statePath)).update?.status, "failed");
        },
        undefined,
        {
          // Asserts the live database, settings and environment id keep their file identity.
          recoveryOnly: true,
          beforeLaunch: async (base, qualified) => {
            await seedSettlementFixture(base, qualified, true, undefined, { reserve, generation });
            await seedInterruptedSnapshot(base, qualified);
          },
        },
      );
    } finally {
      logs.restore();
    }
  },
);

it("settles on restart even when the interrupted snapshot copy cannot be removed", async () => {
  const logs = captureStderr();
  try {
    await runScenario(
      "commit",
      async (base, failure) => {
        assert.match(String(failure), /Active child exited unexpectedly/);
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(state.update?.status, "failed");
        assert.equal(state.activeVersion, baseline);
        assert.equal(
          (await readUpdateOperationSettlement(base, previousId))?.basis,
          "launcher-recorded",
        );
        // The undeletable leftover is reported, left for an operator, and never read again.
        assert.equal(
          await NodeFSP.readFile(NodePath.join(stagingFixture(base), "partial"), "utf8"),
          "retained",
        );
        assert.include(logs.output.join(""), "could not be removed");
        assert.notInclude(logs.output.join(""), "Discarded the incomplete snapshot copy");
        assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
      },
      undefined,
      {
        recoveryOnly: true,
        beforeLaunch: async (base, qualified) => {
          await seedSettlementFixture(base, qualified, true, undefined, { generation: false });
          await seedInterruptedSnapshot(base, qualified);
        },
        recoveryIO: {
          discardStaging: async () => {
            throw Object.assign(new Error("fixture staging EBUSY"), { code: "EBUSY" });
          },
        },
      },
    );
  } finally {
    logs.restore();
  }
});

const launcherStatePath = (base: string) => NodePath.join(base, "runtime", "service-state.json");
const liveDatabase = (base: string) => NodePath.join(base, "userdata", "statev2.sqlite");
const recoveryGeneration = (base: string, updateId: string) =>
  NodePath.join(base, "runtime", "db-backup", updateId);

const until = (condition: () => Promise<boolean> | boolean, what: string) =>
  expect.poll(async () => condition(), { timeout: 10_000, interval: 25, message: what }).toBe(true);

/** A different Jones server (the desktop app) opens this home after the trial, saves work and exits. */
async function anotherServerSavesWork(base: string) {
  const database = new NodeSqlite.DatabaseSync(liveDatabase(base));
  try {
    database.exec("UPDATE marker SET value='desktop-work'");
  } finally {
    database.close();
  }
  await NodeFSP.writeFile(NodePath.join(base, "userdata", "settings.json"), "desktop-settings");
}

/**
 * Restart recovery of a trial-ready update after another server changed the state: the live state
 * and the snapshot both survive, the outcome is explicit, and nothing re-throws across restarts.
 */
async function assertRecoveryHoldsForAnotherWriter(
  base: string,
  interrupted: ServiceState,
  output: readonly string[],
  migrated = false,
  /** Another server holds the home when the held restart begins, until the launcher reports waiting. */
  ownerConflict = false,
) {
  const updateId = interrupted.update!.id;
  const generation = recoveryGeneration(base, updateId);
  await anotherServerSavesWork(base);
  const liveBefore = await NodeFSP.stat(liveDatabase(base), { bigint: true });
  const launcher = new Launcher(base, interrupted, { startupGateProtocol: 1 });
  const running = launcher.run();
  let held: ServiceState;
  try {
    await until(
      () => output.join("").includes("Qualified recovery remains held"),
      "the held recovery outcome",
    );
    held = await readServiceState(launcherStatePath(base));
  } finally {
    await launcher.stop("SIGTERM");
    await running;
  }
  assert.equal(held.activeVersion, baseline);
  assert.equal(held.update?.status, "failed");
  assert.equal(
    held.update?.status === "failed" ? held.update.reason : undefined,
    "intervening-writer",
  );
  assert.include(output.join(""), "The live state changed after the update trial ended");
  // Nothing was restored over the live state or moved out of the way.
  assert.equal(readMarker(liveDatabase(base)), "desktop-work");
  assert.equal(
    await NodeFSP.readFile(NodePath.join(base, "userdata", "settings.json"), "utf8"),
    "desktop-settings",
  );
  assert.equal(
    await NodeFSP.readFile(NodePath.join(base, "userdata", "keybindings.json"), "utf8"),
    "created-by-trial",
  );
  assert.equal((await NodeFSP.stat(liveDatabase(base), { bigint: true })).ino, liveBefore.ino);
  assert.equal(readMarker(NodePath.join(generation, "database")), "before");
  for (const name of ["advanced-state", ".restore-pending", ".database-restore.json"])
    await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(generation, name)), { code: "ENOENT" });
  if (!ownerConflict) {
    // A stop ends a check that never answers, long before the check's own limit.
    const scope = fixture.getStore()!;
    let check: NodeChildProcess.ChildProcess | undefined;
    scope.silentCheck = (child) => {
      check = child;
    };
    const stopped = new Launcher(base, held, { startupGateProtocol: 1 });
    const running = stopped.run();
    try {
      await until(() => check !== undefined, "the previous runtime's check");
      const stopping = stopped.stop("SIGTERM");
      await until(() => check?.killed === true, "the stop to end the check");
      await stopping;
    } finally {
      delete scope.silentCheck;
      check?.kill();
      await stopped.stop("SIGTERM");
      await running;
    }
  }
  const restarted = new Launcher(base, held, {
    startupGateProtocol: 1,
    ...(ownerConflict ? { stateDirOwnerPollMs: 10 } : {}),
  });
  // After a reboot, the readback below is the runtime's cold start on a busy host.
  fixture.getStore()!.coldStart = true;
  const childContext = NodePath.join(base, "runtime", "restart-context.json");
  const logStart = output.length;
  let anotherOwner: NodeSqlite.DatabaseSync | undefined;
  if (ownerConflict) {
    anotherOwner = new NodeSqlite.DatabaseSync(
      NodePath.join(base, "userdata", "server-owner.sqlite"),
    );
    anotherOwner.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;");
  }
  // The readback cannot run beside another owner. That is a wait, never a hold or a skipped check.
  const waitForOwner = async () => {
    if (anotherOwner === undefined) return;
    try {
      await until(
        () => output.slice(logStart).join("").includes("checks compatibility once it stops"),
        "the launcher to wait for the other owner",
      );
      assert.notInclude(output.slice(logStart).join(""), "Qualified recovery remains held");
      await NodeAssert.rejects(NodeFSP.lstat(childContext), { code: "ENOENT" });
    } finally {
      anotherOwner.close();
      anotherOwner = undefined;
    }
  };
  if (migrated) {
    const blocked = () =>
      output.slice(logStart).join("").includes("Candidate older than this database");
    const running = restarted.run();
    void running.catch(() => undefined);
    try {
      await waitForOwner();
      await until(
        () => blocked() || NodeFS.existsSync(childContext),
        "the launcher's restart decision",
      );
      assert.isTrue(blocked(), "The previous runtime must reject the migrated database");
      await NodeAssert.rejects(NodeFSP.lstat(childContext), { code: "ENOENT" });
    } finally {
      await restarted.stop("SIGTERM");
      await running;
    }
  } else {
    const running = restarted.run();
    void running.catch(() => undefined);
    await waitForOwner();
    await NodeAssert.rejects(running, /Active child exited unexpectedly/);
    assert.equal(JSON.parse(await NodeFSP.readFile(childContext, "utf8")).childVersion, baseline);
  }
  assert.deepEqual(await readServiceState(launcherStatePath(base)), held);
  assert.deepEqual(
    readMigrationPlan({ databasePath: liveDatabase(base), upstream: [trialMigration], jones: [] }),
    {
      status: "ready",
      migrationPlan: { pendingUpstream: migrated ? [] : [trialMigration[0]], pendingJones: [] },
    },
  );
  assert.equal(readMarker(liveDatabase(base)), "desktop-work");
  assert.equal(readMarker(NodePath.join(generation, "database")), "before");
}

// The held restart runs beside another owner: the launcher must wait for it, then perform the same
// hold assertions and compatibility readback that an uncontended restart performs.
it.each([{ migrated: false }, { migrated: true }])(
  "holds after an intervening writer and waits for another server before the restart's compatibility readback (trial migrated: $migrated)",
  async ({ migrated }) => {
    const logs = captureStderr();
    try {
      await runScenario(
        "stale-child",
        async (base) => {
          const state = await readServiceState(launcherStatePath(base));
          assert.equal(state.update?.status, "pending");
          // The launcher recorded what the trial left when it stopped that child.
          assert.isTrue(
            (
              await NodeFSP.lstat(
                NodePath.join(recoveryGeneration(base, state.update!.id), "trial-ended.json"),
              )
            ).isFile(),
          );
          assert.deepEqual(state.update?.migrationPlan, {
            pendingUpstream: migrated ? [trialMigration[0]] : [],
            pendingJones: [],
          });
          await assertRecoveryHoldsForAnotherWriter(base, state, logs.output, migrated, true);
        },
        undefined,
        { advanceHandoff: true, applyTrialMigration: migrated },
      );
    } finally {
      logs.restore();
    }
  },
);

it.each([
  { writer: "another server saved work", holds: true },
  { writer: "nothing wrote", holds: false },
] as const)("recovers a launcher stopped during the trial when $writer", async ({ holds }) => {
  const logs = captureStderr();
  let homeBase: string | undefined;
  let watcher: Promise<void> | undefined;
  try {
    await runScenario(
      "timeout",
      async (base) => {
        await watcher;
        const state = await readServiceState(launcherStatePath(base));
        assert.equal(state.update?.status, "pending");
        assert.equal(state.update?.status === "pending" ? state.update.phase : "", "trial-ready");
        assert.isTrue(
          (
            await NodeFSP.lstat(
              NodePath.join(recoveryGeneration(base, state.update!.id), "trial-ended.json"),
            )
          ).isFile(),
        );
        if (holds) return assertRecoveryHoldsForAnotherWriter(base, state, logs.output);
        await NodeAssert.rejects(
          new Launcher(base, state, { startupGateProtocol: 1 }).run(),
          /Active child exited unexpectedly/,
        );
        const recovered = await readServiceState(launcherStatePath(base));
        assert.equal(recovered.update?.status, "rolled-back");
        assert.equal(readMarker(liveDatabase(base)), "before");
        await assertRecoveryPayloadRemoved(base, state.update!.id);
        // A trial's own writes are discarded; nothing needs to be kept.
        await NodeAssert.rejects(
          NodeFSP.lstat(
            NodePath.join(
              recoveryGeneration(base, state.update!.id),
              "advanced-state-retained.json",
            ),
          ),
          { code: "ENOENT" },
        );
      },
      (launcher) => {
        watcher = (async () => {
          try {
            await until(async () => {
              if (homeBase === undefined) return false;
              const state = await readServiceState(launcherStatePath(homeBase));
              if (state.update?.status !== "pending" || state.update.phase !== "trial-ready")
                return false;
              try {
                return readMarker(liveDatabase(homeBase)) === "after";
              } catch {
                return false;
              }
            }, "the trial child to save its work");
          } finally {
            await launcher.stop("SIGTERM");
          }
        })();
      },
      {
        advanceHandoff: true,
        preparedTimeoutMs: 600_000,
        stoppedByTest: true,
        beforeLaunch: async (base) => {
          homeBase = base;
        },
      },
    );
  } finally {
    logs.restore();
  }
});

it("keeps what restart rollback replaces when nothing recorded who wrote last", async () => {
  const logs = captureStderr();
  try {
    await runScenario(
      "stale-child",
      async (base) => {
        const state = await readServiceState(launcherStatePath(base));
        const updateId = state.update!.id;
        const generation = recoveryGeneration(base, updateId);
        // A launcher killed outright never recorded the end of the trial.
        await NodeFSP.rm(NodePath.join(generation, "trial-ended.json"));
        await NodeAssert.rejects(
          new Launcher(base, state, { startupGateProtocol: 1 }).run(),
          /Active child exited unexpectedly/,
        );
        const recovered = await readServiceState(launcherStatePath(base));
        assert.equal(recovered.update?.status, "rolled-back");
        assert.equal(readMarker(liveDatabase(base)), "before");
        assert.include(logs.output.join(""), "Nothing recorded who last wrote the live state");
        const assertRetained = async () => {
          const advanced = NodePath.join(generation, "advanced-state");
          assert.equal(readMarker(NodePath.join(advanced, "database")), "after");
          assert.equal(
            await NodeFSP.readFile(NodePath.join(advanced, "settings.json"), "utf8"),
            "after-settings",
          );
          assert.isTrue(
            (
              await NodeFSP.lstat(NodePath.join(generation, "advanced-state-retained.json"))
            ).isFile(),
          );
        };
        await assertRetained();
        // The next Install's cleanup of this settled generation must not delete it either.
        await removeQualifiedRecoveryPayload(
          base,
          updateId,
          liveDatabase(base),
          { transactionId: updateId, qualified: state.update!.qualified },
          "rolled-back",
        );
        await assertRetained();
        assert.equal(readMarker(liveDatabase(base)), "before");
      },
      undefined,
      { advanceHandoff: true },
    );
  } finally {
    logs.restore();
  }
});

it("bounds per-child settlement replies without evicting an earlier request result", async () => {
  const requests = Array.from({ length: 257 }, () =>
    reconciliationRequest(NodeCrypto.randomUUID()),
  );
  requests.push(requests[0]!);
  await runScenario(
    "commit",
    async (base, failure) => {
      assert.match(String(failure), /Active child exited unexpectedly/);
      const { replies } = await readSettlementReplies(base);
      assert.equal(replies.length, 258);
      for (const reply of replies.slice(0, 256)) assert.equal(reply.reason, "not-found");
      assert.equal(replies[256].reason, "settlement-write-failed");
      assert.deepEqual(replies[257], replies[0]);
    },
    undefined,
    { settlementRequests: requests },
  );
});
const readSettlementReplies = async (base: string) =>
  JSON.parse(
    await NodeFSP.readFile(NodePath.join(base, "runtime", "settlement-replies.json"), "utf8"),
  );

it("serializes legacy reconciliation and returns the original reply for a repeated request ID", async () => {
  const first = reconciliationRequest();
  await runScenario(
    "commit",
    async (base, failure) => {
      assert.match(String(failure), /Active child exited unexpectedly/);
      const { context, replies } = await readSettlementReplies(base);
      assert.equal(context.updateSettlementProtocol, 1);
      assert.deepEqual(
        replies.map((reply: { result: string }) => reply.result),
        ["settled", "settled", "already-settled"],
      );
      assert.deepEqual(replies[0], replies[1]);
      assert.equal(
        (await readUpdateOperationSettlement(base, previousId))?.basis,
        "legacy-reconciled",
      );
      assert.isFalse(
        NodeFS.existsSync(NodePath.join(base, "runtime", "db-backup", previousId, "database")),
      );
      assert.equal(
        (await readServiceState(NodePath.join(base, "runtime", "service-state.json"))).update
          ?.status,
        "failed",
      );
    },
    undefined,
    {
      beforeLaunch: async (base, qualified) => {
        await seedSettlementFixture(base, qualified);
      },
      settlementRequests: [
        first,
        first,
        reconciliationRequest("32345678-1234-4234-8234-123456789abc"),
      ],
    },
  );
});

it("resumes a committed qualified service once another server that held its home exits", async () => {
  const other = anotherServerOwnsHome();
  try {
    await runScenario(
      "commit",
      async (base, failure) => {
        // The resumed server started; the fixture ends a settled record's server immediately.
        assert.match(String(failure), /Active child exited unexpectedly/);
        const output = other.logs.join("");
        assert.include(output, "owns this T3 home");
        assert.notInclude(output, "remains held");
        const resumed = JSON.parse(
          await NodeFSP.readFile(NodePath.join(base, "runtime", "restart-context.json"), "utf8"),
        );
        assert.equal(resumed.childVersion, baseline);
        assert.equal(resumed.update.status, "committed");
        assert.equal((await readServiceState(launcherStatePath(base))).update?.status, "committed");
      },
      undefined,
      {
        previous: "committed",
        recoveryOnly: true,
        stateDirOwnerPollMs: 10,
        beforeLaunch: async (base) => other.hold(base),
      },
    );
  } finally {
    other.restore();
  }
});

it("resumes the previous server after another server refuses a trial, then settles it and admits a fresh Install", async () => {
  const other = anotherServerOwnsHome();
  let handedOver = false;
  try {
    await runScenario(
      "commit",
      async (base, failure) => {
        assert.match(String(failure), /Active child exited unexpectedly/);
        const refused = await readServiceState(launcherStatePath(base));
        const failedId = "12345678-1234-4234-8234-123456789abc";
        assert.equal(refused.activeVersion, baseline);
        assert.equal(refused.update?.id, failedId);
        assert.equal(refused.update?.status, "failed");
        assert.equal(
          refused.update?.status === "failed" ? refused.update.reason : undefined,
          "state-dir-owned",
        );
        assert.include(other.logs.join(""), "owns this T3 home");
        // The previous server was started on the live state once the other owner left.
        const resumed = JSON.parse(
          await NodeFSP.readFile(NodePath.join(base, "runtime", "restart-context.json"), "utf8"),
        );
        assert.equal(resumed.childVersion, baseline);
        assert.equal(resumed.update.reason, "state-dir-owned");
        // The refused trial never opened state: nothing was restored, and the snapshot is kept.
        assert.equal(readMarker(liveDatabase(base)), "before");
        assert.equal(
          readMarker(NodePath.join(recoveryGeneration(base, failedId), "database")),
          "before",
        );
        const cause = await readUpdateOperationCause(base, failedId);
        assert.equal(cause?.step, "ownership");
        assert.equal(cause?.code, "state-dir-owned");
        await NodeAssert.rejects(
          assertNoUnreconciledUpdateOperations(base, refused.update),
          FailedOperationUnsettledError,
        );

        // Install alone stays refused while the failure is unsettled.
        await NodeFSP.writeFile(NodePath.join(base, "runtime", "retry-settled"), "");
        await NodeFSP.writeFile(NodePath.join(base, "runtime", "skip-reconcile"), "");
        await NodeAssert.rejects(
          new Launcher(base, refused, { startupGateProtocol: 1 }).run(),
          /Active child exited unexpectedly/,
        );
        const refusal = JSON.parse(
          await NodeFSP.readFile(NodePath.join(base, "runtime", "install-rejection.json"), "utf8"),
        );
        assert.match(refusal.reason, /^failed-operation-unsettled:/);
        assert.deepEqual(await readServiceState(launcherStatePath(base)), refused);

        // Reconcile settles it from the retained evidence, and the next Install commits.
        await NodeFSP.rm(NodePath.join(base, "runtime", "skip-reconcile"));
        // The fixture child ignores acceptance on this retry, so its handoff advances once armed.
        await rejectsWithAdvancedHandoff(
          base,
          new Launcher(base, refused, { startupGateProtocol: 1 }),
          /Active child exited unexpectedly/,
          ["armed"],
        );
        const reply = JSON.parse(
          await NodeFSP.readFile(NodePath.join(base, "runtime", "reconcile-reply.json"), "utf8"),
        );
        assert.equal(reply.result, "settled");
        const settled = await readUpdateOperationSettlement(base, failedId);
        assert.equal(settled?.basis, "legacy-reconciled");
        assert.equal(settled?.settlement, "no-effect");
        assert.isFalse(
          NodeFS.existsSync(NodePath.join(recoveryGeneration(base, failedId), "database")),
        );
        const final = await readServiceState(launcherStatePath(base));
        assert.equal(final.update?.status, "committed", JSON.stringify(final.update));
        assert.equal(final.update?.id, "32345678-1234-4234-8234-123456789abc");
        assert.equal(final.activeVersion, target);
      },
      undefined,
      {
        advanceHandoff: true,
        afterOperationReserve: () => undefined,
        stateDirOwnerPollMs: 10,
        reinstallAfterRefusal: true,
        recoveryIO: {
          // Another server takes the home as soon as the launcher's snapshot releases it.
          ownership: async (baseDir, body) => {
            const result = await withStoppedServerOwnership(baseDir, body);
            if (!handedOver) {
              handedOver = true;
              other.hold(baseDir);
            }
            return result;
          },
        },
      },
    );
  } finally {
    other.restore();
  }
});

it.each([
  ["state-dir-owned", ".restore-pending", "restore-pending"],
  ["state-dir-owned", "advanced-state", "trial-evidence-present"],
  ["state-dir-owned", "advanced-state-retained.json", "trial-evidence-present"],
  ["state-dir-owned", "resume-dispatched.json", "trial-evidence-present"],
  ["state-dir-owned", "trial-ended.json", "trial-evidence-present"],
  ["intervening-writer", undefined, "insufficient-evidence"],
] as const)("refuses to settle a %s failure beside %s", async (failure, marker, expected) => {
  await runScenario(
    "commit",
    async (base, launcherFailure) => {
      assert.match(String(launcherFailure), /Active child exited unexpectedly/);
      const { replies } = await readSettlementReplies(base);
      assert.equal(replies[0].result, "refused");
      assert.equal(replies[0].reason, expected);
      assert.isUndefined(await readUpdateOperationSettlement(base, previousId));
      // The retained snapshot and the live state are untouched.
      assert.equal(
        readMarker(NodePath.join(recoveryGeneration(base, previousId), "database")),
        "before",
      );
      assert.equal(readMarker(liveDatabase(base)), "before");
    },
    undefined,
    {
      settlementRequests: [reconciliationRequest()],
      beforeLaunch: async (base, qualified) => {
        await seedSettlementFixture(base, qualified, false, failure);
        if (marker !== undefined)
          await NodeFSP.writeFile(NodePath.join(recoveryGeneration(base, previousId), marker), "");
      },
    },
  );
});

it("reconciles an earlier launcher's stage-promotion failure so a fresh Install is admitted", async () => {
  await runScenario(
    "commit",
    async (base, failure) => {
      assert.match(String(failure), /Active child exited unexpectedly/);
      const { replies } = await readSettlementReplies(base);
      assert.deepEqual(
        replies.map((reply: { result: string }) => reply.result),
        ["settled"],
      );
      const settled = await readUpdateOperationSettlement(base, previousId);
      assert.equal(settled?.basis, "legacy-reconciled");
      assert.equal(settled?.settlement, "no-effect");
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.activeVersion, baseline);
      // The gate a fresh Install passes before acceptance.
      await assertNoUnreconciledUpdateOperations(base, state.update);
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
    },
    undefined,
    {
      privateStage: true,
      beforeLaunch: async (base, qualified) => {
        const state = await seedSettlementFixture(base, qualified, false, "stage-promotion-failed");
        await NodeAssert.rejects(
          assertNoUnreconciledUpdateOperations(base, state.update),
          FailedOperationUnsettledError,
        );
      },
      settlementRequests: [reconciliationRequest()],
    },
  );
});

it.each([
  "not-failed",
  "not-found",
  "insufficient-evidence",
  "restore-pending",
  "active-changed",
  "trial-evidence-present",
  "retired-evidence-mismatch",
  "settlement-write-failed",
] as const)("returns %s without claiming a legacy operation was settled", async (reason) => {
  await runScenario(
    "commit",
    async (base, failure) => {
      assert.match(String(failure), /Active child exited unexpectedly/);
      const { replies } = await readSettlementReplies(base);
      assert.deepEqual(replies, [
        {
          type: "update-reconciled",
          operationId: previousId,
          requestId: reconciliationRequest().requestId,
          result: "refused",
          reason,
        },
      ]);
      assert.isUndefined(await readUpdateOperationSettlement(base, previousId));
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
    },
    undefined,
    {
      settlementRequests: [
        reason === "retired-evidence-mismatch"
          ? {
              ...reconciliationRequest(),
              type: "record-retired-operation",
              retiredLocation: "../untrusted",
            }
          : reconciliationRequest(),
      ],
      settlementActiveDrift: reason === "active-changed",
      beforeLaunch: async (base, qualified) => {
        if (reason === "not-found" || reason === "retired-evidence-mismatch") return;
        const state = await seedSettlementFixture(base, qualified);
        const file = NodePath.join(base, "runtime", "service-state.json");
        if (reason === "not-failed")
          await writeServiceState(file, {
            ...state,
            update: { ...state.update!, status: "rolled-back" },
          });
        if (reason === "insufficient-evidence") {
          await archiveUpdateOperation(base, state.update);
          await writeServiceState(file, { protocol: 4, activeVersion: baseline });
        }
        if (reason === "restore-pending" || reason === "trial-evidence-present")
          await NodeFSP.writeFile(
            NodePath.join(
              base,
              "runtime",
              "db-backup",
              previousId,
              reason === "restore-pending" ? ".restore-pending" : "resume-dispatched.json",
            ),
            "",
          );
      },
      ...(reason === "settlement-write-failed"
        ? {
            recoveryIO: {
              settle: async () => {
                throw new Error("synthetic settlement EIO");
              },
            },
          }
        : {}),
    },
  );
});

it("retains a refusal for its request ID after evidence changes, then evaluates a new request", async () => {
  const first = reconciliationRequest();
  await runScenario(
    "commit",
    async (base) => {
      const { replies } = await readSettlementReplies(base);
      assert.deepEqual(replies[0], replies[1]);
      assert.equal(replies[0].reason, "restore-pending");
      assert.equal(replies[2].result, "settled");
    },
    undefined,
    {
      settlementRequests: [
        first,
        first,
        reconciliationRequest("32345678-1234-4234-8234-123456789abc"),
      ],
      clearRestoreAfterReply: true,
      beforeLaunch: async (base, qualified) => {
        await seedSettlementFixture(base, qualified);
        await NodeFSP.writeFile(
          NodePath.join(base, "runtime", "db-backup", previousId, ".restore-pending"),
          "",
        );
      },
    },
  );
});

it("records a retired-operation tombstone from exact retained copies and keeps its ID unavailable", async () => {
  const request = {
    ...reconciliationRequest(),
    type: "record-retired-operation" as const,
    retiredLocation: `retired/${previousId}`,
  };
  await runScenario(
    "commit",
    async (base) => {
      const { replies } = await readSettlementReplies(base);
      assert.deepEqual(
        replies.map((reply: { result: string }) => reply.result),
        ["settled", "settled", "already-settled", "refused"],
      );
      assert.equal(replies[3].reason, "retired-evidence-mismatch");
      assert.equal(
        (await readUpdateOperationSettlement(base, previousId))?.basis,
        "retired-exception",
      );
      const staged = JSON.parse(
        await NodeFSP.readFile(
          NodePath.join(base, "runtime", "retired", previousId, `${previousId}.json`),
          "utf8",
        ),
      );
      await NodeAssert.rejects(reserveUpdateOperation(base, previousId, staged.binding));
    },
    undefined,
    {
      settlementRequests: [
        request,
        request,
        { ...request, requestId: "32345678-1234-4234-8234-123456789abc" },
        {
          ...request,
          requestId: "42345678-1234-4234-8234-123456789abc",
          retiredLocation: "retired/different",
        },
      ],
      beforeLaunch: async (base, qualified) => {
        const state = await seedSettlementFixture(base, qualified);
        await archiveUpdateOperation(base, state.update);
        const retired = NodePath.join(base, "runtime", request.retiredLocation);
        await NodeFSP.mkdir(retired, { recursive: true, mode: 0o700 });
        for (const suffix of [".json", ".outcome.json"])
          await NodeFSP.rename(
            NodePath.join(base, "runtime", "jones-update-operations", previousId + suffix),
            NodePath.join(retired, previousId + suffix),
          );
        await writeServiceState(NodePath.join(base, "runtime", "service-state.json"), {
          protocol: 4,
          activeVersion: baseline,
        });
      },
    },
  );
});

it("does not clean a terminal generation during launcher startup", async () => {
  await runScenario(
    "commit",
    async (base) => {
      assert.equal(
        readMarker(NodePath.join(base, "runtime", "db-backup", previousId, "database")),
        "before",
      );
    },
    undefined,
    { previous: "committed", recoveryOnly: true },
  );
});

it.each(["commit", "rollback"] as const)(
  "preserves historical enrollment through supported %s",
  async (mode) => {
    await runScenario(
      mode,
      async (base) => {
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(state.activeVersion, mode === "commit" ? target : baseline);
        assert.equal(state.update?.status, mode === "commit" ? "committed" : "rolled-back");
        assert.equal(state.update?.qualified?.protocol, 2);
        const cached = JSON.parse(
          await NodeFSP.readFile(
            NodePath.join(base, "runtime", "versions", target, QUALIFIED_RUNTIME_RECEIPT),
            "utf8",
          ),
        );
        assert.equal(cached.installedSourceSha, "9".repeat(40));
        assert.deepEqual(state.update?.qualified?.receipt, cached);
        assert.equal(
          readMarker(NodePath.join(base, "userdata", "statev2.sqlite")),
          mode === "commit" ? "after" : "before",
        );
      },
      undefined,
      { advanceHandoff: true, historicalReceipt: "supported" },
    );
  },
);

it.each(["missing-child", "missing-target"] as const)(
  "refuses %s historical support before admission or child stop",
  async (historicalReceipt) => {
    await runScenario(
      "commit",
      async (base) => {
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(state.activeVersion, baseline);
        assert.equal(state.update, undefined);
        const rejected = JSON.parse(
          await NodeFSP.readFile(NodePath.join(base, "runtime", "rejected.json"), "utf8"),
        );
        assert.match(rejected.reason, /qualified-recovery-unsupported/);
        await NodeFSP.access(NodePath.join(base, "runtime", "old-child-survived.json"));
        assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
        await NodeAssert.rejects(NodeFSP.access(NodePath.join(base, "runtime", "db-backup")));
      },
      undefined,
      { historicalReceipt },
    );
  },
);

it("strict clone preflight refuses unsupported native storage before quiescing the active server", async () => {
  const flags: number[] = [];
  await runScenario(
    "commit",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.isUndefined(state.update);
      assert.equal(state.activeVersion, baseline);
      const refused = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "rejected.json"), "utf8"),
      );
      assert.match(refused.reason, /recovery-clone-unavailable/);
      const survived = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "old-child-survived.json"), "utf8"),
      );
      assert.equal(survived.context.stateRecoveryPolicyProtocol, 1);
      // The fixture's SIGTERM handler would change this value if shutdown had started.
      assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
      assert.deepEqual(await NodeFSP.readdir(NodePath.join(base, "runtime", "db-backup")), []);
    },
    undefined,
    {
      stateRecovery: "clone-required",
      delayedGracefulClose: true,
      backupAdapter: {
        availableBytes: async () => 2 * 1024 * 1024,
        copyFile: async (_source, _target, flag) => {
          flags.push(flag);
          throw Object.assign(new Error("synthetic unsupported"), { code: "ENOTSUP" });
        },
      },
    },
  );
  assert.equal(flags.length, 1);
  assert.isTrue(flags.every((flag) => !!(flag & NodeFS.constants.COPYFILE_FICLONE_FORCE)));
});

it("carries strict policy through the normal qualified trial and records the actual all-state clone method", async () => {
  const copied: string[] = [];
  await runScenario(
    "commit",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.update?.status, "committed");
      assert.equal(state.update?.stateRecovery, "clone-required");
      const receipt = await readQualifiedBackupReceipt(base, state.update!.id);
      assert.equal(receipt?.method, "clone");
      assert.isTrue(copied.includes("settings.json"));
      assert.isTrue(copied.includes("environment-id"));
      await assertRecoveryPayloadRemoved(base, state.update!.id);
    },
    undefined,
    {
      advanceHandoff: true,
      stateRecovery: "clone-required",
      backupAdapter: {
        availableBytes: async () => 2 * 1024 * 1024,
        copyFile: async (source, target, flag) => {
          assert.isTrue(!!(flag & NodeFS.constants.COPYFILE_FICLONE_FORCE));
          copied.push(NodePath.basename(source));
          await NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL);
        },
      },
    },
  );
});

it("an ordinary reviewed clone-or-copy install records copy when the strict primitive is unsupported", async () => {
  await runScenario(
    "commit",
    async (base) => {
      const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
      assert.equal(state.update?.status, "committed");
      assert.equal(state.update?.stateRecovery, "clone-or-copy");
      assert.equal((await readQualifiedBackupReceipt(base, state.update!.id))?.method, "copy");
    },
    undefined,
    {
      advanceHandoff: true,
      stateRecovery: "clone-or-copy",
      backupAdapter: {
        availableBytes: async () => 1024 * 1024 * 1024,
        copyFile: async (source, target, flag) => {
          if (flag & NodeFS.constants.COPYFILE_FICLONE_FORCE)
            throw Object.assign(new Error("synthetic unsupported clone"), { code: "ENOTSUP" });
          await NodeFSP.copyFile(source, target, flag);
        },
      },
    },
  );
});

it("a strict clone lost after preflight never copies state and preserves the previous binary/database pair", async () => {
  const flags: number[] = [];
  const originalFiles: { path: string; bytes: Buffer; dev: bigint; ino: bigint }[] = [];
  const assertPreviousPairUnchanged = async (base: string) => {
    for (const file of originalFiles) {
      const stat = await NodeFSP.stat(file.path, { bigint: true });
      assert.equal(stat.dev, file.dev);
      assert.equal(stat.ino, file.ino);
      assert.deepEqual(await NodeFSP.readFile(file.path), file.bytes);
    }
    assert.equal(readMarker(NodePath.join(base, "userdata", "statev2.sqlite")), "before");
    await NodeAssert.rejects(NodeFSP.access(NodePath.join(base, "userdata", "keybindings.json")), {
      code: "ENOENT",
    });
    assert.deepEqual(await NodeFSP.readdir(NodePath.join(base, "runtime", "db-backup")), []);
  };
  await runScenario(
    "commit",
    async (base, failure) => {
      assert.match(String(failure), /strict recovery clone failed; no copy was attempted/);
      const statePath = NodePath.join(base, "runtime", "service-state.json");
      const accepted = await readServiceState(statePath);
      assert.equal(accepted.activeVersion, baseline);
      assert.equal(accepted.update?.status, "pending");
      assert.equal(
        accepted.update?.status === "pending" ? accepted.update.phase : undefined,
        "accepted",
      );
      assert.isUndefined(accepted.update?.startupReceipt);
      assert.equal(accepted.update?.stateRecovery, "clone-required");
      const id = accepted.update!.id;
      const cause = await readUpdateOperationCause(base, id);
      assert.equal(cause?.step, "backup");
      assert.match(cause!.message, /strict recovery clone failed; no copy was attempted/);
      assert.isUndefined(await readUpdateOperationSettlement(base, id));
      assert.isUndefined(await readQualifiedBackupReceipt(base, id));
      await assertPreviousPairUnchanged(base);

      await NodeAssert.rejects(
        new Launcher(base, accepted, { startupGateProtocol: 1 }).run(),
        /Active child exited unexpectedly/,
      );
      const state = await readServiceState(statePath);
      assert.equal(state.activeVersion, baseline);
      assert.equal(state.update?.id, id);
      assert.equal(state.update?.status, "failed");
      assert.equal(state.update?.stateRecovery, "clone-required");
      const settlement = await readUpdateOperationSettlement(base, id);
      assert.equal(settlement?.basis, "launcher-recorded");
      assert.equal(settlement?.status, "failed");
      assert.equal(settlement?.settlement, "no-effect");
      if (settlement?.basis !== "retired-exception") {
        assert.equal(settlement?.evidence.candidateStarted, false);
        assert.equal(settlement?.evidence.recoveryPayload, "absent");
        assert.equal(settlement?.evidence.cause, cause!.message);
      }
      assert.equal((await reconcileUpdateOperation(base, id, state.update)).state, "blocked");
      const restarted = JSON.parse(
        await NodeFSP.readFile(NodePath.join(base, "runtime", "restart-context.json"), "utf8"),
      );
      assert.equal(restarted.childVersion, baseline);
      assert.equal(restarted.update.id, id);
      assert.equal(restarted.update.status, "failed");
      assert.isUndefined(await readQualifiedBackupReceipt(base, id));
      await assertPreviousPairUnchanged(base);
    },
    undefined,
    {
      advanceHandoff: true,
      stateRecovery: "clone-required",
      afterOperationReserve: () => {},
      beforeLaunch: async (base) => {
        for (const path of [
          NodePath.join(base, "userdata", "statev2.sqlite"),
          NodePath.join(base, "userdata", "settings.json"),
          NodePath.join(base, "userdata", "environment-id"),
          NodePath.join(base, "runtime", "versions", baseline, "t3"),
          NodePath.join(base, "runtime", "versions", baseline, QUALIFIED_RUNTIME_RECEIPT),
        ]) {
          const stat = await NodeFSP.stat(path, { bigint: true });
          originalFiles.push({
            path,
            bytes: await NodeFSP.readFile(path),
            dev: stat.dev,
            ino: stat.ino,
          });
        }
      },
      backupAdapter: {
        availableBytes: async () => 2 * 1024 * 1024,
        copyFile: async (source, target, flag) => {
          flags.push(flag);
          if (flags.length > 1)
            throw Object.assign(new Error("synthetic lost clone"), { code: "EXDEV" });
          await NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL);
        },
      },
    },
  );
  assert.equal(flags.length, 2);
  assert.isTrue(flags.every((flag) => !!(flag & NodeFS.constants.COPYFILE_FICLONE_FORCE)));
});

it.each(["once", "during every copy"] as const)(
  "never keeps a torn paired snapshot when a CLI command writes %s",
  async (writes) => {
    let copies = 0;
    const readSessions = (base: string) => {
      const database = new NodeSqlite.DatabaseSync(NodePath.join(base, "userdata/statev2.sqlite"));
      try {
        assert.equal(database.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
        return database.prepare("SELECT count(*) AS count FROM sessions").get()?.count;
      } finally {
        database.close();
      }
    };
    await runScenario(
      "rollback",
      async (base, failure) => {
        const { update } = await readServiceState(
          NodePath.join(base, "runtime", "service-state.json"),
        );
        if (writes === "once") {
          assert.equal(update?.status, "rolled-back", String(failure));
          assert.equal(readSessions(base), 1);
          assert.equal(copies, 2);
          return;
        }
        // The previous server returns on restart, as after any failed snapshot.
        assert.match(String(failure), /recovery-state-changed/);
        assert.equal(readSessions(base), copies);
        assert.equal(update?.status === "pending" ? update.phase : undefined, "accepted");
        assert.deepEqual(await NodeFSP.readdir(NodePath.join(base, "runtime", "db-backup")), []);
      },
      undefined,
      {
        advanceHandoff: true,
        beforeLaunch: async (base) => {
          const database = new NodeSqlite.DatabaseSync(
            NodePath.join(base, "userdata", "statev2.sqlite"),
          );
          database.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY)");
          database.close();
        },
        backupAdapter: {
          availableBytes: async () => 100 * 1024 * 1024,
          copyFile: async (source, target) => {
            const main = NodePath.basename(source) === "statev2.sqlite";
            if (main) copies += 1;
            if (!main || (writes === "once" && copies > 1))
              return NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL);
            // The table page precedes its index page, so this copy splits the commit between them.
            const before = await NodeFSP.readFile(source);
            const database = new NodeSqlite.DatabaseSync(source);
            database.prepare("INSERT INTO sessions VALUES (?)").run(`cli-${copies}`);
            database.close();
            const after = await NodeFSP.readFile(source);
            const split = before.length - 4096;
            await NodeFSP.writeFile(
              target,
              Buffer.concat([before.subarray(0, split), after.subarray(split)]),
              { flag: "wx" },
            );
          },
        },
      },
    );
  },
);

it("hands off a committed qualified child only after actual-ready IPC and defers manager descendants", async () => {
  for (const [mode, olderLauncher] of [
    ["accept"],
    ["accept", "0.0.0-preview.20261002.98"],
    ["defer"],
    ["corrupt"],
    ["replaced"],
  ] as const) {
    let observed: Launcher | undefined;
    await runScenario(
      "commit",
      async (base, failure) => {
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        assert.equal(state.activeVersion, target);
        assert.equal(state.update?.status, "committed");
        const pointer = await readLauncherPointer(base);
        assert.equal(pointer?.currentVersion, olderLauncher ?? baseline);
        if (mode === "accept") {
          assert.isUndefined(failure);
          assert.equal(observed?.exitCode, 75);
          assert.equal(pointer?.pendingVersion, target);
          assert.equal((await readLauncherHandoff(base))?.status, "requested");
        } else {
          assert.include(String(failure), "Active child exited unexpectedly");
          const outcome = JSON.parse(
            await NodeFSP.readFile(
              NodePath.join(base, "runtime", "launcher-handoff-outcome.json"),
              "utf8",
            ),
          );
          assert.equal(outcome.outcome, mode === "defer" ? "deferred" : "unavailable");

          assert.equal(observed?.exitCode, 0);
          assert.isUndefined(pointer?.pendingVersion);
          assert.isUndefined(await readLauncherHandoff(base));
        }
      },
      (launcher) => {
        observed = launcher;
      },
      {
        advanceHandoff: true,
        launcherHandoff: mode,
        ...(olderLauncher === undefined ? {} : { olderLauncher }),
      },
    );
  }
});

it("promotes a captured healthy pending launcher and bounds a child that never announces readiness", async () => {
  for (const resume of ["healthy", "silent"] as const) {
    await runScenario(
      "commit",
      async (base, failure) => {
        assert.isUndefined(failure);
        const directory = NodePath.join(base, "runtime", "launcher");
        // A simulated manager consumes the first pending attempt; no host unit is started.
        await NodeFSP.writeFile(NodePath.join(directory, "attempts"), "1\n", { mode: 0o600 });
        const state = await readServiceState(NodePath.join(base, "runtime", "service-state.json"));
        const pendingLauncher = new Launcher(base, state, {
          startupGateProtocol: 1,
          launcherVersion: target,
          preparedTimeoutMs: 1000,
        });
        await NodeAssert.rejects(
          pendingLauncher.run(),
          resume === "healthy" ? /Active child exited unexpectedly/ : /did not become healthy/,
        );
        const pointer = await readLauncherPointer(base);
        if (resume === "healthy") {
          assert.equal(pointer?.currentVersion, target);
          assert.isUndefined(pointer?.pendingVersion);
          assert.equal(pointer?.attempts, 0);
          assert.equal((await readLauncherHandoff(base))?.status, "committed");
        } else {
          assert.equal(pointer?.currentVersion, baseline);
          assert.equal(pointer?.pendingVersion, target);
          assert.equal(pointer?.attempts, 1);
          assert.equal((await readLauncherHandoff(base))?.status, "requested");
        }
      },
      undefined,
      { advanceHandoff: true, launcherHandoff: "accept", handoffResume: resume },
    );
  }
});

serialIt(
  "defers qualified rollback on requireCapacity ENOSPC without refilling disk, resumes remaining files via completion receipts, and preserves backup and moved-aside live state",
  async () => {
    const rawRoot = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "t3-qualified-restore-full-"),
    );
    const root = await NodeFSP.realpath(rawRoot);
    const statePath = NodePath.join(root, "runtime", "service-state.json");
    const dbPath = NodePath.join(root, "userdata", "statev2.sqlite");
    const updateId = "12345678-1234-4234-8234-123456789abc";
    const backupDir = NodePath.join(root, "runtime", "db-backup", updateId);
    let launcher: Launcher | undefined;
    let ended: Promise<string> | undefined;
    try {
      await NodeFSP.mkdir(NodePath.dirname(dbPath), { recursive: true, mode: 0o700 });
      await NodeFSP.mkdir(backupDir, { recursive: true, mode: 0o700 });

      // Build a ~2 MiB backup database plus a small WAL file so the second file needs much less
      // room than the first; on resume after `database` completes, only the WAL's room is needed.
      const seed = NodePath.join(root, "seed.sqlite");
      const seedDb = new NodeSqlite.DatabaseSync(seed);
      try {
        seedDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
        seedDb.exec("CREATE TABLE pad (blob BLOB); CREATE TABLE marker (value TEXT);");
        seedDb.prepare("INSERT INTO pad VALUES (?)").run(Buffer.alloc(2 * 1024 * 1024, 0x41));
        seedDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        seedDb.exec("INSERT INTO marker VALUES ('before trial');");
        await NodeFSP.copyFile(seed, NodePath.join(backupDir, "database"));
        await NodeFSP.copyFile(`${seed}-wal`, NodePath.join(backupDir, "database-wal"));
      } finally {
        seedDb.close();
      }
      const backupDbSize = (await NodeFSP.stat(NodePath.join(backupDir, "database"))).size;
      const backupWalSize = (await NodeFSP.stat(NodePath.join(backupDir, "database-wal"))).size;
      assert.isTrue(backupDbSize >= 2 * 1024 * 1024);
      assert.isTrue(backupWalSize > 0 && backupWalSize < 512 * 1024);

      const liveDb = new NodeSqlite.DatabaseSync(dbPath);
      try {
        liveDb.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('trial write');");
      } finally {
        liveDb.close();
      }

      // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher fixture matches the host architecture.
      const arch = NodeOS.arch() === "arm64" ? "arm64" : "x64";
      const workflow =
        fixturePlatform === "darwin"
          ? ".github/workflows/artifact-cli-mac.yml"
          : ".github/workflows/artifact-cli-linux.yml";
      const script = `#!/usr/bin/env node
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") process.exit(1);
process.on("message", () => {});
process.send("ready");
`;
      const writeEnrolled = async (version: string, sourceSha: string) => {
        const dir = NodePath.join(root, "runtime", "versions", version);
        await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
        await NodeFSP.writeFile(NodePath.join(dir, "t3"), script, { mode: 0o755 });
        const payloadSha256 = await qualifiedPayloadDigest(dir, fixturePlatform, workflow);
        const receipt = {
          protocol: 1 as const,
          repository: "Jones-Systems/Jones-Code" as const,
          channel: "jones-main" as const,
          version,
          sourceSha,
          sourceTree: "b".repeat(40),
          installedSourceSha: "0".repeat(40),
          runId: 1,
          runAttempt: 1,
          artifactId: 1,
          workflow,
          artifactDigest: `sha256:${"c".repeat(64)}`,
          archiveSha256: "d".repeat(64),
          payloadSha256,
          platform: fixturePlatform,
          architecture: arch,
        } as const;
        await NodeFSP.writeFile(
          NodePath.join(dir, QUALIFIED_RUNTIME_RECEIPT),
          JSON.stringify(receipt),
          { mode: 0o600 },
        );
        await NodeFSP.writeFile(NodePath.join(dir, ".install-complete"), version);
        return receipt;
      };
      await writeEnrolled(baseline, "0".repeat(40));
      const targetReceipt = await writeEnrolled(target, "a".repeat(40));

      const qualified: StagedQualifiedRuntime = {
        protocol: 1,
        stagedHandle: "abcdef12-1234-4234-8234-123456789abc",
        binding: {
          baseDir: root,
          dbPath,
          environmentId: "env-qualified-restore-full",
          activeVersion: baseline,
          activeSourceSha: "0".repeat(40),
        },
        receipt: targetReceipt,
      };
      await NodeFSP.writeFile(
        NodePath.join(backupDir, "paired-binding.json"),
        JSON.stringify({ transactionId: updateId, qualified }),
      );
      await NodeFSP.writeFile(NodePath.join(backupDir, "paired-settings.json"), JSON.stringify([]));

      const pending: ServiceState = {
        protocol: 4,
        activeVersion: baseline,
        update: {
          id: updateId,
          fromVersion: baseline,
          targetVersion: target,
          dbPath,
          status: "pending",
          phase: "trial-ready",
          qualified,
        },
      };
      await writeServiceState(statePath, pending);

      const copyAttempts: string[] = [];
      let availableBytes = 100;
      const METADATA_RESERVE_BYTES = 1024 * 1024;
      let shrinkAfterDatabaseCopy = false;
      const backupAdapter: QualifiedBackupAdapter = {
        availableBytes: async () => availableBytes,
        copyFile: async (source, destination, flags) => {
          if (flags & NodeFS.constants.COPYFILE_FICLONE_FORCE) {
            throw Object.assign(new Error("clone unsupported"), { code: "ENOTSUP" });
          }
          const name = NodePath.basename(source);
          copyAttempts.push(name);
          await NodeFSP.copyFile(source, destination, flags);
          if (shrinkAfterDatabaseCopy && name === "database") {
            shrinkAfterDatabaseCopy = false;
            availableBytes = 100;
          }
        },
      };

      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      let waitLogs = 0;
      const waits = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      const ready = Promise.withResolvers<"ready">();
      launcher = new Launcher(root, pending, {
        readStartFreeBytes: async () => 1024 ** 4,
        backupAdapter,
        writeLog: (line) => {
          if (line.includes("No room to restore the database")) {
            waits[waitLogs]?.resolve();
            waitLogs += 1;
          }
        },
        onChildSpawn: (child) => {
          child.on("message", (message) => {
            if (message === "ready") ready.resolve("ready");
          });
        },
      });
      ended = launcher.run().then(
        () => "launcher ended",
        (error: unknown) => `launcher ended: ${String(error)}`,
      );

      // 1. Initial attempt: requireCapacity refuses before copying `database`.
      await Promise.race([waits[0]!.promise, ended]);
      assert.deepEqual(copyAttempts, []);
      assert.deepEqual(
        (await NodeFSP.readdir(NodePath.dirname(dbPath))).filter((name) =>
          name.includes(".restore-"),
        ),
        [],
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(backupDir, "database")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(backupDir, "database-wal")));
      assert.equal(
        readMarker(NodePath.join(backupDir, "advanced-state", "database")),
        "trial write",
      );

      // 2. 30-second retry while still full refuses before writing — never refills the disk.
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.race([waits[1]!.promise, ended]);
      assert.deepEqual(copyAttempts, []);
      assert.deepEqual(
        (await NodeFSP.readdir(NodePath.dirname(dbPath))).filter((name) =>
          name.includes(".restore-"),
        ),
        [],
      );

      // 3. Space allows `database` to complete, then runs out before `database-wal`.
      availableBytes = backupDbSize + METADATA_RESERVE_BYTES;
      shrinkAfterDatabaseCopy = true;
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.race([waits[2]!.promise, ended]);
      assert.deepEqual(copyAttempts, ["database"]);
      assert.isTrue(NodeFS.existsSync(NodePath.join(backupDir, ".database-restore.json.complete")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(backupDir, "database")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(backupDir, "database-wal")));
      assert.equal(
        readMarker(NodePath.join(backupDir, "advanced-state", "database")),
        "trial write",
      );
      assert.deepEqual(
        (await NodeFSP.readdir(NodePath.dirname(dbPath))).filter((name) =>
          name.includes(".restore-"),
        ),
        [],
      );

      // 4. Retry after `database` completed needs room ONLY for `database-wal` (< backupDbSize),
      //    resuming `database` via its completion receipt without recopying it.
      availableBytes = backupWalSize + METADATA_RESERVE_BYTES;
      assert.isTrue(availableBytes < backupDbSize);
      await vi.advanceTimersByTimeAsync(30_000);
      assert.equal(await Promise.race([ready.promise, ended]), "ready");
      assert.deepEqual(copyAttempts, ["database", "database-wal"]);
      const state = await readServiceState(statePath);
      assert.equal(state.activeVersion, baseline);
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(readMarker(dbPath), "before trial");
    } finally {
      vi.useRealTimers();
      if (launcher !== undefined) await launcher.stop("SIGTERM");
      if (ended !== undefined) await ended;
      await NodeFSP.rm(rawRoot, { recursive: true, force: true });
    }
  },
);
