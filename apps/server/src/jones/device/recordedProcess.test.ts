// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Runs the generated host script against real processes and an isolated home, outside Effect.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "../../device/DeviceToolchain.ts";
import { remoteDeviceScript } from "../../device/sshDeviceScript.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const OWNER = "one";
/** 2020, in the seconds `utimes` takes. */
const LONG_AGO = 1_577_836_800;

// Answers every health route, as another server's hub or daemon would, and takes the same arguments.
const SERVER = `import http from 'node:http';
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]);
http.createServer((_, res) => res.end('ok')).listen(port, '127.0.0.1', function () {
  console.log('token=fixture-' + process.pid + ' port=' + this.address().port + ';');
});`;
// Starts a daemon; its stop command signals whatever PID is recorded, so reaching it shows up.
const AGENT = `import fs from 'node:fs'; import path from 'node:path'; import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
const state = process.env.AGENT_DEVICE_STATE_DIR || args[args.indexOf('--state-dir') + 1];
const file = path.join(state, 'daemon.json');
if (args[0] === 'daemon') process.kill(JSON.parse(fs.readFileSync(file, 'utf8')).pid, 'SIGTERM');
else {
  const child = spawn(process.execPath, [path.join(path.dirname(process.argv[1]), 'daemon.mjs'), '--port', '0'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const port = await new Promise(resolve => child.stdout.once('data', data => resolve(Number(/port=(\\d+)/.exec(data)[1]))));
  fs.writeFileSync(file, JSON.stringify({ httpPort: port, pid: child.pid, token: 'own' }));
  process.exit(0);
}`;

let home: string;
let state: string;
let hubEntry: string;
let agentEntry: string;
const children: NodeChildProcess.ChildProcess[] = [];
/** Detached helpers the script started. A test may overwrite the record that names one. */
const helperPids = new Set<number>();

const readRecord = async (name: string) =>
  JSON.parse(await NodeFSP.readFile(NodePath.join(state, name), "utf8"));
const writeRecord = async (name: string, value: unknown, writtenAt?: number) => {
  const file = NodePath.join(state, name);
  await NodeFSP.writeFile(file, JSON.stringify(value));
  if (writtenAt) await NodeFSP.utimes(file, writtenAt, writtenAt);
};
/** Another process that answers on `port`; exits are visible through `exitCode`/`signalCode`. */
const spawnForeign = async (entry: string, port = 0) => {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [entry, "--port", String(port), "--host", "127.0.0.1"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  children.push(child);
  const line = await new Promise((resolve) => child.stdout.once("data", resolve));
  return { child, pid: child.pid!, port: Number(/port=(\d+)/.exec(String(line))![1]) };
};
const trackHelpers = async () => {
  for (const name of ["hub.json", "daemon.json"]) {
    const pid = (await readRecord(name).catch(() => null))?.pid;
    if (pid && !children.some((child) => child.pid === pid)) helperPids.add(pid);
  }
};
const invoke = async (mode: "start" | "agent-start" | "stop") => {
  const file = NodePath.join(home, `${mode}.cjs`);
  await NodeFSP.writeFile(file, remoteDeviceScript(OWNER, mode));
  const { stdout } = await exec(process.execPath, [file], {
    env: {
      HOME: home,
      PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
      ANDROID_HOME: NodePath.join(home, "sdk"),
    },
  }).finally(trackHelpers);
  return stdout ? JSON.parse(stdout) : null;
};
const exited = (child: NodeChildProcess.ChildProcess) =>
  new Promise((resolve) => child.once("exit", resolve));
/** Still serving, so nothing signalled it. */
const alive = async (foreign: { readonly child: NodeChildProcess.ChildProcess; port: number }) =>
  (await fetch(`http://127.0.0.1:${foreign.port}/readyz`).then(
    (response) => response.ok,
    () => false,
  )) && foreign.child.signalCode === null;

beforeEach(async () => {
  home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-recorded-process-"));
  state = NodePath.join(home, ".t3/device/hosts", OWNER);
  await NodeFSP.mkdir(state, { recursive: true });
  const install = async (name: string, version: string, entry: string, source: string) => {
    const root = NodePath.join(home, ".t3/device/tools", `${name}@${version}`);
    const file = NodePath.join(root, "node_modules", name, entry);
    await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
    await NodeFSP.writeFile(file, source);
    await NodeFSP.writeFile(NodePath.join(root, ".install-complete"), version);
    return file;
  };
  hubEntry = await install("expo-device-hub", DEVICE_HUB_VERSION, "dist/server/cli.mjs", SERVER);
  agentEntry = await install("agent-device", AGENT_DEVICE_VERSION, "bin/agent-device.mjs", AGENT);
  await NodeFSP.writeFile(NodePath.join(NodePath.dirname(agentEntry), "daemon.mjs"), SERVER);
  for (const tool of [
    "sdk/platform-tools/adb",
    "sdk/emulator/emulator",
    "sdk/cmdline-tools/latest/bin/avdmanager",
    "bin/xcodebuild",
  ]) {
    const file = NodePath.join(home, tool);
    await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
    // Android is ready and iOS is not, on every test machine.
    await NodeFSP.writeFile(file, `#!/bin/sh\nexit ${tool === "bin/xcodebuild" ? 1 : 0}\n`, {
      mode: 0o755,
    });
  }
});

afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const pid of helperPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  helperPids.clear();
  await NodeFSP.rm(home, { recursive: true, force: true });
});

