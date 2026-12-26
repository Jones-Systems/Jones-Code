// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Runs the generated host script against real processes and an isolated home, outside Effect.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeVM from "node:vm";
import { DEVICE_HUB_VERSION } from "../../device/DeviceToolchain.ts";
import { remoteDeviceScript } from "../../device/sshDeviceScript.ts";
import {
  remoteServeSimIsolationSource,
  serveSimIsolation,
  simulatorSessionArgs,
} from "./serveSimIsolation.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

// Follows serve-sim's folder rule: a hub records its own PID per device, and a listing signals
// every other recorded PID, as it does once that device is no longer booted.
const HUB = `import fs from 'node:fs'; import http from 'node:http'; import os from 'node:os'; import path from 'node:path';
const folder = process.env.SERVE_SIM_STATE_DIR || path.join(os.tmpdir(), 'serve-sim');
fs.mkdirSync(folder, { recursive: true });
const device = path.basename(process.cwd());
fs.writeFileSync(path.join(folder, 'server-' + device + '.json'), JSON.stringify({ pid: process.pid }));
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
http.createServer((req, res) => {
  if (req.url === '/list') for (const name of fs.readdirSync(folder)) {
    const { pid } = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
    if (pid !== process.pid) process.kill(pid, 'SIGTERM');
  }
  res.end('ok');
}).listen(port, '127.0.0.1', () => console.log('token=fixture-' + process.pid));`;

let home: string;
const hubPids = new Set<number>();

const start = async (owner: string) => {
  const file = NodePath.join(home, `${owner}.cjs`);
  await NodeFSP.writeFile(file, remoteDeviceScript(owner, "start"));
  const record = NodePath.join(home, ".t3/device/hosts", owner, "hub.json");
  const readRecord = async (): Promise<{ readonly pid: number; readonly port: number }> =>
    JSON.parse(await NodeFSP.readFile(record, "utf8"));
  await exec(process.execPath, [file], {
    env: {
      HOME: home,
      TMPDIR: home,
      PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
      ANDROID_HOME: NodePath.join(home, "sdk"),
    },
  }).finally(async () => {
    const pid = (await readRecord().catch(() => null))?.pid;
    if (pid) hubPids.add(pid);
  });
  return readRecord();
};

beforeEach(async () => {
  home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-serve-sim-isolation-"));
  const root = NodePath.join(home, ".t3/device/tools", `expo-device-hub@${DEVICE_HUB_VERSION}`);
  const files: ReadonlyArray<readonly [string, string]> = [
    [NodePath.join(root, "node_modules/expo-device-hub/dist/server/cli.mjs"), HUB],
    [NodePath.join(root, ".install-complete"), DEVICE_HUB_VERSION],
    // Android is ready and iOS is not, on every test machine.
    [NodePath.join(home, "bin/xcodebuild"), "#!/bin/sh\nexit 1\n"],
    [NodePath.join(home, "sdk/platform-tools/adb"), "#!/bin/sh\nexit 0\n"],
    [NodePath.join(home, "sdk/emulator/emulator"), "#!/bin/sh\nexit 0\n"],
    [NodePath.join(home, "sdk/cmdline-tools/latest/bin/avdmanager"), "#!/bin/sh\nexit 0\n"],
  ];
  for (const [file, content] of files) {
    await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
    await NodeFSP.writeFile(file, content, { mode: 0o755 });
  }
});

