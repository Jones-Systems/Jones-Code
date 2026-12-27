// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Also runs in the standalone CLI bootstrap, before Effect and Playwright.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Unlike the headless shell, Chrome with isolated tabs outlives a server that is killed. The
 * watcher asks it to quit then. It holds none of Chrome's pipes, which would stall a normal close.
 */
export const installedWatchdog = (executable: string, serverPid: number) => `#!/bin/sh
chrome=$$
(
  while kill -0 ${serverPid} 2>/dev/null; do
    kill -0 "$chrome" 2>/dev/null || exit 0
    sleep 2
  done
  kill -TERM "$chrome" 2>/dev/null
) </dev/null >/dev/null 2>&1 3>&- 4>&- &
exec ${quote(executable)} "$@"
`;

export function managedWatchdog(
  executable: string,
  serverPid: number,
  profilesDir = "",
  launcher?: string,
) {
  const command = [process.execPath];
  if (!NodeSea.isSea()) {
    // Bundled Node and Electron relaunch the current CLI. Source tests run under Vitest.
    const bootstrap = import.meta.url.endsWith(".ts")
      ? NodeURL.fileURLToPath(import.meta.resolve("../../bin.ts"))
      : process.argv[1];
    if (!bootstrap || !NodePath.isAbsolute(bootstrap)) {
      throw new Error("Missing Chrome watchdog entry point.");
    }
    command.push(bootstrap);
  }
  command.push("__jones-chrome-watchdog", String(serverPid), executable, profilesDir);
  // The Mac launcher is single-use. Its server can die before Playwright returns
  // and runs release(), so unlink only this invocation's file as soon as it runs.
  const cleanup = launcher ? `/bin/rm -f ${quote(launcher)}\n` : "";
  return `#!/bin/sh
${cleanup}ELECTRON_RUN_AS_NODE=1 exec ${command.map(quote).join(" ")} "$@"
`;
}

const ownerDirectory = ".jones-chrome-owner";

// Only a dead local PID proves a stale reservation. A reused PID delays recovery,
// but never authorizes signalling another process.
export function deadLocalOwner(host: string, pid: number) {
  if (host !== NodeOS.hostname() || !Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647)
    return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

// Absent or empty means free. A nonempty directory is owned until its exact
// foreground process exits. Unrecognized reservations stay busy.
function reservation(folder: string) {
  const path = NodePath.join(folder, ownerDirectory);
  const info = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (!info) return { path, busy: false };
  if (!info.isDirectory()) return { path, busy: true };
  const entries = NodeFS.readdirSync(path);
  if (!entries.length) return { path, busy: false };
  const entry = entries[0]!;
  const match = entries.length === 1 && /^(.+)-(\d+)-([a-f0-9]{32})$/.exec(entry);
  return match && deadLocalOwner(match[1]!, Number(match[2]))
    ? { path, busy: false, stale: NodePath.join(path, entry) }
    : { path, busy: true };
}

export const chromeReserved = (folder: string) => reservation(folder).busy;

export function reserveChrome(folder: string, pid: number) {
  const { path, busy, stale } = reservation(folder);
  if (busy) throw new Error("Chrome profile already in use.");
  // Remove only the nonce we observed. Another contender can replace an empty
  // directory, but POSIX rename can never overwrite a populated reservation.
  if (stale) NodeFS.rmSync(stale, { force: true });
  const nonce = NodeCrypto.randomUUID().replaceAll("-", "");
  const entry = NodeOS.hostname() + "-" + pid + "-" + nonce;
  const candidate = path + "-" + nonce;
  NodeFS.mkdirSync(candidate, { mode: 0o700 });
  try {
    NodeFS.writeFileSync(NodePath.join(candidate, entry), "", { flag: "wx", mode: 0o600 });
    NodeFS.renameSync(candidate, path);
  } catch (error) {
    NodeFS.rmSync(NodePath.join(candidate, entry), { force: true });
    NodeFS.rmdirSync(candidate);
    throw error;
  }
  // A competing server may already have recovered this dead PID.
  return () => NodeFS.rmSync(NodePath.join(path, entry), { force: true });
}

/** The shell waits until its PID owns the directory, then exec preserves that PID.
 * Losing the server before admission closes stdin without starting Chrome. */
export function spawnChrome(
  executable: string,
  args: string[],
  folder: string | undefined,
  setup = false,
) {
  const pipe = args.includes("--remote-debugging-pipe");
  const output = setup ? "ignore" : "inherit";
  const child = NodeChildProcess.spawn(
    folder ? "/bin/sh" : executable,
    folder ? ["-c", 'read -r ready && exec "$@"', "chrome", executable, ...args] : args,
    {
      cwd: folder,
      detached: setup,
      stdio: [folder ? "pipe" : "ignore", output, output, ...(pipe ? [3, 4] : [])],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: undefined,
        ...(setup && folder
          ? { BREAKPAD_DUMP_LOCATION: NodePath.join(folder, "Crash Reports") }
          : {}),
      },
    },
  );
  if (folder && child.pid && child.stdin) {
    child.stdin.on("error", () => {});
    try {
      const release = reserveChrome(folder, child.pid);
      child.once("exit", () => {
        try {
          release();
        } catch {
          /* Reconciled by the next launch. */
        }
      });
      child.stdin.end("start\n");
    } catch (error) {
      child.stdin.end();
      throw error;
    }
  }
  return child;
}

// This command runs in the server's own executable. A SEA does not interpret -e.
// Parentage is kernel-maintained across PID reuse. Only signal our direct child.
export function runChromeWatchdog(argv: string[]) {
  const [parent, executable, root, ...args] = argv;
  // The archive smoke runs the exact launcher emitted inside the SEA, with a
  // stand-in for Chrome. Printing the script itself does not start a process.
  if (parent === "--print-launcher" && executable && root !== undefined) {
    process.stdout.write(
      root
        ? managedWatchdog(executable, process.ppid, root)
        : installedWatchdog(executable, process.ppid),
    );
    return;
  }
  if (!executable || process.ppid !== Number(parent)) {
    process.exitCode = 1;
    return;
  }
  const folder = root
    ? args.find((arg) => arg.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length)
    : undefined;
  if (
    root &&
    (!folder ||
      NodePath.dirname(folder) !== root ||
      !/^managed-[a-f0-9-]{36}$/.test(NodePath.basename(folder)))
  ) {
    process.exitCode = 1;
    return;
  }
  const chrome = spawnChrome(executable, args, folder);
  if (args.includes("--remote-debugging-pipe")) {
    NodeFS.closeSync(3);
    NodeFS.closeSync(4);
  }
  let grace: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (grace || chrome.exitCode !== null || chrome.signalCode !== null) return;
    chrome.kill("SIGTERM");
    grace = setTimeout(() => {
      if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill("SIGKILL");
    }, 2000);
  };
  const timer = setInterval(() => {
    if (process.ppid !== Number(parent)) stop();
  }, 500);
  process.on("SIGTERM", stop);
  const finish = (code: number | null) => {
    clearInterval(timer);
    clearTimeout(grace);
    process.off("SIGTERM", stop);
    process.exitCode = code ?? 1;
  };
  chrome.once("error", () => finish(1));
  chrome.once("exit", finish);
}