describe("recorded device helpers", () => {
  const hubRecord = (pid: number, port: number) => ({
    owner: OWNER,
    pid,
    port,
    entryPath: hubEntry,
    platform: "android",
    emulatorExtraArgs: "",
    token: "stale-token",
  });

  it("neither reuses nor signals another program on the recorded hub PID and port", async () => {
    const other = NodePath.join(home, "other.mjs");
    await NodeFSP.writeFile(other, SERVER);
    const foreign = await spawnForeign(other);
    await writeRecord("hub.json", hubRecord(foreign.pid, foreign.port));

    const started = await invoke("start");
    expect(started.hubPort).not.toBe(foreign.port);
    expect(started.hubToken).toBe(`fixture-${(await readRecord("hub.json")).pid}`);
    expect(await alive(foreign)).toBe(true);
    // The hub this script did start is proved and reused.
    expect((await invoke("start")).hubPort).toBe(started.hubPort);
  });

  it("neither reuses nor signals a hub that took the recorded PID after the record", async () => {
    // Another server's hub shares the install, so only its later start tells it apart.
    const probe = await spawnForeign(hubEntry);
    const probeGone = exited(probe.child);
    probe.child.kill("SIGKILL");
    await probeGone;
    const foreign = await spawnForeign(hubEntry, probe.port);
    await writeRecord("hub.json", hubRecord(foreign.pid, foreign.port), LONG_AGO);

    expect((await invoke("start")).hubPort).not.toBe(foreign.port);
    expect(await alive(foreign)).toBe(true);

    await writeRecord("hub.json", hubRecord(foreign.pid, foreign.port), LONG_AGO);
    await invoke("stop");
    expect(await alive(foreign)).toBe(true);
  });

  it("neither reuses nor signals a daemon that took the recorded PID after the record", async () => {
    const foreign = await spawnForeign(NodePath.join(NodePath.dirname(agentEntry), "daemon.mjs"));
    await writeRecord("agent.json", { entryPath: agentEntry });
    await writeRecord(
      "daemon.json",
      { httpPort: foreign.port, pid: foreign.pid, token: "stale" },
      LONG_AGO,
    );

    const started = await invoke("agent-start");
    expect(started.daemonPort).not.toBe(foreign.port);
    expect(started.token).toBe("own");
    expect(await alive(foreign)).toBe(true);
    expect((await invoke("agent-start")).daemonPort).toBe(started.daemonPort);
  });

  it("does not reuse a daemon port whose recorded process runs something else", async () => {
    const other = NodePath.join(home, "other.mjs");
    await NodeFSP.writeFile(other, SERVER);
    const answering = await spawnForeign(other);
    // An exited daemon whose port another program now answers on.
    const former = await spawnForeign(other);
    const formerGone = exited(former.child);
    former.child.kill("SIGKILL");
    await formerGone;
    await writeRecord("agent.json", { entryPath: agentEntry });
    await writeRecord("daemon.json", { httpPort: answering.port, pid: former.pid, token: "stale" });

    const started = await invoke("agent-start");
    expect(started.daemonPort).not.toBe(answering.port);
    expect(started.token).toBe("own");
    expect(await alive(answering)).toBe(true);
  });
});