afterEach(async () => {
  for (const pid of hubPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  hubPids.clear();
  await NodeFSP.rm(home, { recursive: true, force: true });
});

describe("serve-sim isolation", () => {
  it("keeps one server's device listing from stopping another server's hub", async () => {
    const first = await start("one");
    const second = await start("two");
    await fetch(`http://127.0.0.1:${second.port}/list`);
    // A signalled hub closes its port; a second request gives the signal time to land.
    await fetch(`http://127.0.0.1:${second.port}/readyz`);
    const answers = await fetch(`http://127.0.0.1:${first.port}/readyz`).then(
      (response) => response.ok,
      () => false,
    );
    expect(answers).toBe(true);
  });

  const remote = NodeVM.runInNewContext(
    `${remoteServeSimIsolationSource}; serveSimIsolation`,
  ) as typeof serveSimIsolation;

  it.each([
    ["unset", undefined, {}],
    ["invalid JSON", "{nope", {}],
    ["an array", "[1]", {}],
    ["null", "null", {}],
    ["a string", '"text"', {}],
    ["other options", '{"disableShare":true}', { disableShare: true }],
    ["clipboard on", '{"clipboard":true}', {}],
    ["clipboard off", '{"clipboard":false,"disableShare":true}', { disableShare: true }],
  ])("turns off clipboard injection with options that are %s", (_name, existing, kept) => {
    for (const isolate of [serveSimIsolation, remote]) {
      const env = isolate(existing, "/state/serve-sim");
      expect(env.SERVE_SIM_STATE_DIR).toBe("/state/serve-sim");
      expect(JSON.parse(env.EXPO_DEVICE_HUB_SERVE_SIM_OPTIONS)).toEqual({
        ...kept,
        clipboard: "unmanaged",
      });
    }
  });
});

// Exercise the actual child preload against the pinned session seams. No native
// addon or simulator is involved. Each child has its own hub state directory.
const SESSION = `
import fs from "node:fs";
import { join as Oq } from "node:path";
const B$ = () => process.env.SERVE_SIM_STATE_DIR;
const hingeFile = ($) => Oq(B$(),\`hinge-\${$.toUpperCase()}.json\`);
class y5 { constructor(id, options) { this.size = options.maxDimension; } }
export class Session {
  phase = "running";
  supportsHingeAngle = true;
  detachedHidSockets = new Set();
  overloadedHidSockets = new Set();
  activeTouches = new Map();
  activeMultiTouches = new Map();
  events = [];
  hid = { touch: phase => this.events.push(phase), multiTouch: phase => this.events.push("multi-" + phase) };
  constructor($) {
    this.udid=$; this.encoderSettings={maxDimension:0};
    this.capture=new y5($,this.encoderSettings);
  }
  async updateStreamSettings(patch) {
    if (patch.refuse) throw Error("refused");
    return Object.assign(this.encoderSettings,patch);
  }
  async hydrateHingeState() {
    if (this.hingeControlled || this.hingeRotated) return;
    const file = hingeFile(this.udid);
    if (fs.existsSync(file)) this.pose = JSON.parse(fs.readFileSync(file,"utf8"));
    this.changed?.(this.pose);
  }
  save(pose) { fs.writeFileSync(hingeFile(this.udid), JSON.stringify(pose)); }
  async input(J,type) {
    const K = {type};
    await this.hid.touch(K.type,0,0);
    this.activeTouches.set(J,()=>this.hid.touch("end",0,0));
  }
  async pinch(J,type) {
    const K = {type};
    await this.hid.multiTouch(K.type,0,0);
    this.activeMultiTouches.set(J,()=>this.hid.multiTouch("end",0,0));
  }
  detach(J) { return this.activeTouches.get(J)(); }
  endPinch(J) { return this.activeMultiTouches.get(J)(); }
  async close() { this.phase="stopped"; }
}`;

async function exerciseSession(scenario: string) {
  // The preload hooks specific call sites in this bundle. Recheck them on upgrades.
  expect(DEVICE_HUB_VERSION).toBe("0.26.1");
  const folder = NodePath.join(home, "expo-device-hub/vendor/serve-sim/dist");
  await NodeFSP.mkdir(folder, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(folder, "package.json"), '{"type":"module"}');
  await NodeFSP.writeFile(NodePath.join(folder, "middleware.js"), SESSION);
  const main = NodePath.join(home, "main.mjs");
  await NodeFSP.writeFile(
    main,
    `
import { Session } from "./expo-device-hub/vendor/serve-sim/dist/middleware.js";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
const other = () => JSON.parse(execFileSync(process.execPath,[...process.execArgv,process.argv[1],"second"],{
  env:{...process.env,SERVE_SIM_STATE_DIR:join(process.cwd(),"two")},encoding:"utf8",timeout:3000
}));
const id="BBBBBBBB-3333-4444-AAAA-987654321000";
const phone=new Session(id);
const socket={};
const second=process.argv[2]==="second";
const result=await (async()=>{ ${scenario} })();
await phone.close();
console.log(JSON.stringify(result));`,
  );
  const { stdout } = await exec(process.execPath, [...simulatorSessionArgs, main], {
    cwd: home,
    env: { HOME: home, USERPROFILE: home, SERVE_SIM_STATE_DIR: NodePath.join(home, "one") },
    timeout: 7000,
  });
  return JSON.parse(stdout);
}

it("keeps the lock through a gesture, rejects competing taps and releases on detach", async () => {
  const result = await exerciseSession(`
    if (second) {
      await phone.input(socket,"begin");
      await phone.input(socket,"move");
      await phone.detach(socket);
      return phone.events;
    }
    await phone.pinch(socket,"begin");
    const during=other();
    await phone.endPinch(socket);
    return [during,phone.events,other()];`);
  expect(result).toEqual([[], ["multi-begin", "multi-end"], ["begin", "move", "end"]]);
});

it("shares a saved pose across private hubs and refreshes a viewer already open", async () => {
  const result = await exerciseSession(`
    if(second){
      await phone.hydrateHingeState();
      phone.save({hingePose:"laptop",physicalOrientation:"landscape-left"});
      return phone.pose;
    }
    await phone.hydrateHingeState();
    phone.save({hingePose:"book",physicalOrientation:"portrait"});
    phone.hingeControlled=true;
    phone.hingeRotated=true;
    const next=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("pose not refreshed")),3000);
      phone.changed=pose=>{if(pose?.hingePose==="laptop"){clearTimeout(timer);resolve(pose);}};
    });
    return [other(),await next];`);
  expect(result).toEqual([
    { hingePose: "book", physicalOrientation: "portrait" },
    { hingePose: "laptop", physicalOrientation: "landscape-left" },
  ]);
});

it("restores only that simulator's last successful size before constructing its capture", async () => {
  const result = await exerciseSession(`
    await phone.updateStreamSettings({maxDimension:1280});
    await phone.updateStreamSettings({maxDimension:0,refuse:true}).catch(()=>{});
    await phone.close();
    const reopened = new Session(id.toLowerCase());
    const different = new Session("CCCCCCCC-3333-4444-AAAA-987654321000");
    await reopened.updateStreamSettings({maxDimension:0});
    await reopened.close();
    const full = new Session(id);
    await full.close();
    await different.close();
    return [phone.capture.size,reopened.capture.size,different.capture.size,full.capture.size];`);
  expect(result).toEqual([0, 1280, 0, 0]);
});
