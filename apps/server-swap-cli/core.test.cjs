"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const F = require("./files.cjs");
const { createEngine, acquireLocks, verifyBackup } = require("./core.cjs");
const Native = require("./native.cjs");

const SOURCE = "1.2.3";
const TARGET = "4.5.6";

function fixture(t, options = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "server-swap-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const userdata = path.join(home, "userdata");
  fs.mkdirSync(userdata, { recursive: true });
  fs.writeFileSync(path.join(userdata, "environment-id"), "fixture-environment\n");
  fs.writeFileSync(path.join(userdata, "settings.json"), '{"theme":"dark"}\n');
  const database = new DatabaseSync(path.join(userdata, "statev2.sqlite"));
  database.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE history(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO history(value) VALUES ('retained-history');",
  );
  database.close();
  function artifact(file, value, mode = 0o600) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value, { mode });
    return { path: file, sha256: F.hashFile(file) };
  }
  const serviceConfig = path.join(root, "installed.service");
  function release(distribution, version) {
    const payloadRoot = options.launcher
      ? path.join(home, "runtime/versions", version)
      : path.join(root, `${distribution}-${version}`);
    const executable = artifact(
      path.join(payloadRoot, "t3"),
      `fixture executable ${distribution} ${version}\n`,
      0o700,
    );
    const argv = [
      executable.path,
      ...(options.launcher ? ["__service-launcher"] : ["--no-browser"]),
    ];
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
  const target = release(options.targetDistribution || "t3", TARGET);
  fs.copyFileSync(source.config.path, serviceConfig);
  const qualificationPath = path.join(root, "qualification.json");
  let raw = {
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
  }
  const evidence = artifact(
    path.join(root, "compatibility-evidence.txt"),
    "synthetic fixture qualification only\n",
  );
  const planPath = path.join(root, "plan.json");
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
  let p = writePlan();
  // Like a real manager, the service runs the config loaded last, not the one on disk, and a
  // launcher then runs the version its own state file names.
  const installed = () => F.hashFile(p.service.configPath);
  let loaded = installed();
  let running = SOURCE,
    restarting = false,
    startLimited = false,
    broken = null;
  const databasePath = path.join(userdata, "statev2.sqlite");
  // The bytes, not a query: opening the database would change what the tool compares.
  const wrote = (version) => fs.readFileSync(databasePath).includes(`written-by-${version}`);
  function write(version = running) {
    const db = new DatabaseSync(databasePath);
    db.exec(`INSERT INTO history(value) VALUES ('written-by-${version}')`);
    db.close();
  }
  const forbidden = [];
  t.after(() => assert.deepEqual(forbidden, []));
  function boot() {
    const version = options.launcher
      ? F.readJson(path.join(home, "runtime/service-state.json")).activeVersion
      : (loaded === p.target.config.sha256 ? p.target : p.source).version;
    if (version === SOURCE && wrote(TARGET))
      forbidden.push("the previous release was started on data the new one wrote");
    const crashes = broken?.version === version;
    if (crashes && broken.writes) write(version);
    running = crashes ? null : version;
    restarting = startLimited = crashes;
  }
  const calls = [];
  let stopError = false,
    startError = false,
    targetProofError = false,
    proofReadyError = false;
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
  const hidden = async () => {
    throw new Error("leases do not work here");
  };
  const engine = createEngine({
    verifyHost() {},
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
    ...(process.platform === "linux" && options.leases !== false
      ? { writerProofReady: (plan) => (proofReadyError ? hidden() : Native.writerProofReady(plan)) }
      : {
          writerProofReady: async () => (proofReadyError ? hidden() : undefined),
          holdState: async () => ({ async release() {}, drop() {} }),
          async quiescence(plan) {
            assert.equal((await service.observe()).stopped, true);
            return Native.inventory(plan);
          },
        }),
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
  return {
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
    write,
    goDown() {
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
  };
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
  const f = fixture(t);
  fs.appendFileSync(f.plan.target.executable.path, "changed");
  await assert.rejects(f.engine.apply(f.planPath), /digest mismatch/);
  assert.deepEqual(f.calls, []);
});

test("unlisted database blocks before stopping", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.userdata, "other.sqlite"), "unaccounted");
  await assert.rejects(f.engine.apply(f.planPath), /Unlisted database/);
  assert.deepEqual(f.calls, []);
});

