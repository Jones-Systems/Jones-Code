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
import { remoteServeSimIsolationSource, serveSimIsolation } from "./serveSimIsolation.ts";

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
