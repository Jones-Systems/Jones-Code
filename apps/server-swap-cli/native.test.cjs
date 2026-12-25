"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
const { spawn } = childProcess;
const http = require("node:http");
const F = require("./files.cjs");
const {
  serviceAdapter,
  databaseOf,
  inventory,
  everyFile,
  holdState,
  writerProofReady,
  byHand,
  validateSystemdConfig,
  systemdWords,
  resolveServiceUser,
  proveDarwinImage,
  runtimeIdentity,
} = require("./native.cjs");
const { quote } = require("./transport.cjs");
const { readHostProcess } = require("./host-process.mjs");

const p = {
  uid: 1000,
  home: "/home/operator/.t3",
  service: {
    manager: "systemd-user",
    name: "t3code.service",
    configPath: "/home/operator/.config/systemd/user/t3code.service",
    dropIns: [],
  },
};
const release = { argv: ["/opt/runtime/t3", "--no-browser"] };
const contents =
  "[Service]\nExecStart=/opt/runtime/t3 --no-browser\nEnvironment=T3CODE_HOME=/home/operator/.t3\nKillMode=control-group\n";
const properties =
  "LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\nControlPID=0\nControlGroup=/user.slice/t3code.service\nFragmentPath=/home/operator/.config/systemd/user/t3code.service\nDropInPaths=\nNeedDaemonReload=no\nKillMode=control-group\n";

test("service config binds exact argv and home without executable hooks", () => {
  assert.doesNotThrow(() => validateSystemdConfig(contents, p, release));
  assert.throws(
    () => validateSystemdConfig(contents + "ExecStartPre=/bin/true\n", p, release),
    /Unsupported/,
  );
  assert.throws(() => validateSystemdConfig(contents.replace(".t3", ".other"), p, release), /home/);
  assert.throws(
    () => validateSystemdConfig(contents.replace("control-group", "process"), p, release),
    /complete process group/,
  );
  assert.deepEqual(systemdWords('"/opt/a b/t3" "argument value"'), [
    "/opt/a b/t3",
    "argument value",
  ]);
});

test("unaccounted drop-ins and manager lookup failure never prove service stopped", async () => {
  const unknown = serviceAdapter(p, async () => {
    throw new Error("manager unavailable");
  });
  await assert.rejects(unknown.observe(), /unavailable/);
  const drift = serviceAdapter(p, async () => ({
    stdout: properties.replace("DropInPaths=", "DropInPaths=/tmp/override.conf"),
    code: 0,
  }));
  await assert.rejects(drift.observe(), /unaccounted drop-ins/);
});

test("native manager mutation uses fixed commands and explicit elevation only", async () => {
  const commands = [];
  const run = async (file, args) => {
    commands.push([file, args]);
    return { stdout: properties, code: 0 };
  };
  const service = serviceAdapter(p, run);
  assert.equal((await service.observe()).stopped, true);
  await service.stop();
  await service.reload();
  await service.start();
  assert.deepEqual(commands.slice(1), [
    ["/usr/bin/systemctl", ["--user", "stop", "t3code.service"]],
    ["/usr/bin/systemctl", ["--user", "daemon-reload"]],
    ["/usr/bin/systemctl", ["--user", "start", "t3code.service"]],
  ]);
  const elevated = serviceAdapter(
    {
      ...p,
      service: { ...p.service, manager: "systemd-system", elevation: "sudo-noninteractive" },
    },
    run,
  );
  await elevated.stop();
  assert.deepEqual(commands.at(-1), [
    "/usr/bin/sudo",
    ["-n", "/usr/bin/systemctl", "stop", "t3code.service"],
  ]);
});

