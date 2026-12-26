// Boots one iOS simulator through this Mac's `build-gate`, whose docs/build-gate.md in
// Jones-Systems/host-tooling owns when a boot may start. It returns as soon as the simulator is
// booted and leaves the gate holding its slot. The last line of output is the outcome.
const { execFile, spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const [udid, waitSeconds, giveUpMs] = process.argv.slice(1);
const giveUpAt = Date.now() + Number(giveUpMs);
const POLL_MS = 2000;
const COMMAND_TIMEOUT_MS = 10000;
const label = "Jones Code simulator boot " + randomUUID();

let gate;
let job;
let bootSeen = false;
let withdrawn = false;
let cancelled = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const read = (command, args) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
const readJson = async (command, args) => {
  try {
    return JSON.parse(await read(command, args));
  } catch {
    return undefined;
  }
};

const findGate = () => {
  const directories = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  return [...directories, path.join(os.homedir(), ".local", "bin")]
    .map((directory) => path.join(directory, "build-gate"))
    .find((file) => {
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    });
};

/** The iOS simulators on this Mac, or undefined when they cannot be listed. */
const listSimulators = async () => {
  const listed = await readJson("xcrun", ["simctl", "list", "devices", "-j"]);
  if (!listed || !listed.devices) return undefined;
  return Object.entries(listed.devices).flatMap(([runtime, devices]) =>
    runtime.includes(".iOS-") ? devices : [],
  );
};
const stateIn = (simulators) =>
  simulators?.find((simulator) => simulator.udid.toUpperCase() === udid.toUpperCase())?.state;

const startJob = () => {
  // An unlinked file, not a pipe: the gate outlives this script and must not lose its output.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "t3-simulator-boot-"));
  const file = path.join(directory, "log");
  const log = fs.openSync(file, "w+", 0o600);
  fs.rmSync(directory, { recursive: true, force: true });
  const child = spawn(
    gate,
    ["sim-boot", "--wait-timeout", waitSeconds, "--label", label, udid],
    // Its own process group, so ending this script does not end a boot that is under way.
    { detached: true, stdio: ["ignore", log, log] },
  );
  child.unref();
  const started = { log, code: undefined };
  started.ended = new Promise((resolve) => {
    const end = (code) => {
      started.code ??= code;
      resolve();
    };
    child.once("error", () => end(127));
    child.once("exit", (code) => end(code ?? 1));
  });
  return started;
};
const output = () => {
  const buffer = Buffer.alloc(64 * 1024);
  const { size } = fs.fstatSync(job.log);
  const length = fs.readSync(job.log, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
  return buffer.toString("utf8", 0, length).trim();
};
const notStarted = () => /^build-gate: not started: (.*)$/m.exec(output())?.[1];

// build-gate's cancel command also stops running jobs. Use the same lock and in-place
// ticket transition as Store.start/Store.cancel in host-tooling's build_gate/state.py.
// A missing or incompatible queue is left alone, and the gate's wait timeout still applies.
const withdrawSource = `
import fcntl, json, os, pwd, stat, sys, time
from pathlib import Path

label = sys.argv[1]
root = Path(pwd.getpwuid(os.getuid()).pw_dir) / ".local/state/host-tooling/build-gate"

def open_private(path):
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    file = os.fdopen(fd, "r+b", buffering=0)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        file.close()
        raise PermissionError(path)
    return file

def withdraw():
    for directory in (root, root / "tickets"):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError(directory)
    with open_private(root / "queue.lock") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for path in sorted((root / "tickets").glob("*.json")):
            if not path.stem.isascii() or not path.stem.isdecimal():
                continue
            try:
                ticket = open_private(path)
            except OSError:
                continue
            with ticket:
                try:
                    record = json.load(ticket)
                except (OSError, ValueError, RecursionError):
                    continue
                if not isinstance(record, dict) or record.get("label") != label or record.get("kind") != "simulator":
                    continue
                if record.get("state") != "waiting":
                    return False
                record["state"] = "cancelled"
                data = json.dumps(record).encode()
                os.pwrite(ticket.fileno(), data, 0)
                ticket.truncate(len(data))
                return True

# The gate may still be starting up when the caller disappears.
deadline = time.monotonic() + 2
while time.monotonic() < deadline:
    try:
        result = withdraw()
        if result is not None:
            sys.exit(0 if result else 1)
    except (FileNotFoundError, BlockingIOError):
        pass
    time.sleep(0.05)
sys.exit(1)
`;
const withdraw = () =>
  (job.withdrawal ??= new Promise((resolve) => {
    // Allow cleanup to finish even if the caller's supervisor ends this wrapper.
    const child = spawn("python3", ["-I", "-B", "-c", withdrawSource, label], {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
    child.unref();
  }));

const finish = (outcome) => {
  process.stdout.write("\n" + JSON.stringify(outcome) + "\n", () => process.exit(0));
};
const waiting = (simulators, reason) =>
  finish({
    outcome: "waiting",
    reason,
    ...(simulators
      ? {
          booted: simulators
            .filter((simulator) => simulator.state === "Booted")
            .map((simulator) => ({ id: simulator.udid, name: simulator.name })),
        }
      : {}),
  });

// The caller went away. Take a boot that is still in line with it; one that has begun goes on.
const cancel = () => {
  if (cancelled) return;
  cancelled = true;
  if (!job || job.code !== undefined) process.exit(1);
  void withdraw().then(() => process.exit(1));
};
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, cancel);
// SSH sends no signal when its client disconnects and neither does a server that died, but
// both close our output. A write each second notices that.
process.stdout.on("error", cancel);
setInterval(() => process.stdout.write("\n"), 1000);

const main = async () => {
  gate = process.env.BUILD_GATE === "off" ? undefined : findGate();
  if (!gate || (await read(gate, ["mode"]))?.trim() === "off") {
    return finish({ outcome: "ungated" });
  }
  while (!cancelled) {
    // Read before the listing, so a boot that ends in between is judged on the next round.
    const code = job?.code;
    const simulators = await listSimulators();
    const state = stateIn(simulators);
    if (cancelled) return;
    if (state === "Booting" || state === "Booted") {
      // Another caller may be starting it, and then our own place in line is no longer needed.
      if (!bootSeen && job && code === undefined) withdrawn = await withdraw();
      bootSeen = true;
      if (state === "Booted") return finish({ outcome: "booted" });
    } else if (bootSeen && state === "Shutdown") {
      return finish({
        outcome: "failed",
        detail: "The simulator turned off while it was starting.",
      });
    } else if (job && code !== undefined && !(bootSeen && (withdrawn || code === 75))) {
      // Once another caller's boot was seen, a ticket that never started says nothing about it.
      if (code === 0 && !simulators) return finish({ outcome: "booted" });
      if (code === 75) return waiting(simulators, notStarted() ?? "no room in time");
      return finish({
        outcome: notStarted() || code === 126 || code === 127 ? "refused" : "failed",
        code,
        detail: output().slice(-1500),
      });
    } else if (!job && !bootSeen) {
      job = startJob();
    }
    if (Date.now() >= giveUpAt) {
      if (!bootSeen && job && (job.code === 75 || (job.code === undefined && (await withdraw())))) {
        return waiting(simulators, "the build queue did not answer in time");
      }
      return finish({ outcome: "starting" });
    }
    await Promise.race([sleep(POLL_MS), ...(job && job.code === undefined ? [job.ended] : [])]);
  }
};
main().catch((error) => {
  console.error(error);
  cancel();
});