test("lost stop response reconciles stopped state and resumes without repeating stop", async (t) => {
  const f = fixture(t);
  f.stopError = true;
  await assert.rejects(f.engine.apply(f.planPath), /lost stop response/);
  assert.equal((await f.engine.status(f.planPath)).status, "unknown");
  assert.equal((await f.engine.reconcile(f.planPath)).phase, "stopped");
  assert.equal((await f.engine.resume(f.planPath)).status, "committed");
  assert.deepEqual(f.calls, ["stop", "reload", "start"]);
});

test("lost start response is never replayed and successful observation reconciles commit", async (t) => {
  const f = fixture(t);
  f.startError = true;
  await assert.rejects(f.engine.apply(f.planPath), /lost start response/);
  assert.equal((await f.engine.status(f.planPath)).status, "recovery-required");
  assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
  assert.equal(f.calls.filter((call) => call === "start").length, 1);
});

test("uncertain target start retains target config and changed database without rollback", async (t) => {
  const f = fixture(t);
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
  const f = fixture(t);
  f.stopError = true;
  await assert.rejects(f.engine.apply(f.planPath));
  f.raw.timeoutMs = 2000;
  f.writePlan();
  await assert.rejects(f.engine.status(f.planPath), /another exact plan/);
});

test("clean native metadata transition preserves the paired original metadata backup", async (t) => {
  const f = fixture(t, { launcher: true });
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
  const f = fixture(t, { launcher: true });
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
  const f = fixture(t);
  fs.mkdirSync(path.join(f.home, "runtime"));
  fs.writeFileSync(
    path.join(f.home, "runtime/service-state.json"),
    JSON.stringify({ protocol: 4, activeVersion: "1.2.3", update: { status: "pending" } }),
  );
  await assert.rejects(f.engine.apply(f.planPath), /pending or unknown/);
  assert.deepEqual(f.calls, []);
});

test("exclusive SQLite ownership releases automatically without deleting persistent locks", (t) => {
  const f = fixture(t);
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
  const f = fixture(t);
  f.service.reload = async () => {
    fs.appendFileSync(path.join(f.userdata, "settings.json"), "changed");
  };
  await assert.rejects(f.engine.apply(f.planPath), /digest mismatch/);
  assert.equal(f.calls.includes("start"), false);
  assert.ok(fs.existsSync(path.join(f.plan.transactionDir, "backup/receipt.json")));
});

test("hashing a large state file uses bounded chunks", (t) => {
  const f = fixture(t);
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
  const f = fixture(t);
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
  const f = fixture(t);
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
  const f = fixture(t);
  const files = selectDropIn(f);
  fs.appendFileSync(files.base.path, "User=someone-else\n");
  await assert.rejects(f.engine.apply(f.planPath), /digest mismatch/);
  assert.deepEqual(f.calls, []);
});

test("a selected live drop-in cannot jump to the target hash before install intent", (t) => {
  const f = fixture(t);
  const files = selectDropIn(f);
  fs.copyFileSync(f.plan.target.config.path, files.selected.path);
  assert.throws(() => Native.verifyLiveConfigIdentity(f.plan), /journal phase/);
});

test("ambiguous duplicate drop-in names and order are rejected", (t) => {
  const f = fixture(t);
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
  const f = fixture(t);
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
    const f = fixture(t);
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
    const f = fixture(t);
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
    const f = fixture(t, { sourceDistribution, targetDistribution });
    const result = await f.engine.apply(f.planPath);
    assert.equal(result.status, "committed");
    assert.equal(verifyBackup(f.plan).source.distribution, sourceDistribution);
    assert.equal(result.identity.version, f.plan.target.version);
    assert.equal(F.hashFile(f.plan.service.configPath), f.plan.target.config.sha256);
    assert.deepEqual(f.calls, ["stop", "reload", "start"]);
  });
}