test("an interrupted elevated config install can be repeated", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "server-swap-elevated-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (name, value) => {
    fs.writeFileSync(path.join(root, name), value);
    return { path: path.join(root, name), sha256: F.hashFile(path.join(root, name)) };
  };
  const live = file("live.service", "old");
  const next = file("next.service", "new");
  // What sudo would own, without sudo.
  const lstat = fs.lstatSync;
  t.after(() => {
    fs.lstatSync = lstat;
  });
  fs.lstatSync = (name) => {
    const stat = lstat(name);
    if (String(name).startsWith(live.path)) stat.uid = 0;
    return stat;
  };
  const service = serviceAdapter(
    {
      ...p,
      id: "fixture",
      service: {
        ...p.service,
        manager: "systemd-system",
        elevation: "sudo-noninteractive",
        configPath: live.path,
      },
    },
    async (_file, args) => {
      if (args[1] === "/usr/bin/install") fs.copyFileSync(args.at(-2), args.at(-1));
      else fs.renameSync(args.at(-2), args.at(-1));
    },
  );
  file("live.service.server-swap-fixture", "ne");
  await service.installConfig(next);
  assert.equal(fs.readFileSync(live.path, "utf8"), "new");
});

const linuxOnly = { skip: readHostProcess().platform !== "linux" || process.getuid() === 0 };
function stateFixture(t) {
  // The name would break out of a careless script or shell command.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "server-swap-it's $(id) ")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const userdata = path.join(home, "userdata");
  fs.mkdirSync(userdata, { recursive: true });
  const database = path.join(userdata, "statev2.sqlite");
  fs.writeFileSync(path.join(userdata, "environment-id"), "fixture\n");
  fs.writeFileSync(database, "database");
  const plan = {
    platform: "linux",
    uid: process.getuid(),
    home,
    stateFiles: ["userdata/environment-id", "userdata/statev2.sqlite", "userdata/settings.json"],
  };
  // Resolves once the other process has the database open for writing.
  async function writer(program) {
    const child = spawn(program, ["-c", 'exec 3>>"$0"; echo open; read -r line', database]);
    t.after(() => child.kill("SIGKILL"));
    await new Promise((resolve) => child.stdout.once("data", resolve));
    return () =>
      new Promise((resolve) => {
        child.once("close", resolve);
        child.kill("SIGKILL");
      });
  }
  return { root, userdata, database, plan, writer, hold: () => holdState(plan, inventory(plan)) };
}

test("an open writer is refused whether or not this account can see it", linuxOnly, async (t) => {
  const f = stateFixture(t);
  const close = await f.writer("/bin/sh");
  await assert.rejects(f.hold(), /writer is active.*u or w/);
  await close();
  // The kernel hides the descriptors of a program its own user cannot read.
  const program = path.join(f.root, "hidden");
  fs.copyFileSync("/bin/sh", program);
  fs.chmodSync(program, 0o111);
  const closeHidden = await f.writer(program);
  await assert.rejects(f.hold(), (error) => {
    assert.ok(error.message.includes(`\`sudo lsof ${quote(f.database)}\``));
    return true;
  });
  await closeHidden();
  await (await f.hold()).release();
});

