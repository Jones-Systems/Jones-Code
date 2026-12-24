// oxlint-disable effecttsgo/node-builtin-import -- Runs the real launch script against real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  chromeMetadata,
  findInstalledChrome,
  installedChromeLaunch,
  watchdogScript,
} from "./installedChrome.ts";

const windows = HostProcess.Platform.defaultValue() === "win32";
const once = (emitter: NodeEvents.EventEmitter, event: string) =>
  new Promise<ReadonlyArray<unknown>>((resolve) => {
    emitter.once(event, (...args: ReadonlyArray<unknown>) => resolve(args));
  });

let directory: string;
beforeEach(async () => {
  directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "installed-chrome-"));
});
afterEach(() => NodeFSP.rm(directory, { recursive: true, force: true }));

describe("installed Chrome", () => {
  it("keeps the automation masking and drops only what the headless shell needs", () => {
    const launch = installedChromeLaunch(
      {
        args: [
          "--disable-gpu",
          "--disable-blink-features=AutomationControlled",
          "--user-agent=Mozilla/5.0 (Macintosh) Chrome/159.0.0.0 Safari/537.36",
        ],
        ignoreDefaultArgs: ["--enable-automation"],
        env: { HOME: "/home/me" },
      },
      { executable: "/chrome", version: "161.0.3.4" },
      "/state/crashes",
    );
    expect(launch).toEqual({
      args: [
        "--disable-blink-features=AutomationControlled",
        "--user-agent=Mozilla/5.0 (Macintosh) Chrome/161.0.0.0 Safari/537.36",
        "--disable-updater-scheduler",
      ],
      ignoreDefaultArgs: ["--enable-automation", "--enable-unsafe-swiftshader"],
      env: { HOME: "/home/me", BREAKPAD_DUMP_LOCATION: "/state/crashes" },
    });
  });

  it("restores the detailed hints in Chrome's own order", () => {
    const metadata = chromeMetadata(
      [
        { brand: "Google Chrome", version: "159" },
        { brand: "Not/A)Brand", version: "8" },
      ],
      "159.0.8154.113",
      { arch: "arm64", platformVersion: "27.2.1" },
    );
    expect(metadata.fullVersionList).toEqual([
      { brand: "Google Chrome", version: "159.0.8154.113" },
      { brand: "Not/A)Brand", version: "8.0.0.0" },
    ]);
    expect(metadata).toMatchObject({ architecture: "arm", platformVersion: "27.2.1" });
  });

  it.skipIf(windows)("finds Chrome with the version on disk, and only on macOS", async () => {
    const app = NodePath.join(directory, "Google Chrome.app");
    const executable = NodePath.join(app, "Contents", "MacOS", "Google Chrome");
    await NodeFSP.mkdir(NodePath.dirname(executable), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(app, "Contents", "Info.plist"),
      "<dict><key>CFBundleShortVersionString</key>\n\t<string>159.0.8154.113</string></dict>",
    );
    expect(await findInstalledChrome("darwin", [app])).toBeNull();
    await NodeFSP.writeFile(executable, "", { mode: 0o755 });
    expect(await findInstalledChrome("darwin", [app])).toEqual({
      executable,
      version: "159.0.8154.113",
    });
    expect(await findInstalledChrome("linux", [app])).toBeNull();
  });

  it.skipIf(windows)("ends Chrome when the server dies without closing it", async () => {
    const server = NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" });
    const script = NodePath.join(directory, "launch");
    // A stand-in whose path needs quoting, as "Google Chrome" does.
    const executable = NodePath.join(directory, "it's chrome");
    await NodeFSP.writeFile(executable, '#!/bin/sh\necho "$1"\nexec sleep 60\n', { mode: 0o755 });
    await NodeFSP.writeFile(script, watchdogScript(executable, server.pid!), { mode: 0o755 });
    const chrome = NodeChildProcess.spawn(script, ["--flag with space"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const [output] = await once(chrome.stdout, "data");
    expect(String(output)).toBe("--flag with space\n");
    expect(chrome.exitCode).toBeNull();
    // Resolves only if the watcher does not hold Chrome's output open.
    const closed = once(chrome, "close");
    server.kill("SIGKILL");
    expect(await closed).toEqual([null, "SIGTERM"]);
  });
});
