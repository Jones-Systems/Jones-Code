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
const label = "Jones Code simulator boot " + randomUUID().slice(0, 8);

let gate;
let job;
let bootSeen = false;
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
  const started = { child, log, code: undefined };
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

/** Whether our boot is still in line; undefined when the gate does not say. */
const isQueued = async () => {
  const status = await readJson(gate, ["status", "--json"]);
  if (status?.waiting?.some((entry) => entry.label === label)) return true;
  return status?.running?.label === label ? false : undefined;
};
const withdraw = async () => {
  job.child.kill("SIGTERM");
  await Promise.race([job.ended, sleep(5000)]);
};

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
  if (!job || job.code !== undefined || bootSeen) process.exit(1);
  job.child.kill("SIGTERM");
  void Promise.race([job.ended, sleep(900)]).then(() => process.exit(1));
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
      if (!bootSeen && job && code === undefined && (await isQueued())) await withdraw();
      bootSeen = true;
      if (state === "Booted") return finish({ outcome: "booted" });
    } else if (bootSeen && state === "Shutdown") {
      return finish({
        outcome: "failed",
        detail: "The simulator turned off while it was starting.",
      });
    } else if (job && code !== undefined) {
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
      if (!bootSeen && job && job.code === undefined && (await isQueued()) !== false) {
        await withdraw();
        const reason = notStarted();
        if (reason) return waiting(simulators, "the build queue did not answer in time");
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