test(
  "held state tolerates readers and reports any writer that came meanwhile",
  linuxOnly,
  async (t) => {
    const f = stateFixture(t);
    const held = await f.hold();
    assert.equal(fs.readFileSync(f.database, "utf8"), "database");
    await held.release();
    const real = childProcess.spawn;
    t.after(() => {
      childProcess.spawn = real;
    });
    let helper;
    childProcess.spawn = (...args) => (helper = real(...args));
    const broken = await f.hold();
    fs.closeSync(fs.openSync(f.database, "a"));
    await assert.rejects(broken.release(), /opened a state file for writing/);
    // Ended by the signal itself. A handler can miss it and freeze the writer for 45 seconds.
    assert.equal(os.constants.signals[helper.signalCode], os.constants.signals.SIGIO);
    // Released state is free at once, so the server that starts next never waits for this tool. A
    // writer that will not wait is refused while a lease is there.
    const write = () => fs.openSync(f.database, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    const interrupted = await f.hold();
    assert.throws(write, /EAGAIN/);
    await assert.rejects(interrupted.release(), /opened a state file for writing/);
    await (await f.hold()).release();
    fs.closeSync(write());
  },
);

test(
  "a host where leases cannot work is refused by name before the service would stop",
  linuxOnly,
  async (t) => {
    const f = stateFixture(t);
    await writerProofReady(f.plan);
    const real = childProcess.spawn;
    t.after(() => {
      childProcess.spawn = real;
    });
    const answer = (script) => () => spawn("/bin/sh", ["-c", script]);
    for (const [stub, reason] of [
      [() => spawn("/nonexistent/perl"), /ENOENT.*`sudo apt install --reinstall perl-base`/],
      [
        answer("echo '0 22 Invalid argument'"),
        /Invalid argument.*`sudo sysctl fs\.leases-enable=1`/,
      ],
      [answer("echo held; read -r line; echo kept"), /an open writer went unnoticed/],
      [answer("exit 1"), /could not hold the state files/],
    ]) {
      childProcess.spawn = stub;
      // After the stop the same cause needs the same remedy.
      if (!String(reason).includes("unnoticed"))
        await assert.rejects(f.hold(), /`sudo apt install --reinstall perl-base`/);
      await assert.rejects(writerProofReady(f.plan), (error) => {
        assert.match(error.message, reason);
        assert.ok(error.message.startsWith(`File leases do not work in ${f.userdata}`));
        return true;
      });
    }
    assert.deepEqual(fs.readdirSync(f.userdata).sort(), ["environment-id", "statev2.sqlite"]);
  },
);

test(
  "a release the plan has no digests for still has to run from its own place and answer",
  { skip: linuxOnly.skip || !fs.existsSync("/usr/bin/lsof") },
  async (t) => {
    const { plan } = stateFixture(t);
    const answer = { environmentId: "fixture", serverVersion: "9.9.9" };
    // This process plays the server that updated itself.
    const server = http.createServer((_, response) => response.end(JSON.stringify(answer)));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const { port } = server.address();
    Object.assign(plan, { environmentId: "fixture", descriptorUrl: `http://127.0.0.1:${port}/` });
    fs.writeFileSync(
      path.join(plan.home, "userdata/server-runtime.json"),
      JSON.stringify({ pid: process.pid, port }),
    );
    const service = {
      observe: async () => ({ active: true, pid: process.pid, reloadNeeded: false }),
    };
    const executable = { path: fs.readlinkSync("/proc/self/exe") };
    const updated = { version: "9.9.9", executable, payload: undefined };
    const identity = await runtimeIdentity(plan, updated, service);
    assert.equal(identity.serverVersion, "9.9.9");
    assert.equal(identity.executableSha256, F.hashFile(executable.path));
    const elsewhere = { ...updated, executable: { path: "/opt/versions/9.9.9/t3" } };
    await assert.rejects(runtimeIdentity(plan, elsewhere, service), /executable path/);
    answer.serverVersion = "4.5.6";
    await assert.rejects(runtimeIdentity(plan, updated, service), /exact version mismatch/);
  },
);

test("every file SQLite keeps beside a database counts as part of it", (t) => {
  const f = stateFixture(t);
  fs.mkdirSync(path.join(f.plan.home, "other"));
  f.plan.stateFiles.push("other/extra.db");
  const add = (name) => fs.writeFileSync(path.join(f.plan.home, name), "data");
  add("other/extra.db");
  add("userdata/notes.txt-wal");
  assert.equal(inventory(f.plan).length, 4);
  // Named by no plan, but holding part of a database that one names.
  for (const name of ["userdata/statev2.sqlite-journal", "other/extra.db-wal"]) {
    add(name);
    assert.throws(
      () => inventory(f.plan),
      (error) => error.unlisted.length === 1 && error.message.includes(name),
    );
    assert.ok(everyFile(f.plan).some((file) => file.name === name));
    fs.rmSync(path.join(f.plan.home, name));
  }
  assert.ok(!everyFile(f.plan).some((file) => file.name === F.IDENTITY));
  assert.equal(databaseOf("userdata/statev2.sqlite-journal"), "userdata/statev2.sqlite");
  assert.equal(databaseOf("userdata/notes.txt-wal"), "userdata/notes.txt-wal");
});

test("the way back clears the manager's failure count, and by-hand commands match the manager", async () => {
  const commands = [];
  const service = serviceAdapter(p, async (file, args) => {
    commands.push(args.slice(1));
    if (args.includes("reset-failed")) throw new Error("nothing to reset");
    return { stdout: "", code: 0 };
  });
  await service.start({ resetFailures: true });
  assert.deepEqual(commands, [
    ["reset-failed", "t3code.service"],
    ["start", "t3code.service"],
  ]);
  const by = (service, verb) => byHand({ service: { ...p.service, ...service } }, verb);
  assert.equal(by({}, "stop"), "systemctl --user stop t3code.service");
  assert.equal(
    by({ manager: "systemd-system" }, "start"),
    "sudo systemctl daemon-reload; sudo systemctl reset-failed t3code.service; sudo systemctl start t3code.service",
  );
  const launchd = { manager: "launchd", domain: "gui/501", configPath: "/a b/t3.plist" };
  assert.equal(by(launchd, "start"), "launchctl bootstrap gui/501 '/a b/t3.plist'");
  assert.equal(by(launchd, "stop"), "launchctl bootout gui/501/t3code.service");
});

test("launchd bootout readback distinguishes absent service from manager failure", async () => {
  const plan = {
    ...p,
    service: {
      manager: "launchd",
      name: "com.example.t3",
      domain: "gui/1000",
      configPath: "/tmp/service.plist",
      dropIns: [],
    },
  };
  const absent = serviceAdapter(plan, async () => ({
    code: 113,
    stdout: "",
    stderr: 'Could not find service "com.example.t3" in domain',
  }));
  assert.equal((await absent.observe()).stopped, true);
  const unknown = serviceAdapter(plan, async () => ({
    code: 113,
    stdout: "",
    stderr: "Could not access domain",
  }));
  await assert.rejects(unknown.observe(), /unknown/);
});

test("ExecStart reset and environment replacement follow ordered systemd override semantics", () => {
  const original = contents
    .replace("/opt/runtime/t3", "/opt/old/t3")
    .replace("/home/operator/.t3", "/old/home");
  const override =
    "[Service]\nExecStart=\nExecStart=/opt/runtime/t3 --no-browser\nEnvironment=T3CODE_HOME=/home/operator/.t3\n";
  assert.doesNotThrow(() => validateSystemdConfig(original + override, p, release));
  assert.throws(
    () => validateSystemdConfig(original + override.replace("ExecStart=\n", ""), p, release),
    /Exactly one ExecStart/,
  );
  assert.throws(
    () =>
      validateSystemdConfig(
        contents + "[Service]\nEnvironment=\nEnvironment=OTHER=value\n",
        p,
        release,
      ),
    /home/,
  );
});

test("named service User must resolve to the exact requested uid", async () => {
  const calls = [];
  await resolveServiceUser("fixture-operator", 1000, async (file, args) => {
    calls.push([file, args]);
    return { stdout: "1000\n" };
  });
  assert.deepEqual(calls, [["/usr/bin/id", ["-u", "fixture-operator"]]]);
  await assert.rejects(
    resolveServiceUser("fixture-operator", 1000, async () => ({ stdout: "1001\n" })),
    /different uid/,
  );
  await assert.rejects(resolveServiceUser("-u", 1000), /Invalid named/);
});

test("Darwin mapped executable proof rejects a replaced inode even when the pathname matches", () => {
  const expected = { path: "/opt/t3", inode: 123n, device: 16777234n };
  const output =
    "p42\nftxt\nD0x1000012\ni123\nn/opt/t3\nftxt\nD0x1000012\ni456\nn/opt/library.dylib\n";
  assert.doesNotThrow(() => proveDarwinImage(output, expected));
  assert.throws(
    () => proveDarwinImage(output.replace("i123\n", "i999\n"), expected),
    /inode\/device/,
  );
  assert.throws(
    () => proveDarwinImage(output.replace("D0x1000012", "D0x1000013"), expected),
    /inode\/device/,
  );
});