test("known before-start failure can resume the same plan after restoring its exact inputs", async (t) => {
  const f = fixture(t);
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
async function interrupted(t, interruption, options = { launcher: true }) {
  const f = fixture(t, options);
  const recover = dieAtWrite(t, interruption.matches, interruption.recorded);
  await assert.rejects(f.engine.apply(f.planPath), /ENOSPC or killed/);
  recover();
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
async function interruptedRollback(t, { matches, recorded }, options) {
  const f = await interrupted(t, at("before start ran"), options);
  const recover = dieAtWrite(t, matches, recorded);
  await assert.rejects(f.engine.rollback(f.planPath), /ENOSPC or killed/);
  recover();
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
const FACTS = [
  [/^If only the previous release has used/, (f) => !f.wrote(TARGET)],
  [/^If the new release never used this data/, (f) => !f.wrote(TARGET)],
  [/^If the new one has used it/, (f) => f.wrote(TARGET)],
  [/^To keep what the new release wrote/, (f) => f.wrote(TARGET) && !f.broken],
  [/^To return to the data as it was/, (f) => f.wrote(TARGET) && Boolean(f.broken)],
  [/^If the previous server is what runs/, (f) => f.running === SOURCE],
  [/^If the new server (is what runs|comes up)/, (f) => f.running === TARGET],
  [/^If it is stopped/, (f) => f.running === null],
  [/^(Or try the swap again|To continue the swap)/, () => false],
];
// A person's shell. Only this folder's stand-ins for systemctl, mkdir, cp and mv are on its PATH;
// they do one file at a time and can end the shell before any of them, or fill the disk.
function shell(f, command, { cutAt = 0, full = false, state } = {}) {
  const STATE = state ?? (f.running ? "active" : "inactive");
  const bin = path.join(f.root, "bin");
  const steps = path.join(f.root, "steps");
  if (!fs.existsSync(bin)) {
    fs.mkdirSync(bin);
    const script = (name, body) =>
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const step = `n=$(($(/bin/cat '${steps}') + 1)); echo $n > '${steps}'; if [ $n = "$CUT_AT" ]; then kill -9 $PPID; exit 1; fi`;
    script(
      "systemctl",
      `case "$*" in
"--user is-active --quiet fixture.service") [ "$STATE" = active ] ;;
"--user show --property=ActiveState --value fixture.service") echo "$STATE" ;;
*) exit 9 ;;
esac`,
    );
    script("grep", 'exec /bin/grep "$@"');
    script("mkdir", `${step}\nexec /bin/mkdir "$@"`);
    script("rm", 'exec /bin/rm "$@"');
    script(
      "cp",
      `${step}\n/bin/cp "$@" || exit 1\nif [ -n "$FULL" ]; then for last; do :; done; echo part > "$last"/userdata/statev2.sqlite; exit 1; fi`,
    );
    script(
      "mv",
      `no=; if [ "$1" = -n ]; then no=-n; shift; fi\nfor last; do :; done\nwhile [ $# -gt 1 ]; do ${step}; /bin/mv $no "$1" "$last" || exit 1; shift; done`,
    );
  }
  fs.writeFileSync(steps, "0\n");
  const result = spawnSync("/bin/sh", ["-c", command], {
    encoding: "utf8",
    env: { PATH: bin, CUT_AT: cutAt, FULL: full ? "1" : "", STATE },
  });
  return { ...result, steps: Number(fs.readFileSync(steps, "utf8")) };
}
const STOP = "systemctl --user stop fixture.service";
const START =
  "systemctl --user daemon-reload; systemctl --user reset-failed fixture.service; systemctl --user start fixture.service";
async function type(f, command, options) {
  const swap = /cli\.cjs' (\w+) '(.+)'$/.exec(command);
  if (swap && !command.includes("&&")) return await f.engine[swap[1]](swap[2]);
  if (command === STOP) f.goDown();
  else if (command === START) {
    if (!f.running) f.restartHost();
  } else {
    const { status, stdout, stderr } = shell(f, command, options);
    // Moving files explains itself whether it worked, stopped or had been done before.
    if (command.includes("mv -n"))
      assert.match(stdout, status === 0 ? /^Done\. .* are in \// : /Nothing was overwritten/);
    else if (!options) assert.equal(status, 0, stderr);
  }
  return undefined;
}
// Sentences, without splitting inside a command.
const sentences = (advice) =>
  advice.match(/(?:`[^`]*`|\.(?! [A-Z])|[^`.])+/g).map((sentence) => sentence.trim());
const commandsIn = (text) => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
// Does only what the tool says, taking the first branch that fits, until the swap is closed.
// `twice` types every command a second time, as after a lost connection or from shell history.
async function followAdvice(f, advice, { twice = false } = {}) {
  const typed = [];
  while (advice) {
    assert.ok(typed.length < 12, `still going after:\n${typed.join("\n")}`);
    let taking = false,
      answer;
    for (const sentence of sentences(advice)) {
      const commands = commandsIn(sentence);
      if (sentence.startsWith("Then")) {
        if (!taking) continue;
      } else if (taking) break;
      else {
        const fact = FACTS.find(([pattern]) => pattern.test(sentence));
        taking = commands.length > 0 && (fact ? fact[1](f) : true);
        if (!taking) continue;
      }
      try {
        for (const command of commands) {
          typed.push(command);
          answer = await type(f, command);
          if (twice) answer = await type(f, command, {});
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
  assert.ok(["committed", "rolled-back"].includes(status), `${status} after:\n${typed.join("\n")}`);
  assert.equal(f.running, phase === "committed" ? TARGET : SOURCE);
  return typed;
}
// Every copy of the database under the fixture that still holds what the new release wrote.
const newDataKept = (f) =>
  fs
    .readdirSync(f.root, { recursive: true })
    .filter((name) => name.endsWith("statev2.sqlite"))
    .filter((name) => fs.readFileSync(path.join(f.root, name)).includes(`written-by-${TARGET}`));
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
    f.broken = { version: TARGET, writes: true };
    f.installByHand("target");
    f.restartHost();
  },
};
for (const [event, happen] of Object.entries(EVENTS))
  test(`after ${event}, the printed advice always ends with one server running`, async (t) => {
    for (const twice of [false, true])
      for (const launcher of [true, false])
        for (const [interruption, arrange] of [
          ...INTERRUPTIONS.map((each) => [each, interrupted]),
          ...ROLLBACK_INTERRUPTIONS.map((each) => [each, interruptedRollback]),
        ]) {
          if (!launcher && interruption.name.includes("install-runtime-state")) continue;
          const name = `${launcher ? "launcher" : "direct"}, ${interruption.name}${twice ? ", every command typed twice" : ""}`;
          await t.test(name, async (t) => {
            const f = await arrange(t, interruption, { launcher, leases: false });
            happen(f);
            const complete = fs.existsSync(path.join(f.plan.transactionDir, "backup/receipt.json"));
            if (f.broken?.writes && !complete) {
              // Nothing can go back without a backup. The new release has to be repaired.
              f.goDown();
              await assert.rejects(
                f.engine.rollback(f.planPath),
                /To keep what the new release wrote/,
              );
              f.broken = null;
            }
            const written = f.wrote(TARGET);
            await followAdvice(f, (await f.engine.status(f.planPath)).next, { twice });
            if (written) assert.notDeepEqual(newDataKept(f), []);
          });
        }
  });

// The new release wrote, went down and cannot come back; only the backup can bring a server up.
async function restorable(t, options = { launcher: true, leases: false }) {
  const f = await interrupted(t, at("after start ran"), options);
  f.write();
  f.broken = { version: TARGET };
  f.goDown();
  const refusal = await f.engine.rollback(f.planPath).catch((error) => error.message);
  const command = commandsIn(refusal).find((each) => each.includes("mv -n"));
  return { f, refusal, command, written: databaseHash(f) };
}
const keeps = (f, hash) =>
  newDataKept(f).some((name) => F.hashFile(path.join(f.root, name)) === hash);

test("putting the backup back can be cut short at any file and repeated without losing data", async (t) => {
  const whole = await restorable(t);
  assert.ok(whole.command, whole.refusal);
  const done = shell(whole.f, whole.command);
  assert.equal(done.status, 0, done.stderr);
  assert.ok(done.steps > 8, `${done.steps} steps`);
  for (const again of ["the same command", "only rollback", "a host restart"])
    for (let cutAt = 1; cutAt <= done.steps; cutAt++)
      await t.test(`cut at step ${cutAt} of ${done.steps}, then ${again}`, async (t) => {
        const { f, command, written } = await restorable(t);
        assert.notEqual(shell(f, command, { cutAt }).status, 0);
        if (again === "the same command") {
          const repeated = shell(f, command);
          if (cutAt > 1) assert.match(repeated.stdout, /Nothing was overwritten.*rollback/);
        }
        // The new release would come up on whatever is there.
        if (again === "a host restart") {
          const moving = fs
            .readdirSync(f.home)
            .some((name) => fs.existsSync(path.join(f.home, name, "replaced")));
          assert.equal(moving, cutAt > 3);
          f.broken = null;
          if (!moving) {
            // Its own files are all still there, so a new server that comes up is a finished swap.
            f.restartHost();
            assert.equal((await f.engine.reconcile(f.planPath)).status, "committed");
            assert.equal(f.running, TARGET);
            assert.ok(newDataKept(f).includes(path.join("home", "userdata", "statev2.sqlite")));
            return;
          }
          try {
            f.restartHost();
          } catch {
            f.goDown();
          }
          f.broken = { version: TARGET };
          if (f.running) await assert.rejects(f.engine.reconcile(f.planPath).then(refusedOr), /./);
          f.goDown();
        }
        await followAdvice(
          f,
          await f.engine
            .rollback(f.planPath)
            .then(refusedOr)
            .catch((error) => error.message),
        );
        assert.ok(keeps(f, written), "the new release's database is gone");
        assert.equal(f.running, SOURCE);
      });
});
// Turns a result that still asks for something into the refusal it is.
function refusedOr(result) {
  if (result.next) throw new Error(result.next);
  return "";
}

test("a full disk while putting the backup back loses nothing, and the next attempt works", async (t) => {
  const { f, command, written } = await restorable(t);
  const failed = shell(f, command, { full: true });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout, /Nothing was overwritten or deleted/);
  assert.equal(databaseHash(f), written);
  assert.notEqual(shell(f, command).status, 0);
  assert.equal(databaseHash(f), written);
  await followAdvice(f, await f.engine.rollback(f.planPath).catch((error) => error.message));
  assert.ok(keeps(f, written));
});

test("the restore command is printed only when its copy fits, and otherwise says what is missing", async (t) => {
  const { f, command } = await restorable(t);
  shell(f, command, { full: true });
  const statfs = fs.statfsSync;
  t.after(() => {
    fs.statfsSync = statfs;
  });
  fs.statfsSync = () => ({ bavail: 1024n, bsize: 4096n });
  const refusal = await f.engine.rollback(f.planPath).catch((error) => error.message);
  assert.doesNotMatch(refusal, /mv -n/);
  assert.match(refusal, /needs \d+ MiB on \/.*home.*, which has 4 free\./);
  // What an earlier attempt copied is the first thing to go, never what it set aside.
  assert.match(refusal, /`rm -r '.*-restore-\d+\/copy'`/);
});

test("the restore command does nothing while the server runs or is about to be restarted", async (t) => {
  const { f, command, written } = await restorable(t);
  const files = () => fs.readdirSync(f.home, { recursive: true }).toSorted();
  const before = files();
  for (const state of ["active", "activating", "deactivating", "reloading", ""]) {
    const refused = shell(f, command, { state });
    assert.notEqual(refused.status, 0, state);
    assert.match(refused.stdout, /Nothing was overwritten/);
    assert.deepEqual(files(), before, state);
  }
  assert.equal(databaseHash(f), written);
  assert.equal(shell(f, command, { state: "failed" }).status, 0);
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

test("a database the plan does not list is named with the command that sets it aside", async (t) => {
  for (const twice of [false, true]) {
    const f = await interrupted(t, at("after start ran"), { launcher: true, leases: false });
    for (const name of ["new-feature.sqlite", "new-feature.sqlite-wal"])
      fs.writeFileSync(path.join(f.userdata, name), "new data");
    f.broken = { version: TARGET };
    f.goDown();
    const refusal = await f.engine.rollback(f.planPath).catch((error) => error.message);
    assert.match(refusal, /userdata\/new-feature\.sqlite, userdata\/new-feature\.sqlite-wal/);
    const command = commandsIn(refusal).find((each) => each.includes("mv -n"));
    assert.equal(shell(f, command).status, 0);
    if (twice) assert.match(shell(f, command).stdout, /Nothing was overwritten/);
    assert.equal((await f.engine.rollback(f.planPath)).status, "rolled-back");
    const kept = fs
      .readdirSync(f.home, { recursive: true })
      .filter((name) => /new-feature/.test(name));
    assert.equal(kept.length, 2);
  }
  // Before anything stopped, the running server still needs the file; the plan is what is wrong.
  const f = fixture(t, { leases: false });
  fs.writeFileSync(path.join(f.userdata, "new-feature.sqlite"), "in use");
  await assert.rejects(f.engine.apply(f.planPath), (error) => {
    assert.match(error.message, /userdata\/new-feature\.sqlite.*stateFiles.*Nothing was stopped/);
    assert.doesNotMatch(error.message, /mv /);
    return true;
  });
});

for (const [damage, spoil] of [
  ["missing", (file) => fs.rmSync(file)],
  ["damaged", (file) => fs.truncateSync(file, 40)],
])
  test(`a ${damage} journal is described by the owner file, and the server still comes back`, async (t) => {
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

test("a version file neither release wrote is not taken for untouched data", async (t) => {
  const f = await interrupted(t, at("before start ran"));
  fs.writeFileSync(
    path.join(f.home, "runtime/service-state.json"),
    JSON.stringify({ protocol: 4, activeVersion: "7.8.9" }),
  );
  await assert.rejects(f.engine.rollback(f.planPath), /untouched, so nothing was started/);
  assert.equal(F.hashFile(f.plan.service.configPath), f.plan.target.config.sha256);
  assert.equal(starts(f), 0);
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
    const f = await interrupted(t, at(name));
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
  const f = fixture(t);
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
  const f = fixture(t);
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
  const f = fixture(t);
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
  { skip: process.platform !== "linux" },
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
      if (String(to).endsWith("/backup/userdata/statev2.sqlite"))
        opened = spawn("/bin/sh", ["-c", 'exec 3>>"$0"', from], { stdio: "ignore" });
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
  { skip: process.platform !== "linux" || process.getuid() === 0 },
  async (t) => {
    const f = fixture(t);
    // The kernel hides the descriptors of a program its own user cannot read.
    const program = path.join(f.root, "hidden-sleep");
    fs.copyFileSync("/usr/bin/sleep", program);
    fs.chmodSync(program, 0o111);
    const child = spawn(program, ["30"], { stdio: "ignore" });
    t.after(() => child.kill("SIGKILL"));
    await new Promise((resolve) => child.once("spawn", resolve));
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
  const f = fixture(t);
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
  const f = fixture(t);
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
  const f = fixture(t);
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
  const f = fixture(t);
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
  const f = fixture(t);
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

module.exports = { fixture };
