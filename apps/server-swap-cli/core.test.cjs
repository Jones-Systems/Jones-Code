"use strict";

const nodeTest = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const util = require("node:util");
const { pathToFileURL } = require("node:url");
const { fork, spawn, spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const F = require("./files.cjs");
const { createEngine, acquireLocks, verifyBackup } = require("./core.cjs");
const Moves = require("./moves.cjs");
const Native = require("./native.cjs");
const { readHostProcess } = require("./host-process.mjs");
const { exitCode } = require("./cli.cjs");

const WORKER_ARG = "--server-swap-core-worker";
const IS_WORKER = process.argv.includes(WORKER_ARG) && typeof process.send === "function";
// Cap forked worker processes at min(4, vCPUs) to avoid oversubscribing 4-vCPU CI runners.
// Forked processes isolate V8 module patches and OS FD tables (preventing fork/F_SETLEASE EAGAIN).
const WORKER_COUNT = Math.max(1, Math.min(4, os.availableParallelism()));
const SUITE_CONCURRENCY = WORKER_COUNT * 2;
const CASES = new Map();
const TASKS = new Map();
const TEST_NAMES = new Set();
const REGISTRATIONS = [];

function parseTestArgs(optionsOrFn, maybeFn) {
  return typeof optionsOrFn === "function"
    ? { options: undefined, fn: optionsOrFn }
    : { options: optionsOrFn, fn: maybeFn };
}
function test(name, optionsOrFn, maybeFn) {
  const { options, fn } = parseTestArgs(optionsOrFn, maybeFn);
  assert.equal(TEST_NAMES.has(name), false, `Duplicate core test name: ${name}`);
  TEST_NAMES.add(name);
  CASES.set(name, fn);
  if (!IS_WORKER) REGISTRATIONS.push({ type: "case", name, options });
}
function coordinatedTest(name, optionsOrFn, maybeFn) {
  const { options, fn } = parseTestArgs(optionsOrFn, maybeFn);
  assert.equal(TEST_NAMES.has(name), false, `Duplicate core test name: ${name}`);
  TEST_NAMES.add(name);
  if (!IS_WORKER) REGISTRATIONS.push({ type: "coordinated", name, options, fn });
}
function registerTask(kind, fn) {
  assert.equal(TASKS.has(kind), false, `Duplicate core worker task: ${kind}`);
  TASKS.set(kind, fn);
}
function cloneSafe(value) {
  try {
    return structuredClone(value);
  } catch {
    return util.inspect(value);
  }
}
function serializeError(error, seen = new WeakSet()) {
  if (!(error instanceof Error)) return { nonError: true, value: cloneSafe(error) };
  if (seen.has(error)) {
    return { name: error.name, message: `[Circular cause: ${error.message}]` };
  }
  seen.add(error);
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    code: error.code,
    operator: error.operator,
    generatedMessage: error.generatedMessage,
    actual: "actual" in error ? cloneSafe(error.actual) : undefined,
    expected: "expected" in error ? cloneSafe(error.expected) : undefined,
    hasActual: "actual" in error,
    hasExpected: "expected" in error,
    cause: error.cause !== undefined ? serializeError(error.cause, seen) : undefined,
  };
}
function deserializeError(data) {
  if (data?.nonError) return data.value;
  const cause = data?.cause !== undefined ? deserializeError(data.cause) : undefined;
  const error =
    data?.code === "ERR_ASSERTION"
      ? new assert.AssertionError({
          message: data.generatedMessage ? undefined : data.message,
          actual: data.actual,
          expected: data.expected,
          operator: data.operator,
        })
      : new Error(
          data?.message ?? "Core test worker failed",
          cause !== undefined ? { cause } : undefined,
        );
  if (data?.name) error.name = data.name;
  if (data?.message !== undefined) error.message = data.message;
  if (data?.generatedMessage !== undefined) error.generatedMessage = Boolean(data.generatedMessage);
  if (data?.code) error.code = data.code;
  if (data?.stack) error.stack = data.stack;
  if (data?.hasActual) error.actual = data.actual;
  if (data?.hasExpected) error.expected = data.expected;
  if (data?.operator) error.operator = data.operator;
  if (cause !== undefined && error.cause === undefined) error.cause = cause;
  return error;
}
async function runWithCleanup(fn) {
  const cleanups = [];
  const ctx = {
    after(hook) {
      cleanups.push(hook);
    },
  };
  let result;
  let hasError = false;
  let primaryError;
  try {
    result = await fn(ctx);
  } catch (error) {
    hasError = true;
    primaryError = error;
  } finally {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        await cleanups[i]();
      } catch (cleanupError) {
        if (!hasError) {
          hasError = true;
          primaryError = cleanupError;
        }
      }
    }
  }
  if (hasError) throw primaryError;
  return result;
}
function createWorkerPool(maxWorkers) {
  const idle = [];
  const queue = [];
  const entries = new Map();
  let closed = false;
  let nextId = 0;

  function isWorkerAlive(worker) {
    return worker.connected && worker.exitCode === null && worker.signalCode === null;
  }
  function removeWorker(worker) {
    entries.delete(worker);
    for (let i = idle.length - 1; i >= 0; i--) {
      if (idle[i].worker === worker) idle.splice(i, 1);
    }
  }
  function stopWorker(worker) {
    if (worker.exitCode !== null || worker.signalCode !== null) return;
    if (worker.connected) {
      try {
        worker.disconnect();
        return;
      } catch {
        // Fall through to SIGKILL if the IPC channel is already closing.
      }
    }
    try {
      worker.kill("SIGKILL");
    } catch {
      // Worker already exited.
    }
  }
  function spawnWorker() {
    const worker = fork(__filename, [WORKER_ARG], {
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    let active = null;
    const rejectActive = (error) => {
      const task = active;
      active = null;
      if (task) task.reject(error);
    };
    const failWorker = (error) => {
      removeWorker(worker);
      rejectActive(error);
      stopWorker(worker);
      if (!closed) pump();
    };
    function assign(task) {
      active = task;
      try {
        worker.send({ id: task.id, kind: task.kind, payload: task.payload }, (sendError) => {
          if (sendError) failWorker(sendError);
        });
      } catch (sendError) {
        failWorker(sendError);
      }
    }
    const slot = { worker, assign, rejectActive };
    entries.set(worker, slot);
    worker.on("message", (message) => {
      const task = active;
      if (!task) return;
      if (message?.id !== task.id) {
        failWorker(
          new Error(
            `Core test worker protocol mismatch: expected id ${task.id}, got ${message?.id}`,
          ),
        );
        return;
      }
      active = null;
      if (closed) {
        stopWorker(worker);
      } else if (isWorkerAlive(worker)) {
        idle.push(slot);
        pump();
      } else {
        removeWorker(worker);
        pump();
      }
      if (message.ok) task.resolve(message.result);
      else task.reject(deserializeError(message.error));
    });
    worker.on("error", failWorker);
    worker.on("exit", (code, signal) => {
      removeWorker(worker);
      if (worker.pid) {
        try {
          fs.rmSync(path.join(TEMP_ROOT, `server-swap-slot-${worker.pid}`), {
            recursive: true,
            force: true,
          });
        } catch {
          // Best-effort cleanup if the worker exited abnormally (e.g. SIGKILL/SIGTERM).
        }
      }
      if (!closed && (active || code !== 0 || signal !== null)) {
        rejectActive(
          new Error(
            `Core test worker exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`,
          ),
        );
      }
      if (!closed && queue.length > 0) pump();
    });
    return slot;
  }
  function pump() {
    while (!closed && queue.length > 0) {
      let slot;
      while (idle.length > 0) {
        const candidate = idle.pop();
        if (isWorkerAlive(candidate.worker)) {
          slot = candidate;
          break;
        }
        removeWorker(candidate.worker);
      }
      if (!slot) {
        if (entries.size >= maxWorkers) return;
        slot = spawnWorker();
      }
      slot.assign(queue.shift());
    }
  }
  return {
    run(kind, payload) {
      if (closed) return Promise.reject(new Error("Core test worker pool is closed"));
      return new Promise((resolve, reject) => {
        queue.push({ id: ++nextId, kind, payload, resolve, reject });
        pump();
      });
    },
    async close() {
      closed = true;
      const closeError = new Error("Core test worker pool closed");
      const pending = queue.splice(0);
      for (const task of pending) task.reject(closeError);
      const list = [...entries.values()];
      entries.clear();
      idle.length = 0;
      for (const slot of list) slot.rejectActive(closeError);
      await Promise.all(
        list.map(
          ({ worker }) =>
            new Promise((resolve) => {
              if (worker.exitCode !== null || worker.signalCode !== null) {
                resolve();
                return;
              }
              // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Bounded SIGKILL escalation guard if a disconnected test worker fails to exit.
              const killTimer = setTimeout(() => {
                try {
                  worker.kill("SIGKILL");
                } catch {
                  // Worker already exited.
                }
              }, 5_000);
              killTimer.unref();
              worker.once("exit", () => {
                clearTimeout(killTimer);
                resolve();
              });
              stopWorker(worker);
            }),
        ),
      );
    },
  };
}

const SOURCE = "1.2.3";
const TARGET = "4.5.6";
const SEED_MTIME = new Date("2025-01-01T00:00:00.000Z");
const { platform, arch } = readHostProcess();
// On Linux CI runners /tmp is often ext4 where hundreds of thousands of fsync() calls dominate
// runtime. Prefer tmpfs (/dev/shm) when mounted executable+writable with >= 2 GiB free (capacity()
// reserves 1 GiB + 2x stateBytes), while still executing every real fsync and Linux F_SETLEASE.
function isExecutableTmpfsMount(targetPath) {
  const mounts = fs.readFileSync("/proc/self/mounts", "utf8").split("\n");
  let matched = null;
  for (const line of mounts) {
    if (!line) continue;
    const fields = line.split(" ");
    if (fields.length < 4) continue;
    const mountpoint = fields[1].replace(/\\([0-7]{3})/g, (_, oct) =>
      String.fromCharCode(parseInt(oct, 8)),
    );
    const isMatch =
      mountpoint === targetPath || mountpoint === "/" || targetPath.startsWith(`${mountpoint}/`);
    if (!isMatch) continue;
    if (!matched || mountpoint.length >= matched.mountpoint.length) {
      matched = { mountpoint, fstype: fields[2], options: fields[3].split(",") };
    }
  }
  return (
    matched !== null &&
    matched.fstype === "tmpfs" &&
    !matched.options.includes("noexec") &&
    !matched.options.includes("ro")
  );
}
const TEMP_ROOT = (() => {
  if (platform === "linux") {
    try {
      const shmPath = fs.realpathSync("/dev/shm");
      fs.accessSync(shmPath, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
      if (isExecutableTmpfsMount(shmPath)) {
        const { bavail, bsize } = fs.statfsSync(shmPath, { bigint: true });
        if (bavail * bsize >= 2n * 1024n ** 3n) return shmPath;
      }
    } catch {
      // Fall back to os.tmpdir() when /dev/shm is unavailable, read-only, noexec, or small.
    }
  }
  return fs.realpathSync(os.tmpdir());
})();
// Each forked worker runs one task at a time, so snapshot-cached setup helpers can reuse a fixed
// canonical slot directory per worker (preserving every path-bound SHA-256 plan/binding digest).
const WORKER_SLOT_ROOT = IS_WORKER ? path.join(TEMP_ROOT, `server-swap-slot-${process.pid}`) : null;
let workerSlotInUse = false;
const SNAPSHOTS = new Map();
const INITIAL_DB_TEMPLATES = new Map();
if (WORKER_SLOT_ROOT) {
  process.on("exit", () => {
    try {
      fs.rmSync(WORKER_SLOT_ROOT, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on unexpected exit.
    }
  });
}

// A server that crashes leaves its -wal behind. SQLite does the same when the last connection to
// close is one that only read.
function insert(file, value, crash = false, wal) {
  const reader = crash && new DatabaseSync(file, { readOnly: true });
  if (reader) reader.prepare("SELECT value FROM history").get();
  const db = new DatabaseSync(file);
  db.exec(`INSERT INTO history(value) VALUES ('${value}')`);
  // Everything in this -wal is in the database already, so losing it changes nothing there.
  if (wal === "folded") db.exec("PRAGMA wal_checkpoint(FULL)");
  db.close();
  if (reader) reader.close();
}
function writeSeedDatabase(userdata, journalMode, wal) {
  const key = `${journalMode ?? "WAL"}:${String(wal ?? false)}`;
  let template = INITIAL_DB_TEMPLATES.get(key);
  if (!template) {
    const scratch = fs.mkdtempSync(path.join(TEMP_ROOT, "server-swap-db-seed-"));
    try {
      const file = path.join(scratch, "statev2.sqlite");
      const database = new DatabaseSync(file);
      database.exec(
        `PRAGMA journal_mode=${journalMode ?? "WAL"}; CREATE TABLE history(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO history(value) VALUES ('retained-history');`,
      );
      database.close();
      if (wal) insert(file, "retained-in-the-wal", true, wal);
      template = fs
        .readdirSync(scratch)
        .map((name) => ({ name, data: fs.readFileSync(path.join(scratch, name)) }));
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
    INITIAL_DB_TEMPLATES.set(key, template);
  }
  for (const { name, data } of template) {
    const dest = path.join(userdata, name);
    fs.writeFileSync(dest, data);
    fs.utimesSync(dest, SEED_MTIME, SEED_MTIME);
  }
}
const PLAIN = ["userdata/settings.json", "userdata/keybindings.json"];
function attachFixture(t, root, options, initial) {
  const home = path.join(root, options.folder ?? "home");
  const userdata = path.join(home, "userdata");
  const qualificationPath = path.join(root, "qualification.json");
  const planPath = path.join(root, "plan.json");
  const evidence = initial.evidence;
  function artifact(file, value, mode = 0o600) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value, { mode });
    return { path: file, sha256: F.hashFile(file) };
  }
  let raw = initial.raw;
  function writePlan() {
    raw = F.validatePlan(raw);
    const qualification = {
      schema: "server-swap-qualification/1",
      bindingDigest: F.bindingDigest(raw),
    };
    for (const group of ["migrations", "events", "settings", "clients"])
      qualification[group] = { status: "passed", summary: "Synthetic fixture evidence", evidence };
    qualification.migrations.requiredAdditionalBytes = 0;
    raw.qualification = artifact(qualificationPath, JSON.stringify(qualification));
    fs.writeFileSync(planPath, JSON.stringify(raw));
    return F.loadPlan(planPath);
  }
  let p = initial.restored ? F.loadPlan(planPath) : writePlan();
  // Like a real manager, the service runs the config loaded last, not the one on disk, and a
  // launcher then runs the version its own state file names.
  const installed = () => F.hashFile(p.service.configPath);
  let loaded = initial.restored ? initial.loaded : installed();
  let running = initial.restored ? initial.running : SOURCE,
    restarting = initial.restored ? initial.restarting : false,
    startLimited = initial.restored ? initial.startLimited : false,
    broken = initial.restored ? initial.broken : null;
  const databasePath = path.join(userdata, "statev2.sqlite");
  // The bytes, not a query: opening the database would change what the tool compares.
  const wrote = (version) =>
    [databasePath, `${databasePath}-wal`].some(
      (file) => fs.existsSync(file) && fs.readFileSync(file).includes(`written-by-${version}`),
    );
  const writes = initial.restored ? [...initial.writes] : [];
  // What was written to a database that began empty, which nobody can take for their own.
  const strays = initial.restored ? [...initial.strays] : [];
  const begunEmpty = new Set();
  // A server that finds no database starts with an empty one.
  function write(version = running, crash = false) {
    const found = fs.existsSync(databasePath);
    const db = new DatabaseSync(databasePath);
    db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY, value TEXT)",
    );
    db.close();
    writes.push(`written-by-${version}-${writes.length + 1}`);
    const { ino } = fs.statSync(databasePath);
    if (!found) begunEmpty.add(ino);
    if (begunEmpty.has(ino)) strays.push(writes.at(-1));
    insert(databasePath, writes.at(-1), crash);
    // People change these files too. A server replaces them whole, and does not miss them.
    if (options.settings)
      for (const file of PLAIN.map((name) => path.join(home, name)).filter(fs.existsSync)) {
        fs.writeFileSync(`${file}.new`, JSON.stringify([writes.at(-1)]));
        fs.renameSync(`${file}.new`, file);
      }
    // This server is up and down within one tick of the file system's clock, which no real one is.
    const { atime, mtime } = fs.statSync(databasePath);
    fs.utimesSync(databasePath, atime, new Date(mtime.getTime() + 1000 * writes.length));
  }
  // The made-up versions sort by age.
  const usedByLater = (version) =>
    writes.some((each) => {
      const [, writer] = /^written-by-(.*)-\d+$/.exec(each);
      return version < writer && wrote(writer);
    });
  // A server writes this when it comes up and deletes it when it stops cleanly.
  const runtimeFile = path.join(userdata, "server-runtime.json");
  let boots = initial.restored ? initial.boots : 0;
  const came = () =>
    fs.writeFileSync(runtimeFile, JSON.stringify({ version: running, boot: ++boots }));
  const wentCleanly = () => fs.rmSync(runtimeFile, { force: true });
  if (!initial.restored) {
    came();
    fs.utimesSync(runtimeFile, SEED_MTIME, SEED_MTIME);
  }
  const forbidden = [];
  t.after(() => assert.deepEqual(forbidden, []));
  const starts = (config) =>
    options.launcher && !(options.directTarget && config === p.target.config.sha256)
      ? F.readJson(path.join(home, "runtime/service-state.json")).activeVersion
      : (config === p.target.config.sha256 ? p.target : p.source).version;
  function boot() {
    const version = starts(loaded);
    // A server that finds no identity makes itself a new one.
    if (!fs.existsSync(path.join(home, F.IDENTITY)))
      fs.writeFileSync(path.join(home, F.IDENTITY), "another-environment");
    if (usedByLater(version))
      forbidden.push(`${version} was started on data a later release wrote`);
    const crashes = broken?.version === version;
    if (crashes && broken.writes) write(version, broken.leavesWal);
    running = crashes ? null : version;
    restarting = startLimited = crashes;
    if (running) came();
  }
  const calls = initial.restored ? [...initial.calls] : [];
  let stopError = false,
    startError = false,
    targetProofError = false,
    proofReadyError = false;
  let leases = options.leases !== false;
  const useLeases = () => platform === "linux" && leases;
  const service = {
    async observe() {
      return {
        active: running !== null,
        stopped: running === null && !restarting,
        pid: running === null ? 0 : 12345,
        reloadNeeded: loaded !== installed(),
      };
    },
    async detached() {},
    async stop() {
      calls.push("stop");
      running = null;
      // One that was killed instead also leaves its -wal.
      if (!options.wal) wentCleanly();
      if (stopError) throw new Error("lost stop response");
    },
    async reload() {
      calls.push("reload");
      loaded = installed();
    },
    async start({ resetFailures = false } = {}) {
      calls.push("start");
      if (startLimited && !resetFailures) throw new Error("start request repeated too quickly");
      boot();
      if (startError) throw new Error("lost start response");
    },
  };
  let onHold;
  const hidden = async () => {
    throw new Error("leases do not work here");
  };
  // The real check, except that the made-up Linux service may be tried on any machine.
  const engine = createEngine({
    verifyHost: (plan) => F.verifyHost({ ...plan, platform, arch }),
    acquireLocks() {
      return () => {};
    },
    serviceAdapter() {
      return service;
    },
    ownershipPaths() {
      return [
        path.join(home, ".fixture-owner.json"),
        path.join(root, "fixture-service-owner.json"),
      ];
    },
    async validateConfig(plan, selected) {
      await Native.validateConfig(plan, selected, async (file, args) => {
        assert.equal(file, "/usr/bin/id");
        assert.equal(args[0], "-u");
        return { stdout: `${plan.uid}\n`, code: 0 };
      });
    },
    // Leases exist only on Linux, and each costs a process. Tests that do not need one opt out.
    writerProofReady: (plan) =>
      proofReadyError ? hidden() : useLeases() ? Native.writerProofReady(plan) : Promise.resolve(),
    async holdState(plan, files) {
      if (useLeases()) return Native.holdState(plan, files);
      onHold?.();
      return { async release() {}, drop() {} };
    },
    async quiescence(plan, svc, list = Native.inventory) {
      if (useLeases()) return Native.quiescence(plan, svc, list);
      F.insist((await service.observe()).stopped, "Service is not proved stopped");
      return list(plan);
    },
    async runtimeIdentity(plan, selected, _service, allowStaleConfig = false) {
      if (
        running !== selected.version ||
        (loaded !== installed() && !allowStaleConfig) ||
        (selected.version === TARGET && targetProofError)
      )
        throw new Error("runtime identity not proved");
      return { runtimePid: 12345, version: selected.version, environmentId: plan.environmentId };
    },
  });
  const wentBackFrom = initial.restored ? new Set(initial.wentBackFrom) : new Set();
  return {
    options,
    root,
    home,
    userdata,
    planPath,
    raw,
    get plan() {
      return p;
    },
    engine,
    calls,
    service,
    writePlan() {
      p = writePlan();
      loaded = installed();
      return p;
    },
    artifact,
    get running() {
      return running;
    },
    wrote,
    writes,
    strays,
    // The new release's data that a person has decided to go back from.
    wentBackFrom,
    goBack(from = writes) {
      for (const each of from)
        if (each.includes(`written-by-${TARGET}`)) this.wentBackFrom.add(each);
    },
    write,
    // Would a host restart now start the previous release on data the new one wrote?
    get hazard() {
      return usedByLater(starts(installed()));
    },
    // What a launcher does when its server updates itself: its version file keeps only the last
    // update, and the service config names the new executable.
    updateItself(version) {
      const file = path.join(home, "runtime/service-state.json");
      const { activeVersion: fromVersion } = F.readJson(file);
      artifact(path.join(home, "runtime/versions", version, "t3"), version, 0o700);
      const update = { status: "committed", fromVersion, targetVersion: version };
      fs.writeFileSync(file, JSON.stringify({ protocol: 4, activeVersion: version, update }));
      const config = fs.readFileSync(p.service.configPath, "utf8");
      const rewritten = config.replace(/(ExecStart=.*\/versions\/)[^/]+/, `$1${version}`);
      assert.notEqual(rewritten, config);
      fs.writeFileSync(p.service.configPath, rewritten);
      loaded = installed();
      running = version;
      came();
      write();
    },
    goDown() {
      if (running) wentCleanly();
      running = null;
      restarting = false;
    },
    // It writes, and is killed before SQLite can tidy up.
    crash() {
      write(running, true);
      running = null;
      restarting = false;
    },
    restartHost() {
      loaded = installed();
      boot();
    },
    // Reinstalls one release's files the way a person would, without the tool.
    installByHand(which) {
      fs.copyFileSync(p[which].config.path, p.service.configPath);
      if (p.runtimeState)
        fs.copyFileSync(p.runtimeState[which].path, path.join(home, "runtime/service-state.json"));
    },
    // The given release cannot start any more; its manager keeps trying.
    set broken(value) {
      broken = value;
    },
    get broken() {
      return broken;
    },
    set leases(value) {
      leases = value;
    },
    get leases() {
      return leases;
    },
    set onHold(value) {
      onHold = value;
    },
    set proofReadyError(value) {
      proofReadyError = value;
    },
    set stopError(value) {
      stopError = value;
    },
    set startError(value) {
      startError = value;
    },
    set targetProofError(value) {
      targetProofError = value;
    },
    _snapshotState() {
      assert.equal(begunEmpty.size, 0, "Cannot snapshot a fixture with begunEmpty databases");
      assert.equal(forbidden.length, 0, "Cannot snapshot a fixture with forbidden starts");
      assert.equal(
        stopError || startError || targetProofError || proofReadyError || Boolean(onHold),
        false,
        "Cannot snapshot a fixture with active fault injection",
      );
      return structuredClone({
        restored: true,
        raw,
        evidence,
        loaded,
        running,
        restarting,
        startLimited,
        broken,
        writes,
        strays,
        boots,
        calls,
        wentBackFrom: [...wentBackFrom],
      });
    },
  };
}
function fixture(t, options = {}) {
  let root;
  if (options._root) {
    root = options._root;
  } else {
    root = fs.realpathSync(fs.mkdtempSync(path.join(TEMP_ROOT, "server-swap-test-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  }
  const home = path.join(root, options.folder ?? "home");
  const userdata = path.join(home, "userdata");
  fs.mkdirSync(userdata, { recursive: true });
  const settingsFile = path.join(userdata, "settings.json");
  fs.writeFileSync(path.join(userdata, "environment-id"), "fixture-environment\n");
  fs.writeFileSync(settingsFile, '{"theme":"dark"}\n');
  fs.utimesSync(settingsFile, SEED_MTIME, SEED_MTIME);
  if (options.settings) {
    const keybindingsFile = path.join(userdata, "keybindings.json");
    fs.writeFileSync(keybindingsFile, "[]\n");
    fs.utimesSync(keybindingsFile, SEED_MTIME, SEED_MTIME);
  }
  writeSeedDatabase(userdata, options.journalMode, options.wal);
  function artifact(file, value, mode = 0o600) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value, { mode });
    return { path: file, sha256: F.hashFile(file) };
  }
  const serviceConfig = path.join(root, "installed.service");
  function release(distribution, version, launcher = options.launcher) {
    const payloadRoot = options.launcher
      ? path.join(home, "runtime/versions", version)
      : path.join(root, `${distribution}-${version}`);
    const executable = artifact(
      path.join(payloadRoot, "t3"),
      `fixture executable ${distribution} ${version}\n`,
      0o700,
    );
    const argv = [executable.path, ...(launcher ? ["__service-launcher"] : ["--no-browser"])];
    const config = artifact(
      path.join(root, `${distribution}-${version}.service`),
      `[Service]\nExecStart=${argv.join(" ")}\nEnvironment=T3CODE_HOME=${home}\nKillMode=control-group\n`,
    );
    return {
      distribution,
      version,
      executable,
      argv,
      config,
      payload: { root: payloadRoot, files: [{ path: "t3", sha256: executable.sha256 }] },
    };
  }
  const source = release(options.sourceDistribution || "jones", SOURCE);
  const target = release(
    options.targetDistribution || "t3",
    TARGET,
    options.launcher && !options.directTarget,
  );
  fs.copyFileSync(source.config.path, serviceConfig);
  const qualificationPath = path.join(root, "qualification.json");
  const raw = {
    schema: "server-swap-plan/1",
    id: "fixture-swap",
    host: os.hostname(),
    uid: process.getuid(),
    platform: "linux",
    arch: "arm64",
    home,
    stateDir: path.join(root, "operations"),
    environmentId: "fixture-environment",
    service: {
      manager: "systemd-user",
      name: "fixture.service",
      configPath: serviceConfig,
      dropIns: [],
    },
    source,
    target,
    qualification: { path: qualificationPath, sha256: "0".repeat(64) },
    descriptorUrl: "http://127.0.0.1:7777/.well-known/t3/environment",
    stateFiles: [...F.STATE_FILES],
    timeoutMs: 1000,
  };
  if (options.launcher) {
    raw.runtimeState = {
      source: artifact(
        path.join(root, "original-runtime.json"),
        JSON.stringify({ protocol: 4, activeVersion: source.version }),
      ),
      target: artifact(
        path.join(root, "target-runtime.json"),
        JSON.stringify({ protocol: 4, activeVersion: target.version }),
      ),
    };
    fs.copyFileSync(raw.runtimeState.source.path, path.join(home, "runtime/service-state.json"));
    if (options.unbound) delete raw.runtimeState;
  }
  const evidence = artifact(
    path.join(root, "compatibility-evidence.txt"),
    "synthetic fixture qualification only\n",
  );
  return attachFixture(t, root, options, { restored: false, raw, evidence });
}
function captureSnapshot(f, extra) {
  const dirs = [];
  const files = [];
  function walk(dir, rel = "") {
    for (const entry of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, entry.name);
      const nextRel = rel ? path.join(rel, entry.name) : entry.name;
      const st = fs.lstatSync(full);
      assert.equal(st.isSymbolicLink(), false, `Unexpected symlink in snapshot: ${nextRel}`);
      if (st.isDirectory()) {
        dirs.push({ rel: nextRel, mode: st.mode & 0o777 });
        walk(full, nextRel);
      } else {
        assert.equal(
          st.isFile() && st.nlink === 1,
          true,
          `Unexpected special/linked file in snapshot: ${nextRel}`,
        );
        files.push({ rel: nextRel, data: fs.readFileSync(full), mode: st.mode & 0o777 });
      }
    }
  }
  walk(f.root);
  const journalRel = path.relative(f.root, path.join(f.plan.transactionDir, "journal.json"));
  let stoppedFileMatches = null;
  if (fs.existsSync(path.join(f.root, journalRel))) {
    const journal = F.readJson(path.join(f.root, journalRel));
    assert.equal(
      journal.outgoing?.length ?? 0,
      0,
      "Unexpected journal.outgoing in cached snapshot",
    );
    if (Array.isArray(journal.stoppedFiles)) {
      stoppedFileMatches = new Map();
      for (const entry of journal.stoppedFiles) {
        if (!entry.identity) continue;
        const liveFile = path.join(f.home, entry.name);
        if (!fs.existsSync(liveFile)) {
          stoppedFileMatches.set(entry.name, false);
          continue;
        }
        const st = fs.statSync(liveFile, { bigint: true });
        stoppedFileMatches.set(
          entry.name,
          `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` === entry.identity,
        );
      }
    }
  }
  return {
    dirs,
    files,
    journalRel,
    stoppedFileMatches,
    state: f._snapshotState(),
    extra: structuredClone(extra),
  };
}
function materializeSnapshot(t, snap, options) {
  assert.equal(workerSlotInUse, false, "Worker slot already in use");
  workerSlotInUse = true;
  t.after(() => {
    workerSlotInUse = false;
    fs.rmSync(WORKER_SLOT_ROOT, { recursive: true, force: true });
  });
  fs.rmSync(WORKER_SLOT_ROOT, { recursive: true, force: true });
  fs.mkdirSync(WORKER_SLOT_ROOT, { recursive: true });
  const root = fs.realpathSync(WORKER_SLOT_ROOT);
  for (const { rel, mode } of snap.dirs) {
    const full = path.join(root, rel);
    fs.mkdirSync(full, { mode });
    if ((mode & 0o077) === 0) fs.chmodSync(full, mode);
  }
  // Place restored files strictly in the past relative to the filesystem's coarse clock tick so
  // any same-size in-place overwrite immediately changes mtimeNs when compared against stoppedFiles.
  for (const { rel, data, mode } of snap.files) {
    const full = path.join(root, rel);
    fs.writeFileSync(full, data, { mode });
    if ((mode & 0o111) !== 0 || (mode & 0o077) === 0) fs.chmodSync(full, mode);
    fs.utimesSync(full, SEED_MTIME, SEED_MTIME);
  }
  const f = attachFixture(t, root, options, structuredClone(snap.state));
  if (snap.stoppedFileMatches) {
    const journalPath = path.join(root, snap.journalRel);
    const journal = F.readJson(journalPath);
    let changed = false;
    for (const entry of journal.stoppedFiles) {
      if (!entry.identity) continue;
      if (snap.stoppedFileMatches.get(entry.name) === true) {
        const st = fs.statSync(path.join(f.home, entry.name), { bigint: true });
        entry.identity = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
        changed = true;
      } else {
        entry.identity = `0:${entry.identity.split(":").slice(1).join(":")}`;
        changed = true;
      }
    }
    if (changed)
      fs.writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
  }
  return { f, extra: structuredClone(snap.extra) };
}
async function withSnapshot(t, key, options, build) {
  if (!WORKER_SLOT_ROOT || workerSlotInUse || options._root || options.leases === true) {
    return build(options);
  }
  const existing = SNAPSHOTS.get(key);
  if (existing) return materializeSnapshot(t, existing, options);
  workerSlotInUse = true;
  t.after(() => {
    workerSlotInUse = false;
    fs.rmSync(WORKER_SLOT_ROOT, { recursive: true, force: true });
  });
  fs.rmSync(WORKER_SLOT_ROOT, { recursive: true, force: true });
  fs.mkdirSync(WORKER_SLOT_ROOT, { recursive: true });
  const root = fs.realpathSync(WORKER_SLOT_ROOT);
  const built = await build({ ...options, _root: root });
  SNAPSHOTS.set(key, captureSnapshot(built.f, built.extra));
  return built;
}

test("swap retains a real SQLite WAL-mode database, settings, absence records and paired source config", async (t) => {
  const f = fixture(t);
  const result = await f.engine.apply(f.planPath);
  assert.equal(result.status, "committed");
  assert.deepEqual(f.calls, ["stop", "reload", "start"]);
  const receipt = verifyBackup(f.plan);
  assert.equal(
    receipt.records.find((record) => record.name === "userdata/state.sqlite").absent,
    true,
  );
  const copy = new DatabaseSync(
    path.join(f.plan.transactionDir, "backup/userdata/statev2.sqlite"),
    { readOnly: true },
  );
  try {
    assert.equal(copy.prepare("SELECT value FROM history").get().value, "retained-history");
  } finally {
    copy.close();
  }
  assert.equal(
    fs.readFileSync(path.join(f.plan.transactionDir, "backup/userdata/settings.json"), "utf8"),
    '{"theme":"dark"}\n',
  );
  assert.equal(F.hashFile(f.plan.service.configPath), f.plan.target.config.sha256);
  await assert.rejects(f.engine.apply(f.planPath), /already exists/);
  assert.equal(f.calls.filter((call) => call === "start").length, 1);
});

test("changed compatibility binding or payload blocks before stopping", async (t) => {
  const f = fixture(t, { leases: false });
  fs.appendFileSync(f.plan.target.executable.path, "changed");
  await assert.rejects(f.engine.apply(f.planPath), /digest mismatch/);
  assert.deepEqual(f.calls, []);
});

test("unlisted database blocks before stopping", async (t) => {
  const f = fixture(t, { leases: false });
  fs.writeFileSync(path.join(f.userdata, "other.sqlite"), "unaccounted");
  await assert.rejects(f.engine.apply(f.planPath), /Unlisted database/);
  assert.deepEqual(f.calls, []);
});

test("lost stop response reconciles stopped state and resumes without repeating stop", async (t) => {
  const f = fixture(t, { leases: false });
  f.stopError = true;
  await assert.rejects(f.engine.apply(f.planPath), /lost stop response/);
  assert.equal((await f.engine.status(f.planPath)).status, "unknown");
  assert.equal((await f.engine.reconcile(f.planPath)).phase, "stopped");
  assert.equal((await f.engine.resume(f.planPath)).status, "committed");
  assert.deepEqual(f.calls, ["stop", "reload", "start"]);
});

test("lost start response is never replayed and successful observation reconciles commit", async (t) => {
  const f = fixture(t, { leases: false });
  f.startError = true;
  await assert.rejects(f.engine.apply(f.planPath), /lost start response/);
  assert.equal((await f.engine.status(f.planPath)).status, "recovery-required");
  assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
  assert.equal(f.calls.filter((call) => call === "start").length, 1);
});

test("uncertain target start retains target config and changed database without rollback", async (t) => {
  const f = fixture(t, { leases: false });
  f.startError = true;
  f.targetProofError = true;
  const oldHash = F.hashFile(path.join(f.userdata, "statev2.sqlite"));
  await assert.rejects(f.engine.apply(f.planPath), /lost start response/);
  const database = new DatabaseSync(path.join(f.userdata, "statev2.sqlite"));
  database.exec("INSERT INTO history(value) VALUES ('target-write');");
  database.close();
  assert.equal((await f.engine.reconcile(f.planPath)).status, "recovery-required");
  await assert.rejects(f.engine.resume(f.planPath), /reconciled/);
  assert.notEqual(F.hashFile(path.join(f.userdata, "statev2.sqlite")), oldHash);
  assert.equal(F.hashFile(f.plan.service.configPath), f.plan.target.config.sha256);
  assert.equal(f.calls.filter((call) => call === "start").length, 1);
});

test("journal cannot be reused by a changed exact plan", async (t) => {
  const f = fixture(t, { leases: false });
  f.stopError = true;
  await assert.rejects(f.engine.apply(f.planPath));
  f.raw.timeoutMs = 2000;
  f.writePlan();
  await assert.rejects(f.engine.status(f.planPath), /another exact plan/);
});

test("clean native metadata transition preserves the paired original metadata backup", async (t) => {
  const f = fixture(t, { launcher: true, leases: false });
  assert.equal((await f.engine.apply(f.planPath)).status, "committed");
  assert.equal(
    F.hashFile(path.join(f.home, "runtime/service-state.json")),
    f.plan.runtimeState.target.sha256,
  );
  assert.equal(
    F.hashFile(path.join(f.plan.transactionDir, "backup/runtime/service-state.json")),
    f.plan.runtimeState.source.sha256,
  );
});

test("native source pending update cannot be discarded", async (t) => {
  const f = fixture(t, { launcher: true, leases: false });
  f.raw.runtimeState.source = f.artifact(
    f.raw.runtimeState.source.path,
    JSON.stringify({
      protocol: 4,
      activeVersion: f.raw.source.version,
      update: { status: "pending" },
    }),
  );
  f.writePlan();
  await assert.rejects(f.engine.apply(f.planPath), /pending or unknown/);
  assert.deepEqual(f.calls, []);
});

test("native pending update blocks a direct target without runtime-state transition", async (t) => {
  const f = fixture(t, { leases: false });
  fs.mkdirSync(path.join(f.home, "runtime"));
  fs.writeFileSync(
    path.join(f.home, "runtime/service-state.json"),
    JSON.stringify({ protocol: 4, activeVersion: "1.2.3", update: { status: "pending" } }),
  );
  await assert.rejects(f.engine.apply(f.planPath), /pending or unknown/);
  assert.deepEqual(f.calls, []);
});

test("exclusive SQLite ownership releases automatically without deleting persistent locks", (t) => {
  const f = fixture(t, { leases: false });
  const lockDirectory = path.join(f.root, "locks");
  const release = acquireLocks(f.plan, lockDirectory);
  const lockPath = path.join(f.home, ".server-swap-lock.sqlite");
  const inode = fs.statSync(lockPath).ino;
  try {
    assert.throws(() => acquireLocks(f.plan, lockDirectory), /another server-swap is running/);
  } finally {
    release();
  }
  const again = acquireLocks(f.plan, lockDirectory);
  try {
    assert.equal(fs.statSync(lockPath).ino, inode);
  } finally {
    again();
  }
  fs.chmodSync(lockDirectory, 0o755);
  assert.throws(
    () => acquireLocks(f.plan, lockDirectory),
    /unavailable: Control directory must be/,
  );
});

test("state mutation after backup blocks target start", async (t) => {
  const f = fixture(t, { leases: false });
  f.service.reload = async () => {
    fs.appendFileSync(path.join(f.userdata, "settings.json"), "changed");
  };
  await assert.rejects(f.engine.apply(f.planPath), /digest mismatch/);
  assert.equal(f.calls.includes("start"), false);
  assert.ok(fs.existsSync(path.join(f.plan.transactionDir, "backup/receipt.json")));
});

test("hashing a large state file uses bounded chunks", (t) => {
  const f = fixture(t, { leases: false });
  const file = path.join(f.root, "large");
  const fd = fs.openSync(file, "w");
  try {
    for (let i = 0; i < 24; i++) fs.writeSync(fd, Buffer.alloc(1024 * 1024, i));
  } finally {
    fs.closeSync(fd);
  }
  assert.match(F.hashFile(file), /^[a-f0-9]{64}$/);
  assert.throws(() => F.checked({ path: file, sha256: F.hashFile(file) }), /16 MiB/);
  assert.doesNotThrow(() => F.verifyArtifact({ path: file, sha256: F.hashFile(file) }));
});

test("unsafe target tags, state placement, launcher metadata and payload symlinks fail closed", (t) => {
  const f = fixture(t, { leases: false });
  assert.throws(
    () => F.validatePlan({ ...f.raw, target: { ...f.raw.target, version: "latest" } }),
    /Exact/,
  );
  assert.throws(
    () => F.validatePlan({ ...f.raw, stateDir: path.join(f.home, "operations") }),
    /outside/,
  );
  assert.throws(
    () =>
      F.validatePlan({
        ...f.raw,
        target: { ...f.raw.target, argv: [f.raw.target.argv[0], "__service-launcher"] },
      }),
    /metadata|service-state/,
  );
  fs.symlinkSync(f.raw.source.executable.path, path.join(f.raw.target.payload.root, "alias"));
  assert.throws(() => F.verifyPayload(f.plan.target), /symlink/);
});

function selectDropIn(f) {
  const base = f.artifact(
    path.join(f.root, "host-tooling-t3.service"),
    "[Service]\nUser=fixture-operator\nExecStart=/opt/base/t3 --no-browser\nEnvironment=T3CODE_HOME=/opt/base-home\nKillMode=control-group\n",
  );
  const source = f.artifact(
    f.raw.source.config.path,
    `[Service]\nExecStart=\nExecStart=${f.raw.source.argv.join(" ")}\nEnvironment=T3CODE_HOME=${f.home}\n`,
  );
  const target = f.artifact(
    f.raw.target.config.path,
    `[Service]\nExecStart=\nExecStart=${f.raw.target.argv.join(" ")}\nEnvironment=T3CODE_HOME=${f.home}\n`,
  );
  const selected = f.artifact(
    path.join(f.root, "host-tooling-t3.service.d/jones-code.conf"),
    fs.readFileSync(source.path),
  );
  const policy = f.artifact(
    path.join(f.root, "host-tooling-t3.service.d/resources.conf"),
    "[Service]\nMemoryMax=8G\n",
  );
  f.raw.service = {
    ...f.raw.service,
    manager: "systemd-system",
    name: "host-tooling-t3.service",
    configPath: selected.path,
    fragment: base,
    dropIns: [selected, policy],
  };
  f.raw.source.config = source;
  f.raw.target.config = target;
  f.writePlan();
  return { base, selected, policy };
}

test("selected ExecStart override swap preserves named User, base fragment and other drop-ins", async (t) => {
  const f = fixture(t, { leases: false });
  const files = selectDropIn(f);
  assert.equal((await f.engine.apply(f.planPath)).status, "committed");
  assert.equal(F.hashFile(files.selected.path), f.plan.target.config.sha256);
  assert.equal(F.hashFile(files.base.path), files.base.sha256);
  assert.equal(F.hashFile(files.policy.path), files.policy.sha256);
  assert.equal(
    F.hashFile(path.join(f.plan.transactionDir, "backup/original-service-config")),
    f.plan.source.config.sha256,
  );
  assert.doesNotThrow(() => Native.verifyLiveConfigIdentity(f.plan));
  assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
});

test("drift in a bound systemd fragment blocks the selected drop-in swap before stop", async (t) => {
  const f = fixture(t, { leases: false });
  const files = selectDropIn(f);
  fs.appendFileSync(files.base.path, "User=someone-else\n");
  await assert.rejects(f.engine.apply(f.planPath), /digest mismatch/);
  assert.deepEqual(f.calls, []);
});

test("a selected live drop-in cannot jump to the target hash before install intent", (t) => {
  const f = fixture(t, { leases: false });
  const files = selectDropIn(f);
  fs.copyFileSync(f.plan.target.config.path, files.selected.path);
  assert.throws(() => Native.verifyLiveConfigIdentity(f.plan), /journal phase/);
});

test("ambiguous duplicate drop-in names and order are rejected", (t) => {
  const f = fixture(t, { leases: false });
  selectDropIn(f);
  assert.throws(
    () =>
      F.validatePlan({
        ...f.plan,
        service: { ...f.plan.service, dropIns: [...f.plan.service.dropIns].reverse() },
      }),
    /lexicographic/,
  );
  const duplicate = {
    ...f.plan.service.dropIns[0],
    path: path.join(f.root, "other/jones-code.conf"),
  };
  assert.throws(
    () =>
      F.validatePlan({
        ...f.plan,
        service: { ...f.plan.service, dropIns: [f.plan.service.dropIns[0], duplicate] },
      }),
    /unique names/,
  );
});

test("unresolved prior transaction fences a different id and state directory after worker exit", async (t) => {
  const f = fixture(t, { leases: false });
  f.stopError = true;
  await assert.rejects(f.engine.apply(f.planPath), /lost stop response/);
  const first = F.readJson(path.join(f.home, ".fixture-owner.json"));
  f.raw.id = "different-swap";
  f.raw.stateDir = path.join(f.root, "different-operations");
  f.writePlan();
  await assert.rejects(f.engine.apply(f.planPath), /unresolved prior transaction/);
  assert.equal(F.readJson(path.join(f.home, ".fixture-owner.json")).planDigest, first.planDigest);
  assert.deepEqual(f.calls, ["stop"]);
});

for (const operation of ["reconcile", "resume"]) {
  test(`${operation}: failed revalidation of a historical commit cannot produce a current committed status`, async (t) => {
    const f = fixture(t, { leases: false });
    assert.equal((await f.engine.apply(f.planPath)).status, "committed");
    f.targetProofError = true;
    assert.equal((await f.engine.status(f.planPath)).status, "committed-unverified");
    const reconciliation = await f.engine[operation](f.planPath);
    assert.equal(reconciliation.status, "unknown");
    assert.equal(reconciliation.phase, "committed");
    assert.equal((await f.engine.status(f.planPath)).status, "unknown");
    assert.equal(F.readJson(path.join(f.home, ".fixture-owner.json")).status, "unknown");
  });

  test(`${operation}: committed payload drift found during preflight also invalidates its durable status and owner`, async (t) => {
    const f = fixture(t, { leases: false });
    assert.equal((await f.engine.apply(f.planPath)).status, "committed");
    fs.appendFileSync(f.plan.target.executable.path, "drift");
    assert.equal((await f.engine[operation](f.planPath)).status, "unknown");
    assert.equal((await f.engine.status(f.planPath)).status, "unknown");
    assert.equal(F.readJson(path.join(f.home, ".fixture-owner.json")).status, "unknown");
  });
}

for (const [sourceDistribution, targetDistribution] of [
  ["t3", "jones"],
  ["jones", "jones"],
]) {
  test(`qualified ${sourceDistribution} to ${targetDistribution} exact-version swap retains the source pair`, async (t) => {
    const f = fixture(t, { sourceDistribution, targetDistribution, leases: false });
    const result = await f.engine.apply(f.planPath);
    assert.equal(result.status, "committed");
    assert.equal(verifyBackup(f.plan).source.distribution, sourceDistribution);
    assert.equal(result.identity.version, f.plan.target.version);
    assert.equal(F.hashFile(f.plan.service.configPath), f.plan.target.config.sha256);
    assert.deepEqual(f.calls, ["stop", "reload", "start"]);
  });
}

test("known before-start failure can resume the same plan after restoring its exact inputs", async (t) => {
  const f = fixture(t, { leases: false });
  const settings = path.join(f.userdata, "settings.json");
  const reload = f.service.reload;
  f.service.reload = async () => {
    await reload();
    fs.appendFileSync(settings, "changed");
  };
  await assert.rejects(f.engine.apply(f.planPath), /digest mismatch/);
  assert.equal((await f.engine.status(f.planPath)).status, "failed-before-start");
  fs.copyFileSync(path.join(f.plan.transactionDir, "backup/userdata/settings.json"), settings);
  assert.equal((await f.engine.resume(f.planPath)).status, "committed");
  assert.equal(f.calls.filter((call) => call === "stop").length, 1);
  assert.equal(f.calls.filter((call) => call === "start").length, 1);
});

// Fails one durable write and every later one. That is what the disk holds after a kill at that
// point, and also after the disk fills there. The returned function is the next, healthy process.
function dieAtWrite(t, matches, recorded) {
  const write = F.writeJson;
  const recover = () => {
    F.writeJson = write;
  };
  t.after(recover);
  let dead = false;
  F.writeJson = (file, value) => {
    if (!dead && matches(value, file)) {
      dead = true;
      if (recorded) write(file, value);
    }
    if (dead) throw new Error("ENOSPC or killed");
    write(file, value);
  };
  return recover;
}
const EFFECTS = [
  ["stop", "stopped"],
  ["backup", "backed-up"],
  ["install-runtime-state", "runtime-configured"],
  ["install-config", "configured"],
  ["reload", "loaded"],
  ["start", "target-started"],
];
const INTERRUPTIONS = EFFECTS.flatMap(([pending, phase]) => [
  { name: `before ${pending} ran`, matches: (v) => v.pending === pending, recorded: true },
  { name: `after ${pending} ran`, matches: (v) => v.phase === phase, recorded: false },
]);
async function interrupted(t, interruption, options = { launcher: true, leases: false }) {
  const normalized = { leases: false, ...options };
  const key = `interrupted:${interruption.name}:${F.canonical(normalized)}`;
  const { f } = await withSnapshot(t, key, normalized, async (opts) => {
    const built = fixture(t, opts);
    const recover = dieAtWrite(t, interruption.matches, interruption.recorded);
    await assert.rejects(built.engine.apply(built.planPath), /ENOSPC or killed/);
    recover();
    return { f: built, extra: null };
  });
  return f;
}
const starts = (f) => f.calls.filter((call) => call === "start").length;
const databaseHash = (f) => F.hashFile(path.join(f.userdata, "statev2.sqlite"));
const setAside = (f) =>
  fs.readdirSync(f.plan.transactionDir).filter((name) => name.startsWith("backup.incomplete-"));

for (const interruption of INTERRUPTIONS) {
  test(`interrupted ${interruption.name}: rollback alone brings the previous server back`, async (t) => {
    const f = await interrupted(t, interruption);
    const before = databaseHash(f);
    assert.match((await f.engine.status(f.planPath)).next, /cli\.cjs' rollback '/);
    if (interruption.name === "after start ran") {
      await assert.rejects(f.engine.rollback(f.planPath), /never stops a server/);
      assert.equal(f.running, TARGET);
      assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
      return;
    }
    const result = await f.engine.rollback(f.planPath);
    assert.equal(result.status, "rolled-back");
    assert.equal(f.running, SOURCE);
    assert.equal(starts(f), interruption.name === "before stop ran" ? 0 : 1);
    assert.equal(databaseHash(f), before);
    assert.equal(F.hashFile(f.plan.service.configPath), f.plan.source.config.sha256);
    assert.equal(
      F.hashFile(path.join(f.home, "runtime/service-state.json")),
      f.plan.runtimeState.source.sha256,
    );
    f.raw.id = "next-swap";
    f.writePlan();
    assert.equal((await f.engine.apply(f.planPath)).status, "committed");
  });

  test(`interrupted ${interruption.name}: reconcile then resume continues the swap`, async (t) => {
    const f = await interrupted(t, interruption);
    const reconciled = await f.engine.reconcile(f.planPath);
    if (interruption.name === "before start ran") {
      // Whether that start ran is not knowable from here, so it is never repeated.
      assert.equal(reconciled.status, "recovery-required");
      assert.match(reconciled.next, /cli\.cjs' rollback '/);
      assert.equal(starts(f), 0);
      return;
    }
    assert.equal((await f.engine.resume(f.planPath)).status, "committed");
    assert.equal(f.running, TARGET);
    assert.equal(starts(f), 1);
    assert.equal(f.calls.filter((call) => call === "stop").length, 1);
    verifyBackup(f.plan);
  });
}

const at = (name) => INTERRUPTIONS.find((interruption) => interruption.name === name);
const ROLLBACK_INTERRUPTIONS = [
  { name: "before restoring", matches: (v) => v.pending === "rollback", recorded: true },
  { name: "after restoring", matches: (v) => v.phase === "source-restored", recorded: false },
  { name: "before starting", matches: (v) => v.pending === "start-source", recorded: true },
  { name: "after starting", matches: (v) => v.phase === "rolled-back", recorded: false },
];
async function interruptedRollback(t, interruption, options = { launcher: true, leases: false }) {
  const { matches, recorded } = interruption;
  const normalized = { launcher: true, leases: false, ...options };
  const key = `interruptedRollback:${interruption.name}:${F.canonical(normalized)}`;
  const { f } = await withSnapshot(t, key, normalized, async (opts) => {
    const built = await interrupted(t, at("before start ran"), opts);
    const recover = dieAtWrite(t, matches, recorded);
    await assert.rejects(built.engine.rollback(built.planPath), /ENOSPC or killed/);
    recover();
    return { f: built, extra: null };
  });
  return f;
}
for (const interruption of ROLLBACK_INTERRUPTIONS)
  test(`rollback interrupted ${interruption.name} is finished by running it again`, async (t) => {
    const f = await interruptedRollback(t, interruption);
    await assert.rejects(f.engine.resume(f.planPath), /cli\.cjs' rollback '/);
    await assert.rejects(f.engine.reconcile(f.planPath), /already being rolled back/);
    assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
    assert.equal(f.running, SOURCE);
    assert.equal(starts(f), 1);
  });

// What a person can tell without the tool: which server runs and which one used the data.
const canKeepNew = (f) => f.wrote(TARGET) && !f.broken;
const updatedItself = (f) => ![SOURCE, TARGET, null].includes(f.running);
const isComplete = (f) =>
  Boolean(live(f)?.includes("retained-history")) && (canKeepNew(f) || !f.wrote(TARGET));
const ONE_FOLDER = /^To have .* back instead, move everything in that one folder/;
const PUT_BACK = /^To keep what is there now instead, put back (.*) by hand/;
// The folder a person would want back, of those the advice lists with their times: the last one
// with work that they did not choose to go back from, or else with what was there all along.
function wantedFolder(f, advice) {
  const folders = [...advice.matchAll(/(\/\S*\/replaced) \([^:]+T[\d:.]+Z: ([^)]+)\)/g)];
  const wanted =
    f.writes.findLast((each) => !f.wentBackFrom.has(each) && !f.strays.includes(each)) ??
    (f.broken ? undefined : "retained-history");
  const found = databases(f).filter(({ values }) => values.includes(wanted));
  return folders.findLast(([, folder]) =>
    found.some(({ name }) => path.join(f.root, name).startsWith(folder)),
  );
}
// What the advice says to do by hand: everything from that folder, and nothing from another.
function moveFolderBack(f, advice) {
  const [, folder, names] = wantedFolder(f, advice);
  const databases = names.split(", ").map(Native.databaseOf);
  for (const name of databases.flatMap((each) => [each, `${each}-wal`, `${each}-shm`]))
    assert.ok(!fs.existsSync(path.join(f.home, name)), `${name} is there already`);
  for (const name of names.split(", "))
    fs.renameSync(path.join(folder, name), path.join(f.home, name));
  for (const each of live(f)) f.wentBackFrom.delete(each);
}
// The least that the advice says is enough.
function putBack(f, _advice, sentence) {
  for (const name of PUT_BACK.exec(sentence)[1].split(", ")) {
    assert.ok(PLAIN.includes(name) && sentence.includes(` for ${path.basename(name)}`), sentence);
    const empty = name === "userdata/settings.json" ? "{}" : "[]";
    fs.writeFileSync(path.join(f.home, name), empty, { flag: "wx" });
  }
}
const BY_HAND = [
  [ONE_FOLDER, moveFolderBack],
  [PUT_BACK, putBack],
];
// Work in the live database that nobody has chosen to go back from.
const wantsLive = (f) =>
  f.writes.some(
    (each) => !f.wentBackFrom.has(each) && !f.strays.includes(each) && live(f)?.includes(each),
  );
const FACTS = [
  [/^If the server that runs now shows everything it should/, isComplete],
  [/^If not, stop it: .* set-aside '/, (f) => !isComplete(f)],
  [/^To keep what is there now/, isComplete],
  [/^To go back to the backup/, (f) => !isComplete(f)],
  [/^If only the previous release has used/, (f) => !f.wrote(TARGET)],
  [/^If the new release never used this data/, (f) => !f.wrote(TARGET)],
  [/^If the new one has used it/, (f) => f.wrote(TARGET)],
  [/^If the new release has used it/, canKeepNew],
  [/^To keep what the new release wrote/, canKeepNew],
  [/^To return to the data as it was/, (f) => f.wrote(TARGET) && Boolean(f.broken)],
  [/^If the previous server is what runs/, (f) => f.running === SOURCE],
  [/^If the new server (is what runs|comes up)/, (f) => f.running === TARGET],
  [/^If it is stopped/, (f) => f.running === null],
  [/^To keep what version/, () => true],
  // Work that nobody has chosen to go back from has to come back, where that is possible.
  [
    /^To put the backup back/,
    (f, advice) =>
      !wantsLive(f) && !(/To have .* back instead/.test(advice) && wantedFolder(f, advice)),
  ],
  [
    /^To have .* back instead/,
    (f, advice, sentence) => {
      const [, folder] = wantedFolder(f, advice) ?? [];
      return Boolean(folder) && (/one of these/.test(sentence) || sentence.includes(folder));
    },
  ],
  [/^(Or try the swap again|To continue the swap)/, () => false],
];
const STOP = "systemctl --user stop fixture.service";
const START =
  "systemctl --user daemon-reload; systemctl --user reset-failed fixture.service; systemctl --user start fixture.service";
async function type(f, command, again = false) {
  const swap = /cli\.cjs' ([\w-]+) '([^']+)'$/.exec(command);
  // Without a database here this only finishes what an earlier one began.
  if (swap?.[1] === "set-aside") f.goBack(live(f) ?? []);
  if (swap) return await f.engine[swap[1]](swap[2]);
  // It only looks, and no test may use sudo.
  if (command.startsWith("sudo lsof ")) return undefined;
  if (command === STOP) f.goDown();
  else if (command === START) {
    if (!f.running) f.restartHost();
  } else {
    // Only the tool may move state, except to repair what keeps the tool from reading it.
    const repair = /^(chmod u\+rw|printf '%s\\n' 'fixture-environment' >|mv -f '[^']*else where)/;
    assert.ok(!command.includes(f.userdata) || repair.test(command), command);
    const { status, stderr } = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" });
    if (!again) assert.equal(status, 0, `${command}: ${stderr}`);
  }
  return undefined;
}
// Sentences, without splitting inside a command.
const sentences = (advice) =>
  advice.match(/(?:`[^`]*`|\.(?! [A-Z])|[^`.])+/g).map((sentence) => sentence.trim());
const commandsIn = (text) => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
// Does only what the tool says, taking the first branch that fits, until the swap is closed.
// `twice` types every command a second time, as after a lost connection or from shell history.
// `before` runs before each command, with its number: what happens between reading and typing.
async function followAdvice(f, advice, { twice = false, before = () => {} } = {}) {
  const typed = [];
  while (advice) {
    assert.ok(typed.length < 16, `still going after:\n${typed.join("\n")}`);
    let taking = false,
      answer;
    for (const sentence of sentences(advice)) {
      const commands = commandsIn(sentence);
      if (sentence.startsWith("Then")) {
        if (!taking) continue;
      } else if (taking) break;
      else {
        const fact = FACTS.find(([pattern]) => pattern.test(sentence));
        const byHand = BY_HAND.find(([pattern]) => pattern.test(sentence))?.[1];
        taking =
          Boolean(byHand || commands.length > 0) && (fact ? fact[1](f, advice, sentence) : true);
        if (!taking) continue;
        byHand?.(f, advice, sentence);
      }
      try {
        for (const command of commands) {
          typed.push(command);
          before(typed.length);
          answer = await type(f, command);
          if (twice) answer = await type(f, command, true);
        }
      } catch (error) {
        if (error instanceof assert.AssertionError) throw error;
        answer = { next: error.message };
        break;
      }
    }
    assert.ok(taking, `nothing to do in: ${advice}`);
    advice = answer.next;
  }
  const { phase, status } = F.readJson(path.join(f.plan.transactionDir, "journal.json"));
  assert.ok(
    ["committed", "rolled-back", "kept"].includes(status),
    `${status} after:\n${typed.join("\n")}`,
  );
  if (phase === "kept") assert.ok(updatedItself(f), `${f.running} was kept`);
  else assert.equal(f.running, phase === "committed" ? TARGET : SOURCE);
  return typed;
}
const messageOf = (promise) =>
  promise.then(
    (result) => result.next ?? "",
    (error) => error.message,
  );
// Every database under the fixture with what is in it. Each is opened as a copy (or read-only
// immutable when no companion -wal/-journal exists), so that looking changes nothing; a mix of two
// databases fails here.
function readDatabase(f, name) {
  const full = path.join(f.root, name);
  if (!fs.existsSync(full)) return undefined;
  const hasCompanion = fs.existsSync(`${full}-wal`) || fs.existsSync(`${full}-journal`);
  if (!hasCompanion) {
    const url = pathToFileURL(full);
    url.searchParams.set("immutable", "1");
    const db = new DatabaseSync(url, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok", name);
      const rows = db.prepare("SELECT value FROM history ORDER BY id").all();
      return rows.map(({ value }) => value);
    } finally {
      db.close();
    }
  }
  const scratch = fs.mkdtempSync(path.join(TEMP_ROOT, "server-swap-look-"));
  const copy = path.join(scratch, "statev2.sqlite");
  try {
    for (const suffix of ["", "-wal", "-journal"])
      if (fs.existsSync(full + suffix)) fs.copyFileSync(full + suffix, copy + suffix);
    const db = new DatabaseSync(copy);
    try {
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok", name);
      const rows = db.prepare("SELECT value FROM history ORDER BY id").all();
      return rows.map(({ value }) => value);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(scratch, { recursive: true });
  }
}
function databases(f) {
  return fs
    .readdirSync(f.root, { recursive: true })
    .filter((name) => name.endsWith("statev2.sqlite"))
    .map((name) => ({ name, values: readDatabase(f, name) }));
}
const live = (f) => readDatabase(f, "home/userdata/statev2.sqlite");
// What people wrote has to be in the database that is live in the end. Some other folder will only
// do for what the person chose to go back from.
function assertNothingLost(f) {
  if (f.writes.length === 0) return;
  const all = databases(f);
  const kept = all.flatMap((database) => database.values);
  const liveValues = all.find(({ name }) => name === "home/userdata/statev2.sqlite")?.values;
  for (const write of f.writes) {
    assert.ok(kept.includes(write), `${write} is gone`);
    const wentBack =
      f.wentBackFrom.has(write) || (f.running === SOURCE && write.includes(`written-by-${TARGET}`));
    if (!wentBack && !f.strays.includes(write))
      assert.ok(liveValues.includes(write), `${write} is not in the live database`);
  }
}
const EVENTS = {
  "nothing else": () => {},
  "a host restart": (f) => f.restartHost(),
  "a host restart whose server wrote and went down": (f) => {
    f.restartHost();
    f.write();
    f.goDown();
  },
  "the new release run by hand and stopped": (f) => {
    f.installByHand("target");
    f.restartHost();
    f.write();
    f.goDown();
  },
  "the new release run by hand, then the previous config put back under it": (f) => {
    f.installByHand("target");
    f.restartHost();
    f.write();
    f.installByHand("source");
  },
  "the new release installed by hand and unable to start": (f) => {
    f.broken = { version: TARGET };
    f.installByHand("target");
    f.restartHost();
  },
  "the new release writing data and then crashing": (f) => {
    f.broken = { version: TARGET, writes: true, leavesWal: true };
    f.installByHand("target");
    f.restartHost();
  },
};
// Only a launcher does this. "1.2.4" can come only from the previous release, and "9.9.9" from either.
const UPDATES = {
  "a host restart whose server updated itself": (f) => {
    f.restartHost();
    f.updateItself(f.running === SOURCE ? "1.2.4" : "9.9.9");
  },
  "a host restart whose server updated itself twice and went down": (f) => {
    f.restartHost();
    if (f.running === SOURCE) f.updateItself("1.2.4");
    f.updateItself("9.9.9");
    f.goDown();
  },
};
const ALL_EVENTS = { ...EVENTS, ...UPDATES };
registerTask(
  "advice-case",
  async (t, { event, launcher, arrangeKind, interruptionName, mode, number }) => {
    const happen = ALL_EVENTS[event];
    const arrange = arrangeKind === "interrupted" ? interrupted : interruptedRollback;
    const list = arrangeKind === "interrupted" ? INTERRUPTIONS : ROLLBACK_INTERRUPTIONS;
    const interruption = list.find((each) => each.name === interruptionName);
    const f = await arrange(t, interruption, { launcher, leases: false });
    happen(f);
    const complete = fs.existsSync(path.join(f.plan.transactionDir, "backup/receipt.json"));
    if (f.broken?.writes && !complete) {
      // Nothing can go back without a backup. The new release has to be repaired.
      f.goDown();
      await assert.rejects(f.engine.rollback(f.planPath), /To keep what the new release wrote/);
      f.broken = null;
    }
    const { next } = await f.engine.status(f.planPath);
    let options = {};
    if (mode === "twice") options = { twice: true };
    else if (mode === "before") {
      // Someone who put the previous config under new data has already chosen what a restart
      // does. Nothing the tool prints may ever lead there.
      const chosen = f.hazard;
      options = {
        before(typed) {
          if (typed !== number || (chosen && f.hazard)) return;
          f.restartHost();
          // Every other one goes down again, and leaves its -wal.
          if (number % 2 === 1 && f.running) f.crash();
        },
      };
    }
    const typed = await followAdvice(f, next, options);
    assertNothingLost(f);
    return typed.length;
  },
);
for (const event of Object.keys(ALL_EVENTS))
  coordinatedTest(
    `after ${event}, the printed advice always ends with one server running`,
    async (t, pool) => {
      const combos = [];
      for (const launcher of event in UPDATES ? [true] : [true, false])
        for (const [interruption, arrangeKind] of [
          ...INTERRUPTIONS.map((each) => [each, "interrupted"]),
          ...ROLLBACK_INTERRUPTIONS.map((each) => [each, "interruptedRollback"]),
        ]) {
          if (!launcher && interruption.name.includes("install-runtime-state")) continue;
          combos.push({ launcher, arrangeKind, interruptionName: interruption.name });
        }
      await Promise.all(
        combos.map(async ({ launcher, arrangeKind, interruptionName }) => {
          const name = `${launcher ? "launcher" : "direct"}, ${interruptionName}`;
          const basePayload = { event, launcher, arrangeKind, interruptionName };
          let commands = 0;
          await t.test(name, async () => {
            commands = await pool.run("advice-case", { ...basePayload, mode: "normal" });
          });
          const followUps = [
            t.test(`${name}, every command typed twice`, () =>
              pool.run("advice-case", { ...basePayload, mode: "twice" }),
            ),
          ];
          for (let number = 1; number <= commands; number++)
            followUps.push(
              t.test(`${name}, a server starting before command ${number}`, () =>
                pool.run("advice-case", { ...basePayload, mode: "before", number }),
              ),
            );
          await Promise.all(followUps);
        }),
      );
    },
  );

// The new release wrote, crashed and cannot come back; only the backup can bring a server up.
async function restorable(t, options = {}) {
  const normalized = { launcher: true, leases: false, ...options };
  const key = `restorable:${F.canonical(normalized)}`;
  const { f, extra } = await withSnapshot(t, key, normalized, async (opts) => {
    const built = await interrupted(t, at("after start ran"), opts);
    built.crash();
    built.broken = { version: TARGET };
    if (opts.previousBack) built.installByHand("source");
    const refusal = await messageOf(built.engine.rollback(built.planPath));
    assert.match(refusal, /put the backup back: `[^`]+ restore '[^`]+'`\. Then: `[^`]+ rollback '/);
    built.goBack();
    return { f: built, extra: { refusal } };
  });
  return { f, refusal: extra.refusal };
}
const LAYOUTS = {
  launcher: { launcher: true },
  "direct, with a -wal in the backup": { launcher: false, wal: true },
  // Here a host restart brings up the previous server, on whatever is there by then.
  "launcher, previous version already back": { launcher: true, previousBack: true },
  "direct, previous config already back": { launcher: false, previousBack: true },
};
// Every step a command takes that something else can come between: each change to a file, and each
// look at the service. `event` runs before the given one; "killed" also stops all that follow.
function atStep(t, f, step, event) {
  let steps = 0,
    busy = false;
  const real = [];
  const hook = (object, name) => {
    const original = object[name];
    real.push(() => {
      object[name] = original;
    });
    object[name] = (...args) => {
      if (!busy) {
        steps += 1;
        if (event === "killed" ? steps >= step : steps === step) {
          if (event === "killed") throw new Error("killed");
          busy = true;
          event(f);
          busy = false;
        }
      }
      return original.apply(object, args);
    };
  };
  for (const name of ["mkdirSync", "copyFileSync", "linkSync", "renameSync", "unlinkSync"])
    hook(fs, name);
  hook(f.service, "observe");
  const stop = () => {
    for (const undo of real.splice(0)) undo();
    return steps;
  };
  t.after(stop);
  return stop;
}
async function stepsOf(t, options, operation) {
  const { f } = await restorable(t, options);
  const stop = atStep(t, f, Infinity);
  await f.engine[operation](f.planPath);
  return stop();
}
const boot = (f) => {
  // Someone who put the previous version back under the new data chose this. No tool can prevent it.
  if (f.hazard) return f.goDown();
  try {
    f.restartHost();
  } catch {
    // A launcher without its version file has nothing to run.
    f.goDown();
  }
};
const STARTS = {
  "stays up": (f) => {
    f.broken = null;
    boot(f);
    // People go on working with it.
    if (f.running) f.write();
  },
  "writes and crashes": (f) => {
    f.broken = { version: TARGET, writes: true, leavesWal: true };
    boot(f);
    if (f.running) f.crash();
    f.goDown();
  },
};
// Whatever came between, one server ends up running on one release's data, whole.
function assertWhole(f, identity, begunEmpty = false) {
  const retained = f.options.wal
    ? ["retained-history", "retained-in-the-wal"]
    : ["retained-history"];
  const values = live(f);
  if (!begunEmpty) assert.deepEqual(values.slice(0, retained.length), retained);
  if (f.running === SOURCE) assert.ok(!String(values).includes(`written-by-${TARGET}`));
  assertNothingLost(f);
  assert.deepEqual(identityOf(f), identity, "the identity was touched");
  // A second name would let someone change the running database through a file that looks spare.
  assert.equal(fs.statSync(path.join(f.userdata, "statev2.sqlite")).nlink, 1);
}
const identityOf = (f) => {
  const { ino, mtimeMs } = fs.statSync(path.join(f.home, F.IDENTITY));
  return { ino, mtimeMs };
};
const liveFiles = (f) =>
  new Map(
    ["userdata", "runtime"]
      .filter((directory) => fs.existsSync(path.join(f.home, directory)))
      .flatMap((directory) =>
        fs.readdirSync(path.join(f.home, directory)).map((file) => {
          const name = path.join(directory, file);
          return [name, fs.statSync(path.join(f.home, name)).ino];
        }),
      ),
  );
function movedSince(f, before) {
  const now = liveFiles(f);
  const changed = [...new Set([...before.keys(), ...now.keys()])].filter(
    (name) => before.get(name) !== now.get(name),
  );
  return new Set(changed.map(Native.databaseOf));
}
registerTask("steps-of", (t, { options, operation }) => stepsOf(t, options, operation));
registerTask("restore-killed-at-step", async (t, { options, step, next }) => {
  const { f } = await restorable(t, options);
  const identity = identityOf(f);
  const recover = atStep(t, f, step, "killed");
  await assert.rejects(f.engine.restore(f.planPath), /killed/);
  recover();
  const { pending } = F.readJson(path.join(f.plan.transactionDir, "journal.json"));
  if (pending === "restore")
    assert.equal(exitCode(await f.engine.status(f.planPath)), 2, "not finished, not fine");
  STARTS[next]?.(f);
  // Until the restore ends, no server that comes up on its files is taken for a finished swap.
  if (f.running && pending === "restore")
    for (const operation of ["reconcile", "rollback"])
      await assert.rejects(
        f.engine[operation](f.planPath),
        /stopped partway.*shows everything it should, keep it: .* keep '.* set-aside '/,
      );
  const operation = next === "status" ? "status" : "rollback";
  await followAdvice(f, await messageOf(f.engine[operation](f.planPath)));
  if (pending === "restore" && f.broken) assert.equal(f.running, SOURCE);
  assertWhole(f, identity);
});
registerTask("restore-starts-at-step", async (t, { options, kind, step, steps }) => {
  const event = STARTS[kind];
  const { f } = await restorable(t, options);
  const identity = identityOf(f);
  let started, begun;
  const stop = atStep(t, f, step, () => {
    begun = fs.globSync(path.join(f.home, ".*-restore-*")).length > 0;
    const before = f.writes.length;
    event(f);
    begun &&= f.writes.length > before;
    if (f.running) started = liveFiles(f);
  });
  const answer = await f.engine.restore(f.planPath).catch((error) => ({ next: error.message }));
  stop();
  // The last step is a look at the service for the advice, after everything was compared.
  if (answer.status === "restored" && step < steps)
    assert.ok(!String(live(f)).includes("written-by"), "restored, but written since");
  if (begun && step < steps)
    assert.notEqual(answer.status, "restored", "work that came after the choice was moved");
  // Only the move that was under way may still finish under a server that is up.
  if (started) {
    const moved = movedSince(f, started);
    assert.ok(moved.size <= 1, `moved under a running server: ${[...moved].join(", ")}`);
  }
  await followAdvice(f, answer.next);
  assertWhole(f, identity);
});
for (const [layout, options] of Object.entries(LAYOUTS)) {
  coordinatedTest(
    `${layout}: a restore killed at any step is finished by running it again`,
    async (t, pool) => {
      const steps = await pool.run("steps-of", { options, operation: "restore" });
      assert.ok(steps > 20, `${steps} steps`);
      const cases = [];
      for (let step = 1; step <= steps; step++)
        for (const next of ["status", "rollback", ...Object.keys(STARTS)])
          cases.push(
            t.test(`killed at step ${step} of ${steps}, then ${next}`, () =>
              pool.run("restore-killed-at-step", { options, step, next }),
            ),
          );
      await Promise.all(cases);
    },
  );

  for (const kind of Object.keys(STARTS))
    coordinatedTest(
      `${layout}: a server that starts at any step of a restore and ${kind} is never mixed in`,
      async (t, pool) => {
        const steps = await pool.run("steps-of", { options, operation: "restore" });
        const cases = [];
        for (let step = 1; step <= steps; step++)
          cases.push(
            t.test(`before step ${step} of ${steps}`, () =>
              pool.run("restore-starts-at-step", { options, kind, step, steps }),
            ),
          );
        await Promise.all(cases);
      },
    );
}

test("a new release that ran between the advice and the restore is set aside with its -wal", async (t) => {
  for (const options of Object.values(LAYOUTS)) {
    const { f } = await restorable(t, options);
    const identity = identityOf(f);
    STARTS["writes and crashes"](f);
    const result = await f.engine.restore(f.planPath);
    assert.equal(result.status, "restored");
    assert.equal(exitCode(result), 0);
    const [replaced] = result.replaced;
    assert.ok(fs.statSync(path.join(replaced, "userdata/statev2.sqlite-wal")).size > 0);
    const kept = databases(f).find(({ name }) => path.join(f.root, name).startsWith(replaced));
    assert.ok(f.writes.length > 0);
    assert.deepEqual(kept.values.slice(-f.writes.length), f.writes);
    // Typed again it finds nothing to do, and says the same.
    assert.deepEqual((await f.engine.restore(f.planPath)).replaced, [replaced]);
    assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
    assertWhole(f, identity);
    await assert.rejects(f.engine.restore(f.planPath), /closed as rolled-back.*nothing was moved/);
  }
});

registerTask("restore-typed-again-layout", async (_t, { options }) => {
  const steps = await runWithCleanup((probeT) => stepsOf(probeT, options, "restore"));
  let begun = 0;
  for (let step = 1; step <= steps; step++) {
    const done = await runWithCleanup(async (stepT) => {
      const { f } = await restorable(stepT, options);
      const recover = atStep(stepT, f, step, "killed");
      await assert.rejects(f.engine.restore(f.planPath), /killed/);
      recover();
      if (fs.globSync(path.join(f.home, ".*-restore-*")).length === 0) return false;
      begun += 1;
      STARTS["stays up"](f);
      if (!f.running) return true;
      f.goDown();
      const work = f.writes.at(-1);
      const values = live(f);
      assert.ok(values.includes(work));
      const refusal = await messageOf(f.engine.restore(f.planPath));
      assert.match(refusal, /Nothing was moved, because .*these files have been used since/);
      assert.deepEqual(live(f), values);
      await followAdvice(f, refusal);
      assertNothingLost(f);
      return false;
    });
    if (done) break;
  }
  assert.ok(options.previousBack || begun > 20, `${begun} begun`);
});
coordinatedTest(
  "a restore typed again never moves what people wrote after it began",
  async (_t, pool) => {
    await Promise.all(
      Object.values(LAYOUTS).map((options) => pool.run("restore-typed-again-layout", { options })),
    );
  },
);

test("what the previous server wrote after an interrupted rollback stays where it is", async (t) => {
  for (const journal of ["kept", "lost"])
    for (const launcher of [true, false])
      for (const interruption of ROLLBACK_INTERRUPTIONS.slice(1, 3)) {
        const f = await interruptedRollback(t, interruption, { launcher, leases: false });
        EVENTS["a host restart whose server wrote and went down"](f);
        assert.ok(f.wrote(SOURCE));
        const before = live(f);
        if (journal === "lost") fs.rmSync(path.join(f.plan.transactionDir, "journal.json"));
        const refusal = await messageOf(f.engine.restore(f.planPath));
        assert.match(refusal, /Nothing was moved, because .*these files have been used since/);
        assert.deepEqual(live(f), before);
        await followAdvice(f, refusal);
        assert.equal(f.running, SOURCE);
        assertNothingLost(f);
      }
});

registerTask("restore-kill-removes-db", async (t, { kill }) => {
  const { f } = await restorable(t);
  const recover = atStep(t, f, kill, "killed");
  await assert.rejects(f.engine.restore(f.planPath), /killed/);
  recover();
  return !fs.existsSync(path.join(f.userdata, "statev2.sqlite"));
});
registerTask("restore-interrupted-step", async (t, { kill, step }) => {
  const { f } = await restorable(t);
  const recover = atStep(t, f, kill, "killed");
  await assert.rejects(f.engine.restore(f.planPath), /killed/);
  recover();
  // Only where the database is gone already, and perhaps its -wal is not.
  if (fs.existsSync(path.join(f.userdata, "statev2.sqlite"))) return 0;
  const identity = identityOf(f);
  const stop = atStep(t, f, step, STARTS["writes and crashes"]);
  const advice = await messageOf(f.engine.restore(f.planPath));
  stop();
  await followAdvice(f, advice);
  assertWhole(f, identity);
  return 1;
});
coordinatedTest(
  "a server that starts while an interrupted restore is finished keeps all it writes",
  async (_t, pool) => {
    const steps = await pool.run("steps-of", { options: LAYOUTS.launcher, operation: "restore" });
    const kills = Array.from({ length: steps }, (_, index) => index + 1);
    const active = await Promise.all(
      kills.map(async (kill) => ((await pool.run("restore-kill-removes-db", { kill })) ? kill : 0)),
    );
    const pairs = [];
    for (const kill of active)
      if (kill > 0)
        for (let step = 1; step <= steps; step++)
          pairs.push(pool.run("restore-interrupted-step", { kill, step }));
    const tried = (await Promise.all(pairs)).reduce((sum, count) => sum + count, 0);
    assert.ok(tried > 100, `${tried} tried`);
  },
);

for (const journal of ["kept", "lost"])
  test(`a finished restore typed again never moves what a server has written since, journal ${journal}`, async (t) => {
    for (const options of Object.values(LAYOUTS)) {
      const { f } = await restorable(t, options);
      const { replaced } = await f.engine.restore(f.planPath);
      STARTS["stays up"](f);
      const worker = f.running;
      f.crash();
      const before = live(f);
      if (journal === "lost") fs.rmSync(path.join(f.plan.transactionDir, "journal.json"));
      await assert.rejects(f.engine.restore(f.planPath), (error) => {
        assert.match(
          error.message,
          /Nothing was moved, because .*these files have been used since/,
        );
        for (const named of [f.userdata, replaced[0], f.plan.transactionDir])
          assert.ok(error.message.includes(named), named);
        return true;
      });
      assert.deepEqual(live(f), before);
      await followAdvice(f, await messageOf(f.engine.rollback(f.planPath)));
      assert.equal(f.running, worker);
      assertNothingLost(f);
    }
  });

// The earlier run may have moved everything before it was interrupted. Then this one moves nothing,
// says so, and still names where everything went.
async function setAsideAgain(f) {
  const files = () => fs.readdirSync(f.home, { recursive: true }).toSorted();
  const before = files();
  try {
    const { status, replaced } = await f.engine["set-aside"](f.planPath);
    assert.equal(status, "set-aside");
    return replaced.join(", ");
  } catch ({ message }) {
    assert.match(message, /^Nothing was moved, because .*Set aside earlier: /);
    assert.deepEqual(files(), before);
    return message;
  }
}

registerTask("restore-lost-journal-step", async (t, { step }) => {
  let unfinished = 0;
  const { f } = await restorable(t);
  const recover = atStep(t, f, step, "killed");
  await assert.rejects(f.engine.restore(f.planPath), /killed/);
  recover();
  const file = path.join(f.plan.transactionDir, "journal.json");
  const { pending } = F.readJson(file);
  fs.rmSync(file);
  if (pending === "restore") {
    unfinished += 1;
    f.broken = null;
    boot(f);
    // Losing it twice changes nothing.
    for (const operation of ["reconcile", "rollback"]) {
      await assert.rejects(f.engine[operation](f.planPath), /stopped partway.* set-aside '/);
      fs.rmSync(file);
    }
    f.goDown();
  }
  f.broken = { version: TARGET };
  const named = await setAsideAgain(f);
  // Every folder is still named, and no spare name stays on the database.
  for (const folder of fs.globSync(path.join(f.home, ".*-restore-*/replaced")))
    assert.ok(named.includes(folder), `${folder} in ${named}`);
  await followAdvice(f, (await f.engine.status(f.planPath)).next);
  assert.equal(f.running, SOURCE);
  assertNothingLost(f);
  assert.equal(fs.statSync(path.join(f.userdata, "statev2.sqlite")).nlink, 1);
  return unfinished;
});
coordinatedTest(
  "a restore whose journal is lost partway still has to be finished",
  async (_t, pool) => {
    const steps = await pool.run("steps-of", { options: LAYOUTS.launcher, operation: "restore" });
    const counts = await Promise.all(
      Array.from({ length: steps }, (_, index) =>
        pool.run("restore-lost-journal-step", { step: index + 1 }),
      ),
    );
    const unfinished = counts.reduce((sum, count) => sum + count, 0);
    assert.ok(unfinished > 5, `${unfinished} unfinished`);
  },
);

test("keep refuses while a database is missing, and names both ways to have one", async (t) => {
  for (const options of Object.values(LAYOUTS))
    for (const way of ["set aside", "backup"]) {
      const { f, refusal } = await restorable(t, options);
      const { replaced } = await f.engine["set-aside"](f.planPath);
      if (way === "set aside") f.broken = null;
      const missing = await messageOf(f.engine.keep(f.planPath));
      assert.ok(missing.includes(path.join(f.userdata, "statev2.sqlite")), missing);
      assert.ok(missing.includes(replaced[0]), missing);
      assert.match(missing, / restore '[^`]*`\. Then: `[^`]* rollback '/);
      const { pending } = F.readJson(path.join(f.plan.transactionDir, "journal.json"));
      assert.equal(pending, "restore");
      if (way === "set aside") f.wentBackFrom.clear();
      await followAdvice(f, missing);
      assertNothingLost(f);
      if (way === "backup") assert.equal(f.running, SOURCE);
      // A second name would let someone change the running database through a file that looks spare.
      assert.equal(fs.statSync(path.join(f.userdata, "statev2.sqlite")).nlink, 1);
      assert.ok(refusal);
    }
});

const homeFiles = (f) =>
  fs
    .readdirSync(f.home, { recursive: true })
    // Every command records its own state there.
    .filter((name) => name !== ".fixture-owner.json")
    .toSorted()
    .map((name) => [name, fs.statSync(path.join(f.home, name)).ino]);
// The previous server was killed at the stop, so the backup has its server-runtime.json. The new
// release's database was set aside with its -wal, and one that a server made since without any.
async function setAsideTwice(t) {
  const { f } = await restorable(t, { launcher: true, wal: true });
  fs.rmSync(path.join(f.userdata, "server-runtime.json"), { force: true });
  await f.engine["set-aside"](f.planPath);
  f.broken = null;
  f.restartHost();
  f.write();
  f.goDown();
  const { replaced } = await f.engine["set-aside"](f.planPath);
  assert.equal(replaced.length, 2);
  const file = "userdata/statev2.sqlite";
  assert.ok(fs.statSync(path.join(replaced[0], `${file}-wal`)).size > 0);
  assert.ok(!fs.existsSync(path.join(replaced[1], `${file}-wal`)));
  return { f, replaced, file };
}
test("keep lists the set-aside folders and never offers files from two of them", async (t) => {
  for (const way of ["one folder", "backup"]) {
    const { f, replaced, file } = await setAsideTwice(t);
    const before = homeFiles(f);
    const refusal = await messageOf(f.engine.keep(f.planPath));
    assert.deepEqual(homeFiles(f), before);
    if (way === "backup") {
      f.broken = { version: TARGET };
      for (const each of f.writes) f.wentBackFrom.add(each);
    } else f.wentBackFrom.clear();
    await followAdvice(f, refusal);
    assert.equal(f.running, way === "backup" ? SOURCE : TARGET);
    // Whichever way that went, both sets still hold all they held.
    const kept = databases(f).flatMap(({ values }) => values);
    for (const each of f.writes) assert.ok(kept.includes(each), `${each} is gone`);
    assert.doesNotMatch(refusal, /`ln /);
    for (const [index, folder] of replaced.entries()) {
      const time = new Date(Number(/-restore-(\d+)\//.exec(folder)[1])).toISOString();
      const names = index === 0 ? [file, `${file}-shm`, `${file}-wal`] : [file];
      const line = `${folder} (${time}: ${names.join(", ")})`;
      assert.ok(refusal.includes(line), `${line} in ${refusal}`);
    }
  }
});

test("files that someone put together from two set-aside folders are refused by every command", async (t) => {
  for (const [database, wal, parted] of [
    [1, 0],
    [0, undefined],
    // Someone took the database out of the folder that the -wal is from.
    [1, 0, true],
  ]) {
    const { f, replaced, file } = await setAsideTwice(t);
    const takenOut = path.join(f.root, "taken-out");
    if (parted) fs.renameSync(path.join(replaced[0], file), takenOut);
    fs.linkSync(path.join(replaced[database], file), path.join(f.home, file));
    if (wal !== undefined)
      fs.linkSync(path.join(replaced[wal], `${file}-wal`), path.join(f.home, `${file}-wal`));
    const before = homeFiles(f);
    for (const operation of ["keep", "restore", "set-aside"]) {
      const refusal = await messageOf(f.engine[operation](f.planPath));
      assert.match(refusal, /do not belong together/, operation);
      for (const folder of replaced) assert.ok(refusal.includes(`${folder} (20`), refusal);
      assert.deepEqual(homeFiles(f), before, operation);
    }
    // Taking the second names out again leaves everything where it was set aside.
    for (const suffix of ["", "-wal"])
      fs.rmSync(path.join(f.home, `${file}${suffix}`), { force: true });
    if (parted) fs.renameSync(takenOut, path.join(replaced[0], file));
    f.wentBackFrom.clear();
    await followAdvice(f, await messageOf(f.engine.keep(f.planPath)));
    assert.equal(f.running, TARGET);
  }
});

test("a set-aside whose only file is gone before the move says that nothing was moved", async (t) => {
  const f = await interrupted(t, at("after backup ran"), {
    launcher: true,
    leases: false,
    wal: true,
  });
  const record = path.join(f.home, F.RUNTIME_RECORD);
  fs.writeFileSync(record, "left by a server that was killed");
  const journal = path.join(f.plan.transactionDir, "journal.json");
  const { pending } = F.readJson(journal);
  f.onHold = () => fs.rmSync(record, { force: true });
  const refusal = await messageOf(f.engine["set-aside"](f.planPath));
  assert.match(refusal, /^Nothing was moved/);
  assert.equal(F.readJson(journal).pending, pending);
  await followAdvice(f, refusal);
  assert.equal(f.running, SOURCE);
  assertNothingLost(f);
});

// Which -wal belongs to which database, as the servers that used them saw it.
function pairsOf(f) {
  const file = (folder, suffix) => path.join(folder, `userdata/statev2.sqlite${suffix}`);
  const seen = new Set();
  const pair = (folder) => {
    const [database, wal] = ["", "-wal"].map((suffix) =>
      fs.statSync(file(folder, suffix), { throwIfNoEntry: false }),
    );
    return database && wal?.size > 0 ? `${database.ino} ${wal.ino}` : undefined;
  };
  const backup = path.join(f.plan.transactionDir, "backup");
  const restored = (folder) =>
    ["", "-wal"].every(
      (suffix) => F.hashFile(file(folder, suffix)) === F.hashFile(file(backup, suffix)),
    );
  return {
    // A server has just used what is live, so from now on that belongs together.
    note: () => seen.add(pair(f.home)),
    check(when) {
      for (const folder of [f.home, ...fs.globSync(path.join(f.home, ".*-restore-*/replaced"))]) {
        const found = pair(folder);
        if (found) assert.ok(seen.has(found) || restored(folder), `mixed in ${folder} ${when}`);
      }
    },
  };
}
// Every order of two and three attempts, each killed somewhere or finished, with a server that may
// run in between. Whatever that leaves, no two sets are ever mixed and the advice still ends well.
const COMMANDS = ["keep", "restore", "set-aside"];
const ORDERS = [2, 3].flatMap((length) =>
  Array.from({ length: COMMANDS.length ** length }, (_, number) =>
    Array.from({ length }, (_each, place) => COMMANDS[Math.floor(number / 3 ** place) % 3]),
  ),
);
const SAMPLES = 2;
registerTask("interrupted-attempts-order", async (t, { options, plan, broken, last }) => {
  const { f } = await restorable(t, options);
  const identity = identityOf(f);
  const pairs = pairsOf(f);
  pairs.note();
  // Whoever types this has chosen what is there, even if a server began that empty.
  let kept = false;
  const journal = path.join(f.plan.transactionDir, "journal.json");
  const give = async (command) => {
    // This choice is about all there is now.
    if (command === "set-aside" || (command === "restore" && !F.readJson(journal).outgoing))
      f.goBack();
    try {
      return await f.engine[command](f.planPath);
    } finally {
      if (command === "keep") kept ||= F.readJson(journal).pending !== "restore";
    }
  };
  for (const { command, step, between } of plan) {
    const recover = atStep(t, f, step, "killed");
    await give(command).catch(() => {});
    recover();
    pairs.check(`after ${command}`);
    if (between === "nothing starts") continue;
    if (between === "goes down cleanly") {
      f.broken = null;
      boot(f);
      if (f.running) f.write();
      f.goDown();
    } else STARTS[between](f);
    pairs.note();
  }
  f.broken = broken ? { version: TARGET } : null;
  await followAdvice(f, await messageOf(give(last)), {
    before: () => pairs.check("while following the advice"),
  });
  pairs.note();
  pairs.check("in the end");
  assertWhole(f, identity, kept);
  for (const name of PLAIN) F.readJson(path.join(f.home, name));
});
coordinatedTest(
  "two or three interrupted attempts in any order never mix two sets or lose one",
  async (t, pool) => {
    const BETWEEN = { ...STARTS, "goes down cleanly": undefined, "nothing starts": undefined };
    const cases = [];
    for (const [layout, options] of Object.entries({
      launcher: { launcher: true, wal: true, settings: true },
      direct: { launcher: false, wal: true, settings: true },
    }))
      for (const [index, order] of ORDERS.entries())
        for (let sample = 0; sample < SAMPLES; sample++) {
          // The same numbers every time, spread over the steps and events.
          let number = index * 7919 + sample * 104729 + 1;
          const pick = (count) => {
            number = (number * 48271) % 2147483647;
            return number % count;
          };
          const plan = order.map((command, place) => ({
            command,
            step: 1 + pick({ keep: 12, restore: 60, "set-aside": 40 }[command]),
            // Only without a server at the end can a database be missing.
            between: Object.keys(BETWEEN)[place === order.length - 1 && pick(2) ? 3 : pick(4)],
          }));
          const broken = pick(2) === 0;
          const last = ["keep", "status", "keep", "rollback", "keep", "reconcile", ...COMMANDS][
            pick(9)
          ];
          const story = plan.map((each) => Object.values(each).join(", ")).join("; ");
          cases.push(
            t.test(`${layout}: ${story}; then ${last}${broken ? ", broken" : ""}`, () =>
              pool.run("interrupted-attempts-order", { options, plan, broken, last }),
            ),
          );
        }
    await Promise.all(cases);
  },
);

// The new release changed settings.json too, and then stopped cleanly.
async function settingsChanged(t, options = {}) {
  const normalized = { launcher: true, leases: false, ...options, settings: true };
  const key = `settingsChanged:${F.canonical(normalized)}`;
  const { f } = await withSnapshot(t, key, normalized, async (opts) => {
    const { f: built } = await restorable(t, opts);
    built.broken = null;
    built.restartHost();
    built.write();
    built.goDown();
    assert.ok(!fs.existsSync(path.join(built.userdata, "statev2.sqlite-wal")));
    return { f: built, extra: null };
  });
  return f;
}
test("a set-aside folder never comes back over a database that a server began since", async (t) => {
  const f = await settingsChanged(t, { launcher: true });
  const pairs = pairsOf(f);
  const wanted = live(f);
  await f.engine["set-aside"](f.planPath);
  // The host starts a server on nothing, and kills it.
  f.restartHost();
  f.crash();
  pairs.note();
  const before = homeFiles(f);
  const refusal = await messageOf(f.engine.keep(f.planPath));
  assert.deepEqual(homeFiles(f), before);
  f.wentBackFrom.clear();
  await followAdvice(f, refusal, { before: () => pairs.check("while following the advice") });
  assert.deepEqual(live(f), wanted);
  assert.equal(f.running, TARGET);
  assertNothingLost(f);
  assert.deepEqual(F.readJson(path.join(f.home, PLAIN[0])), [wanted.at(-1)]);
  assert.match(refusal, /first set aside what .* has in its place, .*statev2\.sqlite-wal.* keep '/);
});

test("a folder that can come back at once is told apart from one that cannot", async () => {
  for (const which of [0, 1]) {
    let step = 0;
    for (;;) {
      const done = await runWithCleanup(async (stepT) => {
        const f = await settingsChanged(stepT, { launcher: true });
        const written = [live(f)];
        await f.engine["set-aside"](f.planPath);
        await f.engine.restore(f.planPath);
        f.restartHost();
        f.write();
        f.goDown();
        written.push(live(f));
        const recover = atStep(stepT, f, ++step, "killed");
        await assert.rejects(f.engine["set-aside"](f.planPath), /killed/);
        recover();
        if (fs.existsSync(path.join(f.userdata, "statev2.sqlite"))) return false;
        // The second folder has only the database, and the first the settings as well.
        assert.ok(PLAIN.every((name) => fs.existsSync(path.join(f.home, name))));
        const refusal = await messageOf(f.engine.keep(f.planPath));
        assert.match(
          refusal,
          /To have \S+ back instead, move .* To have \S+ back instead, first set /,
        );
        for (const each of f.writes) f.wentBackFrom.add(each);
        f.wentBackFrom.delete(written[which].at(-1));
        await followAdvice(f, refusal);
        assert.deepEqual(live(f), written[which]);
        assert.equal(f.running, TARGET);
        assertNothingLost(f);
        return true;
      });
      if (done) break;
    }
  }
});

test("a set-aside -wal does not come back beside a database that is in home", async (t) => {
  const { f } = await restorable(t);
  const { replaced } = await f.engine["set-aside"](f.planPath);
  fs.writeFileSync(path.join(replaced[0], "userdata/state.sqlite-wal"), "of another database");
  fs.writeFileSync(path.join(f.userdata, "state.sqlite"), "a database");
  const refusal = await messageOf(f.engine.keep(f.planPath));
  assert.match(refusal, /first set aside what .*, which is userdata\/state\.sqlite: /);
  assert.doesNotMatch(refusal, /move everything/);
});

registerTask("settings-changed-steps", async (t, { options }) => {
  const probe = await settingsChanged(t, options);
  const stop = atStep(t, probe, Infinity);
  await probe.engine.restore(probe.planPath);
  return stop();
});
registerTask("restore-cut-settings-missing", async (t, { options, way, step }) => {
  const f = await settingsChanged(t, options);
  const pairs = pairsOf(f);
  const wanted = live(f);
  const recover = atStep(t, f, step, "killed");
  await assert.rejects(f.engine.restore(f.planPath), /killed/);
  recover();
  if (!live(f) || PLAIN.every((name) => fs.existsSync(path.join(f.home, name)))) return 0;
  if (way === "set aside") f.wentBackFrom.clear();
  else for (const each of f.writes) f.wentBackFrom.add(each);
  if (way === "backup") f.broken = { version: TARGET };
  if (way === "keep what a server wrote since") {
    f.restartHost();
    f.write();
    f.goDown();
  }
  const before = homeFiles(f);
  const refusal = await messageOf(f.engine.keep(f.planPath));
  assert.deepEqual(homeFiles(f), before);
  const now = live(f);
  await followAdvice(f, refusal, { before: () => pairs.check(`${way}, step ${step}`) });
  assert.deepEqual(live(f), way === "set aside" ? wanted : now, `${way}, step ${step}`);
  assert.equal(f.running, way === "backup" ? SOURCE : TARGET);
  assertNothingLost(f);
  for (const name of PLAIN) F.readJson(path.join(f.home, name));
  return 1;
});
coordinatedTest(
  "a restore cut while settings.json is missing has a way out for every choice",
  async (_t, pool) => {
    const options = { launcher: false, wal: true };
    const steps = await pool.run("settings-changed-steps", { options });
    const ways = ["set aside", "backup", "keep what a server wrote since"];
    const tried = {};
    const results = await Promise.all(
      ways.flatMap((way) =>
        Array.from({ length: steps }, (_, index) =>
          pool
            .run("restore-cut-settings-missing", { options, way, step: index + 1 })
            .then((count) => ({ way, count })),
        ),
      ),
    );
    for (const { way, count } of results) if (count > 0) tried[way] = (tried[way] ?? 0) + count;
    assert.equal(Object.keys(tried).length, 3, JSON.stringify(tried));
  },
);

registerTask("keep-no-runtime-record-step", async (t, { options, step }) => {
  const { f } = await restorable(t, options);
  const backup = path.join(f.plan.transactionDir, "backup/userdata/server-runtime.json");
  assert.ok(fs.existsSync(backup));
  const recover = atStep(t, f, step, "killed");
  await assert.rejects(f.engine.restore(f.planPath), /killed/);
  recover();
  const { pending } = F.readJson(path.join(f.plan.transactionDir, "journal.json"));
  if (pending !== "restore" || !fs.existsSync(path.join(f.userdata, "statev2.sqlite"))) return 0;
  STARTS["stays up"](f);
  if (!f.running) return 0;
  f.goDown();
  assert.ok(!fs.existsSync(path.join(f.userdata, "server-runtime.json")));
  const before = live(f);
  assert.equal((await f.engine.keep(f.planPath)).status, "kept");
  assert.deepEqual(live(f), before);
  return 1;
});
coordinatedTest(
  "keep needs no file that a server deletes when it stops cleanly",
  async (_t, pool) => {
    // The previous server was killed at the stop, so the backup has its server-runtime.json.
    const options = { launcher: true, wal: true };
    const steps = await pool.run("steps-of", { options, operation: "restore" });
    const counts = await Promise.all(
      Array.from({ length: steps }, (_, index) =>
        pool.run("keep-no-runtime-record-step", { options, step: index + 1 }),
      ),
    );
    const kept = counts.reduce((sum, count) => sum + count, 0);
    assert.ok(kept > 5, `${kept} kept`);
  },
);

test("a stopped server that updated itself is told to start, not to put files back", async (t) => {
  const f = await interrupted(t, at("after backup ran"), {
    launcher: true,
    leases: false,
    wal: true,
  });
  f.restartHost();
  f.updateItself("1.2.4");
  f.goDown();
  const refusal = await messageOf(f.engine.keep(f.planPath));
  assert.doesNotMatch(refusal, /Missing/);
  assert.match(refusal, /To keep what version 1\.2\.4 wrote, start it/);
  await followAdvice(f, refusal);
  assert.equal(f.running, "1.2.4");
});

test("set-aside with nothing to move says so and names the next step", async (t) => {
  for (const [name, options] of Object.entries(LAYOUTS)) {
    // Everything went aside the first time.
    const { f } = await restorable(t, options);
    assert.equal((await f.engine["set-aside"](f.planPath)).status, "set-aside");
    const files = fs.readdirSync(f.home, { recursive: true }).toSorted();
    const again = await messageOf(f.engine["set-aside"](f.planPath));
    assert.match(again, /^Nothing was moved, because .* restore '/, name);
    assert.deepEqual(fs.readdirSync(f.home, { recursive: true }).toSorted(), files);
    // Once the backup is back and whole, it stays, though it is in the place of what went aside.
    await f.engine.restore(f.planPath);
    const restored = homeFiles(f);
    const third = await messageOf(f.engine["set-aside"](f.planPath));
    assert.match(third, /^Nothing was moved, because /, name);
    assert.deepEqual(homeFiles(f), restored);
    await followAdvice(f, third);
    assert.equal(f.running, SOURCE);
    assertNothingLost(f);
  }
  for (const name of ["before backup ran", "after backup ran"]) {
    const f = await interrupted(t, at(name), { launcher: true, leases: false });
    const refusal = await messageOf(f.engine["set-aside"](f.planPath));
    assert.match(refusal, /^Nothing was moved, because /, name);
    assert.deepEqual(fs.globSync(path.join(f.home, ".*-restore-*")), []);
    await followAdvice(f, refusal);
    assert.equal(f.running, SOURCE);
  }
});

registerTask("set-aside-wal-step", async (t, { step, steps }) => {
  const wanted = step <= steps ? "backup" : "set aside";
  const { f } = await restorable(t, { wal: true });
  const recover = atStep(t, f, ((step - 1) % steps) + 1, "killed");
  await assert.rejects(f.engine.restore(f.planPath), /killed/);
  recover();
  const file = path.join(f.userdata, "statev2.sqlite");
  if (fs.existsSync(file) || !fs.existsSync(`${file}-wal`)) return { wanted, counted: 0 };
  f.broken = null;
  const refusal = await messageOf(f.engine.keep(f.planPath));
  // Whether that is the backup's own or the last of what was set aside, it has to go first.
  assert.doesNotMatch(refusal, /move everything|put back .* by hand/);
  assert.match(refusal, /first set aside what .*, which is userdata\/statev2\.sqlite-wal\b/);
  if (wanted === "backup") f.broken = { version: TARGET };
  else f.wentBackFrom.clear();
  await followAdvice(f, refusal);
  assert.equal(f.running, wanted === "backup" ? SOURCE : TARGET);
  assertNothingLost(f);
  return { wanted, counted: 1 };
});
coordinatedTest(
  "a set-aside database never comes back beside a -wal that is not its own",
  async (_t, pool) => {
    const steps = await pool.run("steps-of", { options: { wal: true }, operation: "restore" });
    const tried = { backup: 0, "set aside": 0 };
    const results = await Promise.all(
      Array.from({ length: steps * 2 }, (_, index) =>
        pool.run("set-aside-wal-step", { step: index + 1, steps }),
      ),
    );
    for (const { wanted, counted } of results) tried[wanted] += counted;
    assert.ok(tried.backup > 0 && tried["set aside"] > 0);
  },
);

registerTask("opened-before-move-step", async (t, { options, operation, step }) => {
  const { f } = await restorable(t, options);
  f.leases = true;
  const file = path.join(f.userdata, "statev2.sqlite");
  let server;
  let caught = 0;
  try {
    const stop = atStep(t, f, step, () => {
      if (!fs.existsSync(file)) return;
      f.broken = null;
      f.restartHost();
      server = new DatabaseSync(file);
      server.prepare("SELECT value FROM history").all();
    });
    await f.engine[operation](f.planPath).catch(() => {});
    stop();
    const { pending } = F.readJson(path.join(f.plan.transactionDir, "journal.json"));
    if (server && pending === "restore" && !fs.existsSync(file)) {
      caught = 1;
      const refusal = await messageOf(f.engine.keep(f.planPath));
      assert.match(refusal, /`systemctl --user stop fixture\.service`\. Then: `[^`]* keep '/);
      const work = "written while the file was aside";
      server.exec(`INSERT INTO history(value) VALUES ('${work}')`);
      server.close();
      server = undefined;
      f.wentBackFrom.clear();
      await followAdvice(f, refusal);
      assert.equal(f.running, TARGET);
      assert.ok(live(f).includes(work), `step ${step}`);
    }
  } finally {
    server?.close();
  }
  return caught;
});
coordinatedTest(
  "a server that opened the database just before it was moved is not kept",
  {
    skip: platform !== "linux" && "needs file leases",
  },
  async (_t, pool) => {
    const matrix = [LAYOUTS.launcher, LAYOUTS["direct, with a -wal in the backup"]].flatMap(
      (options) => ["restore", "set-aside"].map((operation) => ({ options, operation })),
    );
    await Promise.all(
      matrix.map(async ({ options, operation }) => {
        const steps = await pool.run("steps-of", { options, operation });
        const counts = await Promise.all(
          Array.from({ length: steps }, (_, index) =>
            pool.run("opened-before-move-step", { options, operation, step: index + 1 }),
          ),
        );
        const caught = counts.reduce((sum, count) => sum + count, 0);
        assert.ok(caught > 0, `${operation}: ${caught} caught`);
      }),
    );
  },
);

for (const folder of ["home", "home[old]{a,b}"])
  test(
    `a file that is still open where it was set aside is not kept, in "${folder}"`,
    {
      skip: platform !== "linux" && "needs file leases",
    },
    async (t) => {
      const { f } = await restorable(t, { folder });
      f.leases = true;
      const { replaced } = await f.engine["set-aside"](f.planPath);
      const server = new DatabaseSync(path.join(replaced[0], "userdata/statev2.sqlite"));
      server.exec("CREATE TABLE IF NOT EXISTS still_open(id INTEGER)");
      f.broken = null;
      f.restartHost();
      f.write();
      const refusal = await messageOf(f.engine.keep(f.planPath));
      assert.ok(
        refusal.includes(`${replaced[0]}/userdata/statev2.sqlite open for writing`),
        refusal,
      );
      assert.match(refusal, /stop fixture\.service`\. Then: `[^`]* keep '/);
      server.close();
      f.goDown();
      assert.equal((await f.engine.keep(f.planPath)).status, "kept");
    },
  );

const diskFull = () =>
  Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
async function restoreWithFullDisk(t, f, failing) {
  const copy = fs.copyFileSync;
  const recover = () => {
    fs.copyFileSync = copy;
  };
  t.after(recover);
  let copied = 0;
  fs.copyFileSync = (...args) => {
    if (++copied === failing) throw diskFull();
    return copy(...args);
  };
  const refusal = await messageOf(f.engine.restore(f.planPath));
  recover();
  return refusal;
}
test("a full disk while copying moves nothing, and the next attempt works", async (t) => {
  for (const failing of [1, 2]) {
    // With a -wal in the backup there are two files to copy.
    const { f } = await restorable(t, { wal: true });
    const before = databaseHash(f);
    const refusal = await restoreWithFullDisk(t, f, failing);
    assert.match(refusal, /ENOSPC.*Free a few MiB for .* rollback '/);
    assert.equal(databaseHash(f), before);
    assert.deepEqual(live(f), ["retained-history", "retained-in-the-wal", ...f.writes]);
    await followAdvice(f, refusal);
    assert.equal(f.running, SOURCE);
  }
});

test("a disk too full to record anything still gets the advice to make room", async (t) => {
  const { f } = await restorable(t, { wal: true });
  await restoreWithFullDisk(t, f, 2);
  const write = F.writeJson;
  t.after(() => {
    F.writeJson = write;
  });
  F.writeJson = () => {
    throw diskFull();
  };
  const refusal = await messageOf(f.engine.rollback(f.planPath));
  assert.match(refusal, /Free a few MiB for .*\/operations and .*\/home first/);
  // What an interrupted restore copied is named; what one set aside never is.
  assert.match(refusal, /only copies of the backup and can be deleted: '[^']*-restore-\d+\/copy'/);
  assert.match(refusal, /rollback '/);
  F.writeJson = write;
  await followAdvice(f, refusal);
});

test("a restore without room for its copy says how much is missing and moves nothing", async (t) => {
  const { f, refusal } = await restorable(t);
  const before = databaseHash(f);
  const statfs = fs.statfsSync;
  t.after(() => {
    fs.statfsSync = statfs;
  });
  fs.statfsSync = () => ({ bavail: 1024n, bsize: 4096n });
  assert.match(
    await messageOf(f.engine.restore(f.planPath)),
    /needs 65 MiB on .*home, which has 4 free/,
  );
  assert.equal(databaseHash(f), before);
  fs.statfsSync = statfs;
  await followAdvice(f, refusal);
});

test("copies an interrupted restore finished are used, so going on needs no second one", async (t) => {
  const steps = await stepsOf(t, LAYOUTS.launcher, "restore");
  const { f } = await restorable(t);
  const recover = atStep(t, f, steps - 12, "killed");
  await assert.rejects(f.engine.restore(f.planPath), /killed/);
  recover();
  const statfs = fs.statfsSync;
  t.after(() => {
    fs.statfsSync = statfs;
  });
  fs.statfsSync = () => ({ bavail: 1024n, bsize: 4096n });
  assert.equal((await f.engine.restore(f.planPath)).status, "restored");
});

test("a -wal that is gone or empty has its whole database replaced", async (t) => {
  for (const launcher of [true, false])
    for (const loss of ["gone", "empty"])
      for (const first of ["restore", "set-aside", "rollback"]) {
        const f = await interrupted(t, at("before start ran"), {
          launcher,
          wal: "folded",
          leases: false,
        });
        const file = path.join(f.userdata, "statev2.sqlite");
        assert.ok(fs.statSync(`${file}-wal`).size > 0);
        const before = F.hashFile(file);
        // Opened and closed, SQLite does this without touching the database.
        if (loss === "gone") {
          const reader = new DatabaseSync(file);
          reader.exec("SELECT * FROM history");
          reader.close();
        }
        fs.rmSync(`${file}-wal`, { force: true });
        fs.rmSync(`${file}-shm`, { force: true });
        if (loss === "empty") fs.writeFileSync(`${file}-wal`, "");
        assert.equal(F.hashFile(file), before);
        const result = await f.engine[first](f.planPath).catch((error) => ({
          next: error.message,
        }));
        if (first === "restore") assert.equal(result.status, "restored");
        if (first === "set-aside") assert.ok(!fs.existsSync(file) && result.replaced.length === 1);
        await followAdvice(f, result.next);
        assert.equal(f.running, SOURCE);
        assert.deepEqual(live(f), ["retained-history", "retained-in-the-wal"]);
      }
});

test("nothing is moved while the server runs or is about to be restarted", async (t) => {
  const { f } = await restorable(t);
  const files = () => fs.readdirSync(f.home, { recursive: true }).toSorted();
  const before = files();
  for (const observed of [
    { active: true, stopped: false },
    { active: false, stopped: false },
  ]) {
    const observe = f.service.observe;
    f.service.observe = async () => ({ ...(await observe()), ...observed });
    for (const operation of ["restore", "set-aside"])
      await assert.rejects(f.engine[operation](f.planPath), /not proved stopped.*stop fixture/s);
    f.service.observe = observe;
    assert.deepEqual(files(), before);
  }
});

// What can still happen between a check and the first move. `happen` runs once the writer check holds.
async function whileHeld(t, operation, happen) {
  const { f } = await restorable(t);
  f.broken = null;
  f.onHold = () => happen(f);
  const refusal = await messageOf(f.engine[operation](f.planPath));
  f.onHold = undefined;
  return { f, refusal, moved: fs.globSync(path.join(f.home, ".*-restore-*/replaced/**")) };
}
test("a server that starts after the last comparison keeps its database where it is", async (t) => {
  for (const operation of ["restore", "set-aside"]) {
    const { f, refusal, moved } = await whileHeld(t, operation, (each) => each.restartHost());
    assert.deepEqual(moved, []);
    assert.match(refusal, /started meanwhile/);
    assert.equal(f.running, TARGET);
  }
});

test("a file that changed after the last look is not moved", async (t) => {
  for (const operation of ["restore", "set-aside"]) {
    const { f, refusal, moved } = await whileHeld(t, operation, (each) => each.write(TARGET));
    assert.deepEqual(moved, []);
    assert.match(refusal, /Used since it was compared: userdata\/statev2\.sqlite/);
    assert.ok(live(f).includes(f.writes.at(-1)));
  }
});

test("a server that starts during the final checks has a finished restore behind it", async (t) => {
  const { f } = await restorable(t);
  const { damageOf } = Moves;
  t.after(() => {
    Moves.damageOf = damageOf;
  });
  Moves.damageOf = (file) => {
    const damage = damageOf(file);
    // The previous version was put back by hand, so that is what comes up.
    f.installByHand("source");
    f.restartHost();
    f.write();
    return damage;
  };
  await assert.rejects(f.engine.restore(f.planPath), /not proved stopped/);
  Moves.damageOf = damageOf;
  // Nothing is left to finish, so nothing asks a person to judge the files.
  assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
  assert.equal(f.running, SOURCE);
  assertNothingLost(f);
});

test("files that cannot be linked are found out before the first move", async (t) => {
  const { f } = await restorable(t);
  const link = fs.linkSync;
  t.after(() => {
    fs.linkSync = link;
  });
  fs.linkSync = () => {
    throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
  };
  await assert.rejects(f.engine.restore(f.planPath), /Nothing was moved.*EXDEV/);
  fs.linkSync = link;
  assert.deepEqual(live(f), ["retained-history", ...f.writes]);
  f.broken = null;
  await followAdvice(f, await messageOf(f.engine.rollback(f.planPath)));
  assert.equal(f.running, TARGET);
});

test("a state folder that restore could never link into is refused while the server runs", async (t) => {
  const link = fs.linkSync;
  t.after(() => {
    fs.linkSync = link;
  });
  for (const launcher of [true, false]) {
    const f = fixture(t, { launcher, leases: false });
    fs.linkSync = (from, to) => {
      if (path.dirname(to) === f.userdata)
        throw Object.assign(new Error("EXDEV: cross-device link"), { code: "EXDEV" });
      return link(from, to);
    };
    const before = fs.readdirSync(f.home, { recursive: true });
    for (const operation of ["plan", "apply"])
      await assert.rejects(f.engine[operation](f.planPath), /its userdata folder.*one file system/);
    fs.linkSync = link;
    assert.deepEqual(f.calls, []);
    assert.deepEqual(fs.readdirSync(f.home, { recursive: true }), before);
    assert.equal((await f.engine.apply(f.planPath)).status, "committed");
  }
});

test("only an intact backup is put back, and damage from before the swap is reported", async (t) => {
  const { f } = await restorable(t);
  fs.appendFileSync(path.join(f.plan.transactionDir, "backup/userdata/settings.json"), "damaged");
  await assert.rejects(f.engine.restore(f.planPath), /no complete, intact backup.*mismatch/);
  assert.doesNotMatch(await messageOf(f.engine.rollback(f.planPath)), / restore '/);
  assert.deepEqual(live(f), ["retained-history", ...f.writes]);

  // The previous release had already been running on this one.
  const old = fixture(t, { launcher: true, leases: false });
  const database = path.join(old.userdata, "statev2.sqlite");
  const db = new DatabaseSync(database);
  db.exec("CREATE TABLE filler(value TEXT); CREATE INDEX lookup ON filler(value)");
  const add = db.prepare("INSERT INTO filler VALUES (?)");
  for (let index = 0; index < 400; index++) add.run(`${index} ${"x".repeat(60)}`);
  db.close();
  const fd = fs.openSync(database, "r+");
  fs.writeSync(fd, Buffer.alloc(4096, 7), 0, 4096, fs.fstatSync(fd).size - 4096);
  fs.closeSync(fd);
  await old.engine.apply(old.planPath).catch(() => {});
  old.crash();
  old.broken = { version: TARGET };
  F.writeJson(path.join(old.plan.transactionDir, "journal.json"), {
    ...F.readJson(path.join(old.plan.transactionDir, "journal.json")),
    status: "recovery-required",
    phase: "target-started",
  });
  const result = await old.engine.restore(old.planPath);
  assert.equal(result.status, "recovery-required");
  assert.equal(exitCode(result), 2);
  assert.match(result.error, /statev2\.sqlite damaged, so it was damaged before this swap: /);
  assert.match(result.next, / rollback '/);
  assert.equal((await old.engine.rollback(old.planPath)).status, "rolled-back");
});

test(
  "a process that opens the state while files move is noticed, even one the service does not know",
  { skip: platform !== "linux" },
  async (t) => {
    const { f } = await restorable(t);
    f.leases = true;
    const database = path.join(f.userdata, "statev2.sqlite");
    const before = databaseHash(f);
    const open = fs.openSync(database, "a");
    await assert.rejects(f.engine.restore(f.planPath), /writer is active/);
    fs.closeSync(open);
    assert.equal(databaseHash(f), before);
    const link = fs.linkSync;
    t.after(() => {
      fs.linkSync = link;
    });
    fs.linkSync = (from, to) => {
      link(from, to);
      // Nothing is written, so only the lease can notice.
      if (to === database) fs.closeSync(fs.openSync(database, "a"));
    };
    await assert.rejects(
      f.engine.restore(f.planPath),
      /opened a state file for writing.* restore '/,
    );
    fs.linkSync = link;
    assert.equal((await f.engine.restore(f.planPath)).status, "restored");
    assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
  },
);

test("a state file that is linked or unreadable is named with what repairs it", async (t) => {
  for (const wal of [false, true]) {
    const { f } = await restorable(t, { wal });
    const file = path.join(f.userdata, "statev2.sqlite");
    const real = path.join(f.root, "else where.sqlite");
    for (const suffix of ["", "-wal"]) fs.renameSync(file + suffix, real + suffix);
    fs.symlinkSync(real, file);
    const refusal = await messageOf(f.engine.restore(f.planPath));
    assert.match(refusal, /statev2\.sqlite is only a link to .*else where\.sqlite/);
    await followAdvice(f, refusal);
    assert.equal(f.running, SOURCE);
    assertNothingLost(f);
  }
  if (process.getuid() === 0) return;
  const { f } = await restorable(t);
  fs.chmodSync(path.join(f.userdata, "settings.json"), 0);
  const refusal = await messageOf(f.engine.rollback(f.planPath));
  assert.match(refusal, /settings\.json cannot be read\. Allow that: `chmod u\+rw /);
  await followAdvice(f, refusal);
  assert.equal(f.running, SOURCE);
  // And found while the server still runs.
  const running = fixture(t, { leases: false });
  fs.chmodSync(path.join(running.userdata, "settings.json"), 0);
  await assert.rejects(running.engine.apply(running.planPath), /cannot be read.*Then: .* apply '/);
  assert.deepEqual(running.calls, []);
});

test("a missing identity is named with the command that puts it back", async (t) => {
  for (const name of ["before backup ran", "after backup ran"]) {
    const f = await interrupted(t, at(name), { launcher: true, leases: false });
    fs.rmSync(path.join(f.home, F.IDENTITY));
    for (const operation of ["status", "rollback", "restore"]) {
      const refusal = await messageOf(f.engine[operation](f.planPath));
      assert.match(
        refusal,
        /environment-id is missing\. Put it back: `printf .*repeat the command/,
      );
      if (operation === "restore") await type(f, commandsIn(refusal)[0]);
    }
    assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
  }
});

test("advice to keep the new data never starts the previous release on it", async (t) => {
  // Only the version file was put back, by hand or by an interrupted rollback.
  const f = await interrupted(t, at("after start ran"), { launcher: true, leases: false });
  f.crash();
  fs.copyFileSync(f.plan.runtimeState.source.path, path.join(f.home, "runtime/service-state.json"));
  const refusal = await messageOf(f.engine.rollback(f.planPath));
  assert.match(refusal, /To keep what the new release wrote, install that release: `cp /);
  await followAdvice(f, refusal);
  assert.equal(f.running, TARGET);
});

// A process killed in the middle of a write leaves a -journal that must undo half of it.
function killedMidWrite(f, version) {
  const { signal, stderr } = spawnSync(
    process.execPath,
    [
      "-e",
      `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
      db.exec("PRAGMA cache_size = 5; BEGIN; CREATE TABLE half(value TEXT)");
      const add = db.prepare("INSERT INTO half VALUES (?)");
      for (let index = 0; index < 500; index++) add.run("written-by-${version}".padEnd(2000));
      process.kill(process.pid, "SIGKILL");`,
      path.join(f.userdata, "statev2.sqlite"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(signal, "SIGKILL", stderr);
  assert.ok(fs.statSync(path.join(f.userdata, "statev2.sqlite-journal")).size > 0);
  f.goDown();
}

test("a -journal is never separated from a database the plan lists", async (t) => {
  // The previous release, killed by the stop. Only that release can finish its own write.
  const stopped = fixture(t, { journalMode: "DELETE", leases: false });
  const stop = stopped.service.stop;
  stopped.service.stop = async () => {
    await stop();
    killedMidWrite(stopped, SOURCE);
  };
  let refusal = await messageOf(stopped.engine.apply(stopped.planPath));
  assert.match(refusal, /userdata\/statev2\.sqlite-journal/);
  refusal = await messageOf(stopped.engine.rollback(stopped.planPath));
  assert.doesNotMatch(refusal, / set-aside '/);
  await assert.rejects(
    stopped.engine["set-aside"](stopped.planPath),
    /Nothing was moved: userdata\/statev2\.sqlite-journal .*has to stay beside it/,
  );
  await followAdvice(stopped, refusal);
  assert.deepEqual(live(stopped), ["retained-history"]);

  // The new release, killed while it runs. The backup can replace the two of them, together.
  const f = await interrupted(t, at("after start ran"), { journalMode: "DELETE", leases: false });
  killedMidWrite(f, TARGET);
  f.broken = { version: TARGET };
  refusal = await messageOf(f.engine.rollback(f.planPath));
  assert.doesNotMatch(refusal, / set-aside '/);
  await followAdvice(f, refusal);
  assert.equal(f.running, SOURCE);
  assert.deepEqual(live(f), ["retained-history"]);
  const kept = databases(f).filter(({ name }) => name.includes("/replaced/"));
  assert.deepEqual(
    kept.map(({ values }) => values),
    [["retained-history"]],
  );
});

test("a crash-looping new release is stopped by name even after the previous config was copied back", async (t) => {
  const f = await interrupted(t, at("before start ran"), { launcher: false, leases: false });
  f.broken = { version: TARGET };
  f.restartHost();
  f.installByHand("source");
  const refusal = await f.engine.rollback(f.planPath).catch((error) => error.message);
  assert.match(refusal, /`systemctl --user stop fixture\.service`/);
  assert.doesNotMatch(refusal, /previous server is still starting/);
  await followAdvice(f, refusal);
  assert.equal(f.running, SOURCE);
});

test("a commit is not reported while the version file would start the previous release", async (t) => {
  const f = fixture(t, { launcher: true, leases: false });
  await f.engine.apply(f.planPath);
  f.write();
  fs.copyFileSync(f.plan.runtimeState.source.path, path.join(f.home, "runtime/service-state.json"));
  const result = await f.engine.reconcile(f.planPath);
  assert.equal(result.status, "unknown");
  assert.match(result.error, /version file/);
  await followAdvice(f, result.next, { twice: true });
  f.restartHost();
  assert.equal(f.running, TARGET);
});

test("reconcile corrects a version file for the previous release however it is written", async (t) => {
  for (const contents of ['{ "protocol": 4,  "activeVersion": "1.2.3" }', "{ cut short"]) {
    const f = await interrupted(t, at("after start ran"), { launcher: true, leases: false });
    f.write();
    fs.writeFileSync(path.join(f.home, "runtime/service-state.json"), contents);
    assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
    f.restartHost();
    assert.equal(f.running, TARGET);
  }
});

const UNLISTED = ["feature.sqlite", "feature.sqlite-wal", "feature.sqlite-shm"];
async function withUnlisted(t, name) {
  const f = await interrupted(t, at(name), { launcher: true, leases: false });
  for (const each of UNLISTED) fs.writeFileSync(path.join(f.userdata, each), `made later: ${each}`);
  return f;
}
const keptUnlisted = (f) =>
  fs
    .readdirSync(f.root, { recursive: true })
    .filter((name) => /feature\.sqlite/.test(name) && !name.startsWith("home/userdata/"));
test("a database the plan does not list is set aside whole, whatever interrupts it", async (t) => {
  // Without a complete backup only that database can go; with one, the restore takes it along.
  for (const [name, operation] of [
    ["before backup ran", "set-aside"],
    ["after start ran", "restore"],
  ]) {
    const steps = await runWithCleanup(async (wholeT) => {
      const whole = await withUnlisted(wholeT, name);
      whole.goDown();
      const refusal = await messageOf(whole.engine.rollback(whole.planPath));
      assert.match(refusal, /Unlisted.*userdata\/feature\.sqlite, .*userdata\/feature\.sqlite-wal/);
      assert.ok(refusal.includes(` ${operation} '`), refusal);
      const count = atStep(wholeT, whole, Infinity);
      const result = await whole.engine[operation](whole.planPath);
      const total = count();
      assert.equal(result.status, operation === "restore" ? "restored" : "set-aside");
      assert.ok(fs.existsSync(path.join(result.replaced[0], "userdata/feature.sqlite")));
      const again =
        operation === "restore" ? whole.engine.restore(whole.planPath) : setAsideAgain(whole);
      assert.ok(JSON.stringify(await again).includes(result.replaced[0]));
      assert.equal((await whole.engine.rollback(whole.planPath)).status, "rolled-back");
      assert.equal(keptUnlisted(whole).length, 3);
      return total;
    });
    for (let step = 1; step <= steps; step++) {
      await runWithCleanup(async (stepT) => {
        const f = await withUnlisted(stepT, name);
        f.goDown();
        const recover = atStep(stepT, f, step, "killed");
        await assert.rejects(f.engine[operation](f.planPath), /killed/);
        recover();
        await (operation === "restore" ? f.engine.restore(f.planPath) : setAsideAgain(f));
        assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
        const kept = keptUnlisted(f).map((each) =>
          fs.readFileSync(path.join(f.root, each), "utf8"),
        );
        for (const each of UNLISTED) assert.ok(kept.includes(`made later: ${each}`), each);
      });
    }
  }
  // Before anything stopped, the running server still needs the file; the plan is what is wrong.
  const f = fixture(t, { leases: false });
  fs.writeFileSync(path.join(f.userdata, "feature.sqlite"), "in use");
  await assert.rejects(f.engine.apply(f.planPath), (error) => {
    assert.match(error.message, /userdata\/feature\.sqlite.*stateFiles.*Nothing was stopped/);
    assert.doesNotMatch(error.message, /set-aside|restore/);
    return true;
  });
});

test("a server that starts right after the last move keeps the restore open", async (t) => {
  const f = await withUnlisted(t, "after start ran");
  f.goDown();
  const rename = fs.renameSync;
  t.after(() => {
    fs.renameSync = rename;
  });
  let started = false;
  fs.renameSync = (from, to) => {
    // Nothing comes in for a database that the backup does not have, so this is the last move.
    if (from === path.join(f.userdata, "feature.sqlite")) {
      started = true;
      f.restartHost();
    }
    return rename(from, to);
  };
  await assert.rejects(f.engine.restore(f.planPath), /started meanwhile/);
  fs.renameSync = rename;
  assert.ok(started);
  await assert.rejects(f.engine.reconcile(f.planPath), /stopped partway/);
});

test("a rebuilt journal without a complete backup leaves the choice to a person", async (t) => {
  for (const name of ["before stop ran", "after stop ran", "before backup ran"])
    for (const newReleaseRan of [true, false])
      for (const contents of [undefined, "null", "{}"]) {
        const f = await interrupted(t, at(name), { launcher: true, leases: false });
        if (newReleaseRan) EVENTS["the new release run by hand and stopped"](f);
        else f.goDown();
        // The previous config is back, so nothing that is left shows which release wrote.
        f.installByHand("source");
        const file = path.join(f.plan.transactionDir, "journal.json");
        fs.rmSync(file);
        if (contents) fs.writeFileSync(file, contents);
        // The second attempt meets the journal the first one rebuilt.
        for (const attempt of [1, 2]) {
          const refusal = await messageOf(f.engine.rollback(f.planPath));
          assert.match(refusal, /journal was lost, and no complete backup/, `attempt ${attempt}`);
          assert.match(refusal, /If only the previous release has used .*start fixture/);
          assert.match(refusal, /If the new release has used it, install that: `cp /);
          assert.equal(f.running, null);
        }
        await followAdvice(f, await messageOf(f.engine.rollback(f.planPath)));
        assert.equal(f.running, newReleaseRan ? TARGET : SOURCE);
      }
});

for (const [damage, spoil, contents = damage] of [
  ["missing", (file) => fs.rmSync(file)],
  ["damaged", (file) => fs.truncateSync(file, 40)],
  ["damaged", (file) => fs.writeFileSync(file, "null\n"), "holding null"],
  ["damaged", (file) => fs.writeFileSync(file, "{}\n"), "holding {}"],
])
  test(`a journal ${contents} is described by the owner file, and the server still comes back`, async (t) => {
    for (const name of [
      "after stop ran",
      "before backup ran",
      "after backup ran",
      "before start ran",
    ]) {
      const f = await interrupted(t, at(name), { launcher: true, leases: false });
      const file = path.join(f.plan.transactionDir, "journal.json");
      spoil(file);
      const status = await f.engine.status(f.planPath);
      assert.equal(status.status, "unknown");
      assert.match(status.error, new RegExp(`journal .* is ${damage}, but .*owner\\.json shows`));
      for (const operation of ["apply", "resume"])
        await assert.rejects(f.engine[operation](f.planPath), (error) => {
          assert.match(error.message, /owner\.json shows this plan .*rollback '/);
          assert.doesNotMatch(error.message, /Nothing was stopped|JSON/);
          return true;
        });
      assert.equal(f.running, null);
      await followAdvice(f, status.next);
      assert.equal(f.running, SOURCE);
    }
    // With the new release running on its own data, the same evidence keeps that one.
    const f = await interrupted(t, at("after start ran"), { launcher: true, leases: false });
    f.write();
    spoil(path.join(f.plan.transactionDir, "journal.json"));
    await assert.rejects(f.engine.rollback(f.planPath), /never stops a server/);
    assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
  });

const ownerFiles = (f) => [
  path.join(f.home, ".fixture-owner.json"),
  path.join(f.root, "fixture-service-owner.json"),
];
for (const contents of ["", "null", "{}"])
  test(`an owner file holding ${JSON.stringify(contents)} is kept and blocks nothing`, async (t) => {
    for (const damaged of [1, 2])
      for (const operation of ["rollback", "reconcile", "resume", "restore", "set-aside"]) {
        const f = await interrupted(t, at("after backup ran"), { launcher: true, leases: false });
        for (const file of ownerFiles(f).slice(0, damaged)) fs.writeFileSync(file, contents);
        const message = await messageOf(f.engine[operation](f.planPath));
        assert.doesNotMatch(message, /JSON|properties of null|owner format/);
        for (const file of ownerFiles(f)) assert.equal(F.readJson(file).id, f.plan.id);
        assert.equal(
          fs
            .readdirSync(f.root, { recursive: true })
            .filter((name) => name.includes("owner.json.damaged-")).length,
          damaged,
        );
        await followAdvice(f, message || (await messageOf(f.engine.rollback(f.planPath))));
      }
    // A plan that holds nothing yet cannot know whose the service is.
    const f = fixture(t, { leases: false });
    for (const file of ownerFiles(f)) {
      fs.writeFileSync(file, contents);
      const refusal = await messageOf(f.engine.apply(f.planPath));
      assert.ok(refusal.includes(`The owner file ${file} is damaged`), refusal);
      assert.deepEqual(f.calls, []);
      await type(f, commandsIn(refusal)[0]);
    }
    assert.equal((await f.engine.apply(f.planPath)).status, "committed");
  });

test("an owner file with an unknown format is named, and nothing moves it by itself", async (t) => {
  const written = { schema: "server-swap-owner/9", id: "x", transactionDir: "/x", status: "x" };
  for (const operation of ["apply", "rollback", "restore"]) {
    const f =
      operation === "apply"
        ? fixture(t, { leases: false })
        : await interrupted(t, at("after backup ran"), { launcher: true, leases: false });
    for (const file of ownerFiles(f)) {
      fs.writeFileSync(file, JSON.stringify(written));
      const refusal = await messageOf(f.engine[operation](f.planPath));
      assert.ok(refusal.includes(file) && refusal.includes("server-swap-owner/9"), refusal);
      assert.equal(F.readJson(file).schema, "server-swap-owner/9");
      await type(f, commandsIn(refusal)[0]);
    }
    const result = await f.engine[operation](f.planPath);
    assert.ok(["committed", "rolled-back", "restored"].includes(result.status));
  }
});

test("a server that updated itself is kept, and never taken for one of the two releases", async (t) => {
  for (const name of ["before stop ran", "after backup ran", "before start ran", "after start ran"])
    for (const versions of [["1.2.4"], ["1.2.4", "1.2.5"], ["9.9.9"]]) {
      const f = await interrupted(t, at(name), { launcher: true, leases: false });
      const previous = versions[0] === "1.2.4";
      if (previous) f.installByHand("source");
      f.restartHost();
      for (const version of versions) f.updateItself(version);
      const version = versions.at(-1);
      // Its own clean-up may have removed the version it came from.
      fs.rmSync(f.plan[previous ? "source" : "target"].payload.root, { recursive: true });
      const files = [f.plan.service.configPath, path.join(f.home, "runtime/service-state.json")];
      const before = files.map(F.hashFile);
      for (const down of [false, true]) {
        if (down) f.goDown();
        for (const operation of ["reconcile", "rollback", "resume"]) {
          const refusal = await messageOf(f.engine[operation](f.planPath));
          if (!down) assert.match(refusal, /neither release.*nothing shows what it came from/);
          assert.ok(refusal.includes(version), refusal);
        }
        if (down) await assert.rejects(f.engine.keep(f.planPath), /not proved.* start fixture/s);
      }
      await followAdvice(f, await messageOf(f.engine.rollback(f.planPath)));
      assert.equal(f.running, version);
      assert.deepEqual(files.map(F.hashFile), before);
      assertNothingLost(f);
      for (const operation of ["keep", "rollback", "reconcile"])
        assert.equal((await f.engine[operation](f.planPath)).status, "kept");
      assert.equal((await f.engine.status(f.planPath)).status, "kept");
      f.goDown();
      const down = await f.engine.reconcile(f.planPath);
      assert.equal(down.status, "unknown");
      assert.match(down.next, /stays closed.* start fixture/);
      // The service is free for another plan, which then finds its own source missing.
      f.raw.id = "next-swap";
      f.writePlan();
      await assert.rejects(f.engine.apply(f.planPath), (error) => {
        assert.doesNotMatch(error.message, /unresolved prior transaction/);
        return true;
      });
    }
});

test("a server that updated itself can still be left for the backup", async (t) => {
  const f = await interrupted(t, at("before start ran"), { launcher: true, leases: false });
  f.installByHand("source");
  f.restartHost();
  f.updateItself("1.2.4");
  await type(f, STOP);
  const refusal = await messageOf(f.engine.rollback(f.planPath));
  assert.match(refusal, /To keep what version 1\.2\.4 wrote, start it.* keep '/);
  f.wentBackFrom.add(f.writes[0]);
  const restore = commandsIn(refusal).find((command) => command.includes(" restore '"));
  await type(f, restore);
  await followAdvice(f, await messageOf(f.engine.rollback(f.planPath)));
  assert.equal(f.running, SOURCE);
  assertNothingLost(f);
});

// Its previous release starts through a launcher and the new one does not.
const UNBOUND = { launcher: true, directTarget: true, unbound: true, leases: false };
test("a plan that leaves out the launcher's version file is refused before the stop", async (t) => {
  const f = fixture(t, UNBOUND);
  for (const operation of ["plan", "apply"])
    await assert.rejects(f.engine[operation](f.planPath), /no runtimeState.* new plan/);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.engine.status(f.planPath)).status, "not-started");
  assert.equal(f.running, SOURCE);
  const bound = fixture(t, { ...UNBOUND, unbound: false });
  assert.equal((await bound.engine.apply(bound.planPath)).status, "committed");
  assert.equal(bound.running, TARGET);
});

test("a swap that began on such a plan names a server that updated itself, and can be closed", async (t) => {
  const { launcherGap } = F;
  t.after(() => {
    F.launcherGap = launcherGap;
  });
  for (const { name } of INTERRUPTIONS.filter((each) => !each.name.includes("runtime-state")))
    for (const down of [false, true]) {
      await runWithCleanup(async (caseT) => {
        // An earlier version of this tool did not ask.
        F.launcherGap = () => undefined;
        const f = await interrupted(caseT, at(name), UNBOUND);
        F.launcherGap = launcherGap;
        f.installByHand("source");
        f.restartHost();
        f.updateItself("1.2.4");
        if (down) f.goDown();
        const backup = fs.existsSync(path.join(f.plan.transactionDir, "backup/receipt.json"));
        for (const operation of ["status", "rollback", "reconcile", "resume"]) {
          const advice = await messageOf(f.engine[operation](f.planPath));
          assert.match(advice, /To keep what version 1\.2\.4 wrote, start it.* keep '/, operation);
          assert.doesNotMatch(advice, /belongs to neither release/);
          // Without a backup there is no way back, so nothing else may be offered.
          if (!backup) assert.match(commandsIn(advice).at(-1), / keep '/, `${name}: ${advice}`);
        }
        const { next } = await f.engine.status(f.planPath);
        if (backup) {
          // The other way, back to the backup, has to end as well.
          await type(f, STOP);
          const refusal = await messageOf(f.engine.rollback(f.planPath));
          const restore = commandsIn(refusal).find((command) => command.includes(" restore '"));
          f.wentBackFrom.add(f.writes[0]);
          const { next: after } = await type(f, restore);
          await followAdvice(f, after);
          assert.equal(f.running, SOURCE);
        } else {
          await followAdvice(f, next);
          assert.equal(f.running, "1.2.4");
        }
        assertNothingLost(f);
      });
    }
});

test("the release that runs decides, not what a launcher's version file still names", async (t) => {
  const { launcherGap } = F;
  t.after(() => {
    F.launcherGap = launcherGap;
  });
  for (const unbound of [true, false])
    for (const { name } of INTERRUPTIONS.filter(
      (each) => !unbound || !each.name.includes("runtime-state"),
    ))
      for (const down of [false, true]) {
        await runWithCleanup(async (caseT) => {
          F.launcherGap = () => undefined;
          const f = await interrupted(caseT, at(name), { ...UNBOUND, unbound });
          F.launcherGap = launcherGap;
          f.installByHand("source");
          f.restartHost();
          f.updateItself("1.2.4");
          const record = path.join(f.home, "runtime/service-state.json");
          const named = fs.readFileSync(record, "utf8");
          // Its own config starts the new release without a launcher.
          fs.copyFileSync(f.plan.target.config.path, f.plan.service.configPath);
          f.restartHost();
          assert.equal(f.running, TARGET);
          f.write();
          if (down) f.goDown();
          for (const operation of ["status", "keep", "rollback"]) {
            const advice = await messageOf(f.engine[operation](f.planPath));
            assert.doesNotMatch(advice, /1\.2\.4/, `${name}, ${operation}`);
            // Of a stopped server only its data can tell, and rollback is what looks at that.
            if (!down || operation === "rollback")
              assert.match(advice, / reconcile '/, `${name}, ${operation}`);
            // Under the previous config that would start the previous release on newer data.
            if (!unbound) assert.ok(!advice.includes(f.plan.runtimeState.source.path), advice);
          }
          if (down) await followAdvice(f, await messageOf(f.engine.rollback(f.planPath)));
          else assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
          assert.equal(f.running, TARGET);
          assertNothingLost(f);
          // The only trace of that update is not thrown away.
          const kept = fs.globSync(path.join(f.plan.transactionDir, "replaced-version-*"));
          if (!unbound && !down) assert.equal(fs.readFileSync(kept[0], "utf8"), named);
          // Nothing reads that file now, so it does not undo a commit either.
          fs.writeFileSync(record, named);
          assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
        });
      }
});

test("a version file that names another release than the one that runs has a way on", async (t) => {
  for (const which of ["target", "source"])
    for (const foreign of [false, true]) {
      const name = which === "target" ? "after start ran" : "before backup ran";
      const f = await interrupted(t, at(name), { launcher: true, leases: false });
      if (which === "source") f.restartHost();
      const release = f.plan[which].version;
      assert.equal(f.running, release);
      const record = path.join(f.home, "runtime/service-state.json");
      const named = JSON.stringify({ protocol: 4, activeVersion: "9.9.9" });
      fs.writeFileSync(record, named);
      if (foreign) fs.appendFileSync(f.plan.service.configPath, "# rewritten\n");
      const refusal = await messageOf(f.engine.keep(f.planPath));
      assert.ok(refusal.includes(`${release} is what runs`), refusal);
      await followAdvice(f, refusal);
      assert.equal(f.running, release);
      assert.equal(F.readJson(record).activeVersion, release);
      const kept = fs.globSync(path.join(f.plan.transactionDir, "replaced-version-*"));
      assert.ok(kept.some((file) => fs.readFileSync(file, "utf8") === named));
      assertNothingLost(f);
    }
});

test("on such a plan the old config does not hide that the launcher would start another version", async (t) => {
  const { launcherGap } = F;
  t.after(() => {
    F.launcherGap = launcherGap;
  });
  F.launcherGap = () => undefined;
  // Nothing about the files is recorded yet, so only what is installed can tell.
  const f = await interrupted(t, at("before stop ran"), UNBOUND);
  F.launcherGap = launcherGap;
  f.installByHand("source");
  f.restartHost();
  f.updateItself("1.2.4");
  f.goDown();
  f.installByHand("source");
  const refusal = await messageOf(f.engine.rollback(f.planPath));
  assert.match(refusal, /what is installed now is not the previous release/);
  assert.equal(f.running, null);
  assertNothingLost(f);
});

test("a swap on such a plan that never stopped the server is closed, not continued", async (t) => {
  const { launcherGap } = F;
  t.after(() => {
    F.launcherGap = launcherGap;
  });
  F.launcherGap = () => undefined;
  const f = fixture(t, UNBOUND);
  const recover = dieAtWrite(t, (value) => value.pending === "stop", false);
  await assert.rejects(f.engine.apply(f.planPath), /ENOSPC or killed/);
  recover();
  F.launcherGap = launcherGap;
  const refusal = await messageOf(f.engine.resume(f.planPath));
  assert.match(refusal, /no runtimeState/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await followAdvice(f, refusal), [commandsIn(refusal)[0]]);
  assert.equal(f.running, SOURCE);
});

test("a committed server that updated itself since is not blamed for it", async (t) => {
  const f = fixture(t, { launcher: true, leases: false });
  await f.engine.apply(f.planPath);
  f.updateItself("9.9.9");
  const result = await f.engine.reconcile(f.planPath);
  assert.equal(result.status, "unknown");
  assert.match(result.error, /9\.9\.9.*neither release/);
  assert.equal(result.next, undefined);
  assert.equal(f.running, "9.9.9");
});

test("a launcher without its version file gets the new release installed to keep its data", async (t) => {
  const { f } = await restorable(t);
  f.broken = null;
  fs.rmSync(path.join(f.home, "runtime/service-state.json"));
  await followAdvice(f, await messageOf(f.engine.rollback(f.planPath)));
  assert.equal(f.running, TARGET);
  assertNothingLost(f);
});

test("a damaged journal that no owner file knows needs only a new plan", async (t) => {
  const f = fixture(t, { leases: false });
  fs.mkdirSync(f.plan.transactionDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.plan.transactionDir, "journal.json"), "{");
  for (const operation of ["status", "apply", "rollback"])
    await assert.rejects(f.engine[operation](f.planPath), /damaged.*use a new plan ID$/);
});

test("a config that belongs to neither release is kept when the printed command replaces it", async (t) => {
  const f = await interrupted(t, at("before backup ran"), { launcher: true, leases: false });
  fs.appendFileSync(f.plan.service.configPath, "# edited by hand\n");
  await followAdvice(f, await f.engine.rollback(f.planPath).catch((error) => error.message), {
    twice: true,
  });
  const kept = fs
    .readdirSync(f.root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .some((entry) =>
      fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8").includes("# edited by hand"),
    );
  assert.ok(kept);
});

test("the new release run by hand before the stop was recorded is never followed by the old one", async (t) => {
  for (const name of ["before stop ran", "after stop ran"]) {
    const f = await interrupted(t, at(name));
    EVENTS["the new release run by hand and stopped"](f);
    await assert.rejects(
      f.engine.rollback(f.planPath),
      /installed now is not the previous release.*start it: `systemctl --user.*cli\.cjs' reconcile '/s,
    );
    assert.equal(f.running, null);
    assert.equal(F.hashFile(f.plan.service.configPath), f.plan.target.config.sha256);
  }
});

test("a restart between the version file and the config runs the new release, and reconcile keeps it", async (t) => {
  for (const name of ["after install-runtime-state ran", "before install-config ran"]) {
    const f = await interrupted(t, at(name));
    f.restartHost();
    assert.equal(f.running, TARGET);
    f.write();
    assert.equal(F.hashFile(f.plan.service.configPath), f.plan.source.config.sha256);
    await assert.rejects(
      f.engine.rollback(f.planPath),
      /never stops a server.*cli\.cjs' reconcile '/,
    );
    assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
    assert.equal(F.hashFile(f.plan.service.configPath), f.plan.target.config.sha256);
    assert.equal(starts(f), 0);
  }
});

test("a restart during a rollback that brings the new release up is kept by reconcile", async (t) => {
  const f = await interruptedRollback(t, ROLLBACK_INTERRUPTIONS[0]);
  f.restartHost();
  assert.equal(f.running, TARGET);
  f.write();
  await assert.rejects(f.engine.rollback(f.planPath), /cli\.cjs' reconcile '/);
  assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
});

test("keeping the new release also corrects a version file that names the previous one", async (t) => {
  const f = await interrupted(t, at("after start ran"));
  f.write();
  f.installByHand("source");
  assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
  f.restartHost();
  assert.equal(f.running, TARGET);
});

test("the data decides about a rollback, and a version file neither release wrote is kept", async (t) => {
  for (const used of [false, true]) {
    const f = await interrupted(t, at("before start ran"));
    const contents = JSON.stringify({ protocol: 4, activeVersion: "7.8.9" });
    fs.writeFileSync(path.join(f.home, "runtime/service-state.json"), contents);
    if (used) {
      f.write(TARGET);
      await assert.rejects(f.engine.rollback(f.planPath), /untouched, so nothing was started/);
      assert.equal(F.hashFile(f.plan.service.configPath), f.plan.target.config.sha256);
      assert.equal(starts(f), 0);
      continue;
    }
    assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
    assert.equal(f.running, SOURCE);
    const [kept] = fs.globSync(path.join(f.plan.transactionDir, "replaced-version-*"));
    assert.equal(fs.readFileSync(kept, "utf8"), contents);
  }
});

test("a previous server that came back and wrote is closed after starting it by hand", async (t) => {
  const f = await interrupted(t, at("after backup ran"));
  EVENTS["a host restart whose server wrote and went down"](f);
  const refusal = await f.engine.rollback(f.planPath).catch((error) => error.message);
  assert.match(
    refusal,
    /nothing was started.*If only the previous release has used the data since/,
  );
  f.restartHost();
  assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
  assert.equal(starts(f), 0);
  assert.ok(f.wrote(SOURCE));
});

test("someone only reading the database does not block the way back", async (t) => {
  for (const name of ["before backup ran", "after backup ran"]) {
    const f = await interrupted(t, at(name), { launcher: true, leases: true });
    const reader = new DatabaseSync(path.join(f.userdata, "statev2.sqlite"), { readOnly: true });
    assert.equal(reader.prepare("SELECT value FROM history").get().value, "retained-history");
    reader.close();
    assert.ok(fs.existsSync(path.join(f.userdata, "statev2.sqlite-shm")));
    assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
  }
});

test("a journal from a release that recorded no stopped files can be rolled back", async (t) => {
  for (const name of ["before backup ran", "after backup ran"]) {
    const f = await interrupted(t, at(name));
    const file = path.join(f.plan.transactionDir, "journal.json");
    const { stoppedFiles, ...journal } = F.readJson(file);
    assert.ok(stoppedFiles);
    F.writeJson(file, journal);
    assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
  }
});

test("a new server that keeps crashing is not called running, and the way out is exact", async (t) => {
  const f = fixture(t, { leases: false });
  f.broken = { version: TARGET };
  const result = await f.engine.apply(f.planPath);
  assert.equal(result.status, "recovery-required");
  assert.match(result.next, /keeps failing.*stop it: `systemctl --user stop fixture\.service`/);
  await assert.rejects(f.engine.rollback(f.planPath), (error) => {
    assert.match(error.message, /not up.*`systemctl --user stop fixture\.service`.*rollback '/);
    assert.doesNotMatch(error.message, /is running/);
    return true;
  });
  f.goDown();
  // The manager refuses a plain start after repeated failures, so this also proves the reset.
  assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
  assert.equal(f.running, SOURCE);
});

test("a closed rollback reports a previous server that has gone down since", async (t) => {
  const f = await interrupted(t, at("before backup ran"));
  await f.engine.rollback(f.planPath);
  f.goDown();
  for (const operation of ["rollback", "reconcile", "resume"]) {
    const result = await f.engine[operation](f.planPath);
    assert.equal(result.status, "unknown");
    assert.match(result.next, /`systemctl --user .*start fixture\.service`.*cli\.cjs' rollback '/);
  }
  assert.equal((await f.engine.status(f.planPath)).verification, "historical");
  f.restartHost();
  assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
});

test("a plan that died before owning anything points to a new ID, not to an older swap", async (t) => {
  const f = fixture(t, { leases: false });
  await f.engine.apply(f.planPath);
  [f.raw.source, f.raw.target] = [f.raw.target, f.raw.source];
  f.raw.id = "died-early";
  f.writePlan();
  const recover = dieAtWrite(t, (_value, file) => file.endsWith("owner.json"), false);
  await assert.rejects(f.engine.apply(f.planPath), /ENOSPC or killed/);
  recover();
  for (const operation of ["resume", "rollback", "reconcile"])
    await assert.rejects(f.engine[operation](f.planPath), (error) => {
      assert.match(error.message, /finished swap: fixture-swap.*use a new plan ID$/);
      return true;
    });
});

test("a committed server that went down is started by hand, and a failed check does not fence new plans", async (t) => {
  const f = fixture(t, { leases: false });
  await f.engine.apply(f.planPath);
  f.goDown();
  const down = await f.engine.reconcile(f.planPath);
  assert.equal(down.status, "unknown");
  await followAdvice(f, down.next);
  f.targetProofError = true;
  assert.match((await f.engine.reconcile(f.planPath)).next, /new plan ID/);
  f.targetProofError = false;
  [f.raw.source, f.raw.target] = [f.raw.target, f.raw.source];
  f.raw.id = "after-unknown";
  f.writePlan();
  assert.equal((await f.engine.apply(f.planPath)).status, "committed");
});

test("reconcile keeps a healthy new server whose backup is gone, and names a damaged one", async (t) => {
  const f = await interrupted(t, at("after start ran"));
  const copy = path.join(f.plan.transactionDir, "backup/userdata/settings.json");
  fs.appendFileSync(copy, "damaged");
  const refused = await f.engine.reconcile(f.planPath);
  assert.equal(refused.status, "recovery-required");
  assert.match(refused.error, /backup is damaged/);
  await followAdvice(f, refused.next);
  const kept = await f.engine.reconcile(f.planPath);
  assert.equal(kept.backup, "missing");
  assert.ok(
    fs.readdirSync(f.plan.transactionDir).some((name) => name.startsWith("backup.damaged-")),
  );
});

test("reconcile needs only the new release once that is what runs", async (t) => {
  const f = await interrupted(t, at("after start ran"));
  fs.rmSync(f.plan.source.payload.root, { recursive: true });
  assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
});

test("a config from neither release is named with both ways on", async (t) => {
  for (const name of ["after stop ran", "before backup ran"]) {
    const f = await interrupted(t, at(name));
    fs.appendFileSync(f.plan.service.configPath, "# edited\n");
    const refusal = await f.engine.rollback(f.planPath).catch((error) => error.message);
    assert.match(refusal, /belongs to neither release/);
    await followAdvice(f, refusal);
    assert.equal(f.running, SOURCE);
  }
});

test(
  "a writer that opens the state during the copy leaves no complete backup",
  { skip: platform !== "linux" },
  async (t) => {
    const f = fixture(t);
    const copy = fs.copyFileSync;
    t.after(() => {
      fs.copyFileSync = copy;
    });
    let opened;
    fs.copyFileSync = (from, to, mode) => {
      copy(from, to, mode);
      // Nothing is written, so only the lease can notice.
      if (!String(to).endsWith("/backup/userdata/statev2.sqlite")) return;
      opened = spawn("/bin/sh", ["-c", 'exec 3>>"$0"', from], { stdio: "ignore" });
      // Goes on only once that has opened the file and ended. On a busy computer it may be slow.
      const ended = () => / Z /.test(fs.readFileSync(`/proc/${opened.pid}/stat`, "utf8"));
      while (!ended()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    };
    await assert.rejects(f.engine.apply(f.planPath), /opened a state file for writing/);
    fs.copyFileSync = copy;
    if (opened.exitCode === null) await new Promise((resolve) => opened.once("close", resolve));
    assert.throws(() => verifyBackup(f.plan), /ENOENT/);
    assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
    assert.equal(setAside(f).length, 1);
  },
);

test(
  "a process that hides its open files blocks neither the swap nor the way back",
  { skip: platform !== "linux" || process.getuid() === 0 },
  async (t) => {
    const f = fixture(t);
    // The kernel hides the descriptors of a program its own user cannot read. "spawn" can come just
    // before it does, but an answer from the program itself comes only after.
    const program = path.join(f.root, "hidden-cat");
    fs.copyFileSync("/usr/bin/cat", program);
    fs.chmodSync(program, 0o111);
    const child = spawn(program, [], { stdio: ["pipe", "pipe", "ignore"] });
    t.after(() => child.kill("SIGKILL"));
    child.stdin.write("runs");
    await new Promise((resolve) => child.stdout.once("data", resolve));
    assert.throws(() => fs.readdirSync(`/proc/${child.pid}/fd`), /EACCES/);
    const recover = fillDiskDuringBackup(t);
    await assert.rejects(f.engine.apply(f.planPath), /ENOSPC/);
    recover();
    assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
    f.raw.id = "second-try";
    f.writePlan();
    assert.equal((await f.engine.apply(f.planPath)).status, "committed");
  },
);

function fillDiskDuringBackup(t) {
  const copy = fs.copyFileSync;
  const recover = () => {
    fs.copyFileSync = copy;
  };
  t.after(recover);
  let copied = 0;
  fs.copyFileSync = (from, to, mode) => {
    if (String(to).includes("/backup/") && ++copied > 1)
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    return copy(from, to, mode);
  };
  return recover;
}

test("a full disk during the backup names the way back and never trusts the partial copy", async (t) => {
  const f = fixture(t, { leases: false });
  const recover = fillDiskDuringBackup(t);
  await assert.rejects(f.engine.apply(f.planPath), /ENOSPC.*cli\.cjs' rollback '/s);
  await assert.rejects(f.engine.resume(f.planPath), /cli\.cjs' rollback '/);
  assert.equal(f.running, null);
  assert.throws(() => verifyBackup(f.plan), /ENOENT/);
  // The disk is still full for large copies; going back needs none.
  assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
  assert.equal(f.running, SOURCE);
  assert.equal(setAside(f).length, 1);
  assert.equal(fs.existsSync(path.join(f.plan.transactionDir, "backup")), false);
  recover();
});

test("a new plan is refused by name until the interrupted one is rolled back", async (t) => {
  const f = fixture(t, { leases: false });
  const recover = fillDiskDuringBackup(t);
  await assert.rejects(f.engine.apply(f.planPath), /ENOSPC/);
  recover();
  const first = path.join(f.plan.transactionDir, "plan.json");
  f.raw.id = "second-swap";
  f.writePlan();
  await assert.rejects(f.engine.apply(f.planPath), (error) =>
    error.message.includes(`cli.cjs' rollback '${first}'`),
  );
  assert.equal((await f.engine.rollback(first)).status, "rolled-back");
  f.stopError = true;
  await assert.rejects(f.engine.apply(f.planPath), /lost stop response/);
  // The finished plan must not start a server under the newer one.
  await assert.rejects(f.engine.rollback(first), /unresolved prior transaction: second-swap/);
  assert.equal(f.running, null);
});

test("continuing after a partial backup keeps it aside and makes a complete one", async (t) => {
  const f = fixture(t, { leases: false });
  const recover = fillDiskDuringBackup(t);
  await assert.rejects(f.engine.apply(f.planPath), /ENOSPC/);
  assert.equal((await f.engine.reconcile(f.planPath)).phase, "stopped");
  recover();
  assert.equal((await f.engine.resume(f.planPath)).status, "committed");
  assert.equal(setAside(f).length, 1);
  verifyBackup(f.plan);
});

test("a complete backup is kept in place through reconcile and rollback", async (t) => {
  const f = await interrupted(
    t,
    INTERRUPTIONS.find((i) => i.name === "after backup ran"),
  );
  const receipt = path.join(f.plan.transactionDir, "backup/receipt.json");
  const inode = fs.statSync(receipt).ino;
  assert.equal((await f.engine.reconcile(f.planPath)).phase, "backed-up");
  assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
  assert.equal(fs.statSync(receipt).ino, inode);
  assert.deepEqual(setAside(f), []);
});

test("data written after the stop blocks both ways forward and starts nothing", async (t) => {
  for (const name of ["before backup ran", "after backup ran", "before start ran"]) {
    const f = await interrupted(
      t,
      INTERRUPTIONS.find((i) => i.name === name),
    );
    const settings = path.join(f.userdata, "settings.json");
    fs.writeFileSync(settings, fs.readFileSync(settings, "utf8").replace("dark", "lite"));
    await assert.rejects(f.engine.rollback(f.planPath), /untouched, so nothing was started/);
    if (name !== "before start ran") await assert.rejects(f.engine.reconcile(f.planPath));
    assert.equal(f.running, null);
    assert.equal(starts(f), 0);
  }
});

test("rollback needs an intact previous release but not an intact new one", async (t) => {
  const f = await interrupted(
    t,
    INTERRUPTIONS.find((i) => i.name === "before backup ran"),
  );
  const bytes = fs.readFileSync(f.plan.source.executable.path);
  fs.appendFileSync(f.plan.target.executable.path, "damaged");
  fs.appendFileSync(f.plan.source.executable.path, "damaged");
  await assert.rejects(f.engine.rollback(f.planPath), /digest mismatch/);
  assert.equal(starts(f), 0);
  fs.writeFileSync(f.plan.source.executable.path, bytes);
  assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
});

test("rollback restores a selected drop-in and leaves the other unit files alone", async (t) => {
  const f = fixture(t, { leases: false });
  const files = selectDropIn(f);
  const recover = dieAtWrite(t, (value) => value.phase === "loaded", false);
  await assert.rejects(f.engine.apply(f.planPath), /ENOSPC or killed/);
  recover();
  assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
  assert.equal(F.hashFile(files.selected.path), f.plan.source.config.sha256);
  assert.equal(F.hashFile(files.policy.path), files.policy.sha256);
  assert.doesNotThrow(() => Native.verifyLiveConfigIdentity(f.plan));
});

test("a host restart mid-swap is closed by whichever server it brought up", async (t) => {
  const early = await interrupted(
    t,
    INTERRUPTIONS.find((i) => i.name === "before backup ran"),
  );
  early.restartHost();
  assert.equal(early.running, SOURCE);
  assert.equal((await early.engine.rollback(early.planPath)).status, "rolled-back");
  assert.equal(starts(early), 0);
  for (const name of ["after install-config ran", "before reload ran", "after reload ran"]) {
    const late = await interrupted(
      t,
      INTERRUPTIONS.find((i) => i.name === name),
    );
    late.restartHost();
    assert.equal(late.running, TARGET);
    await assert.rejects(late.engine.rollback(late.planPath), /never stops a server/);
    assert.equal((await late.engine.reconcile(late.planPath)).status, "committed");
    assert.equal(starts(late), 0);
  }
});

test("a preflight refusal leaves the server running and no transaction behind", async (t) => {
  const f = fixture(t);
  const statfs = fs.statfsSync;
  t.after(() => {
    fs.statfsSync = statfs;
  });
  fs.statfsSync = () => ({ bavail: 1024n, bsize: 4096n });
  await assert.rejects(f.engine.plan(f.planPath), /Insufficient backup capacity/);
  await assert.rejects(f.engine.apply(f.planPath), /Insufficient backup capacity/);
  fs.statfsSync = statfs;
  f.proofReadyError = true;
  await assert.rejects(f.engine.plan(f.planPath), /leases do not work here/);
  await assert.rejects(f.engine.apply(f.planPath), /leases do not work here/);
  f.proofReadyError = false;
  assert.deepEqual(f.calls, []);
  assert.equal((await f.engine.status(f.planPath)).status, "not-started");
  f.raw.id = "replacement-swap";
  f.writePlan();
  assert.equal((await f.engine.apply(f.planPath)).status, "committed");
});

test("room for putting the backup back is counted before the server stops", async (t) => {
  const f = fixture(t, { leases: false });
  const { stateBytes } = (await f.engine.plan(f.planPath)).capacity;
  const statfs = fs.statfsSync;
  t.after(() => {
    fs.statfsSync = statfs;
  });
  // The backup and the copy that restore makes of it, on one disk.
  const needed = 2n * BigInt(stateBytes) + 1024n ** 3n;
  fs.statfsSync = () => ({ bavail: needed - 1n, bsize: 1n });
  for (const operation of ["plan", "apply"])
    await assert.rejects(f.engine[operation](f.planPath), /Insufficient backup capacity/);
  assert.deepEqual(f.calls, []);
  fs.statfsSync = () => ({ bavail: needed, bsize: 1n });
  assert.equal((await f.engine.apply(f.planPath)).status, "committed");
});

test("room is checked again before copying from a stopped server", async (t) => {
  const f = await interrupted(
    t,
    INTERRUPTIONS.find((i) => i.name === "after stop ran"),
  );
  await f.engine.reconcile(f.planPath);
  const statfs = fs.statfsSync;
  t.after(() => {
    fs.statfsSync = statfs;
  });
  fs.statfsSync = () => ({ bavail: 1024n, bsize: 4096n });
  await assert.rejects(f.engine.resume(f.planPath), /Insufficient.*cli\.cjs' rollback '/);
  assert.equal(fs.existsSync(path.join(f.plan.transactionDir, "backup")), false);
  assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
});

test("a claim interrupted between its ownership files can be finished", async (t) => {
  const f = fixture(t, { leases: false });
  const owners = [
    path.join(f.home, ".fixture-owner.json"),
    path.join(f.root, "fixture-service-owner.json"),
  ];
  for (const file of owners)
    F.writeJson(file, {
      schema: "server-swap-owner/1",
      id: "earlier",
      transactionDir: "/earlier",
      status: "committed",
    });
  const recover = dieAtWrite(t, (_value, file) => file === owners[1], false);
  await assert.rejects(f.engine.apply(f.planPath), /ENOSPC or killed/);
  recover();
  assert.deepEqual(f.calls, []);
  assert.equal((await f.engine.resume(f.planPath)).status, "committed");
});

if (IS_WORKER) {
  const sendWorkerReply = (message) => {
    if (!process.connected) return;
    try {
      process.send(message, () => {});
    } catch {
      // Parent disconnected during teardown.
    }
  };
  process.on("message", async ({ id, kind, payload }) => {
    try {
      const handler = kind === "case" ? CASES.get(payload) : TASKS.get(kind);
      assert.equal(typeof handler, "function", `Unknown core worker task: ${kind}`);
      const result = await runWithCleanup((ctx) =>
        kind === "case" ? handler(ctx) : handler(ctx, payload),
      );
      sendWorkerReply({ id, ok: true, result });
    } catch (error) {
      sendWorkerReply({ id, ok: false, error: serializeError(error) });
    }
  });
} else {
  const pool = createWorkerPool(WORKER_COUNT);
  nodeTest.after(() => pool.close());
  const ordered = [
    ...REGISTRATIONS.filter((entry) => entry.type === "coordinated"),
    ...REGISTRATIONS.filter((entry) => entry.type === "case"),
  ];
  nodeTest.describe("core", { concurrency: SUITE_CONCURRENCY }, () => {
    for (const entry of ordered) {
      if (entry.type === "case") {
        nodeTest(entry.name, entry.options, () => pool.run("case", entry.name));
      } else {
        nodeTest(entry.name, { concurrency: SUITE_CONCURRENCY, ...entry.options }, (t) =>
          entry.fn(t, pool),
        );
      }
    }
  });
}

module.exports = { fixture };
