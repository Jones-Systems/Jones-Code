// oxlint-disable effecttsgo/node-builtin-import -- Runs the real helper and rescue tool in made-up homes, never a real install.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterAll, expect, it } from "vite-plus/test";
import { jonesNativeHelperSource } from "../../../apps/desktop/src/jones/updates/jonesNativeHelperSource.ts";
import { holdJonesNativeWriterFence } from "../../../packages/shared/src/jones/nativeWriterFence.ts";

const here = import.meta.dirname;
const rescueTool = NodePath.join(here, "rescue-laptop-update.py");
const rescueSource = NodeFS.readFileSync(rescueTool, "utf8");
const helperMarker = "\nparser = argparse.ArgumentParser()";
const [helperDefinitions, helperCommandLine] = jonesNativeHelperSource.split(helperMarker);
const helperFixture = NodeFS.readFileSync(
  NodePath.join(here, "rescue-laptop-update-fixture.py"),
  "utf8",
);
const helperLibrary = helperDefinitions! + "\n" + helperFixture;
const helperScript = helperLibrary + helperMarker + helperCommandLine!;
const helperHash = NodeCrypto.createHash("sha256").update(helperScript).digest("hex");
const fixtureParent = NodePath.join(NodeOS.homedir(), ".cache", "jones-updater-test-fixtures");
const fixtureParentReady = NodeFSP.mkdir(fixtureParent, { recursive: true, mode: 0o700 });

const homes = new Set<string>();
const trialDirectories = new Map<string, string>();
const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;

async function cleanupHome(home: string) {
  const trialDirectory = trialDirectories.get(home);
  trialDirectories.delete(home);
  homes.delete(home);
  await NodeFSP.rm(home, { recursive: true, force: true });
  if (trialDirectory !== undefined) {
    await NodeFSP.rm(trialDirectory, { recursive: true, force: true });
  }
}

interface PythonResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

// Linux only. Each worker imports stdlib and compiles the shared helper/rescue bytecode once,
// then forks a fresh process per invocation so os._exit(9), stdlib monkey-patching, locks and
// open SQLite handles remain 100% isolated to the forked child.
const pythonWorkerScript = String.raw`
import builtins, json, os, select, signal, sys, traceback
import argparse, contextlib, errno, fcntl, hashlib, pathlib, plistlib, re, runpy, shutil, sqlite3, stat, struct, subprocess, tempfile, time, uuid

init = json.loads(sys.stdin.readline())
definitions = init['definitions']
library = init['library']
rescue_tool = init['rescueTool']
rescue_source = init['rescueSource']
compiled_definitions = compile(definitions, '<jones-native-helper>', 'exec')
compiled_library = compile(library, '<jones-native-helper-fixture>', 'exec')
compiled_rescue = compile(rescue_source, rescue_tool, 'exec')
real_compile = builtins.compile

def cached_compile(source, filename, mode, *args, **kwargs):
    if mode == 'exec' and not args and not kwargs and source == library:
        return compiled_library
    return real_compile(source, filename, mode, *args, **kwargs)

def kill_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

def run(request):
    out, err = os.pipe(), os.pipe()
    pid = os.fork()
    if pid == 0:
        os.setpgrp()
        os.dup2(out[1], 1)
        os.dup2(err[1], 2)
        with open(os.devnull) as empty: os.dup2(empty.fileno(), 0)
        for fd in out + err: os.close(fd)
        builtins.compile = cached_compile
        try:
            sys.argv = request['args']
            if request['mode'] == 'rescue':
                sys.path[0] = os.path.dirname(rescue_tool)
                scope = {'__name__': '__main__', '__file__': rescue_tool}
                exec(compiled_rescue, scope)
            else:
                scope = {'__name__': '__main__', '__file__': '<stdin>'}
                prefix = request['prefix']
                if prefix == 'library':
                    exec(compiled_library, scope)
                elif prefix == 'definitions':
                    exec(compiled_definitions, scope)
                exec(real_compile(request['input'], '<stdin>', 'exec'), scope)
            sys.stdout.flush()
            sys.stderr.flush()
            os._exit(0)
        except SystemExit as exit_err:
            code = exit_err.code
            if code is None: code = 0
            elif not isinstance(code, int):
                print(code, file=sys.stderr)
                code = 1
            sys.stdout.flush()
            sys.stderr.flush()
            os._exit(code)
        except BaseException:
            traceback.print_exc()
            sys.stdout.flush()
            sys.stderr.flush()
            os._exit(1)

    os.close(out[1])
    os.close(err[1])
    streams = {out[0]: bytearray(), err[0]: bytearray()}
    pending = list(streams)
    deadline = time.monotonic() + request['timeout'] / 1000
    exceeded = None
    timed_out = False
    while pending:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            timed_out = True
            break
        ready = select.select(pending, [], [], remaining)[0]
        if not ready:
            timed_out = True
            break
        for fd in ready:
            block = os.read(fd, 65536)
            if not block:
                pending.remove(fd)
                os.close(fd)
            else:
                streams[fd].extend(block)
                if len(streams[fd]) > request['maxBuffer']:
                    exceeded = 'maxBuffer'
                    break
        if exceeded is not None:
            break
    if timed_out or exceeded is not None:
        kill_group(pid)
        for fd in pending:
            os.close(fd)
        os.waitpid(pid, 0)
        return [None, *(data.decode('utf8', 'replace') for data in streams.values()), exceeded]
    status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
    return [status, *(data.decode('utf8', 'replace') for data in streams.values()), None]

for line in sys.stdin:
    print(json.dumps(run(json.loads(line))), flush=True)
`;

interface WorkerRequest {
  readonly mode: "script" | "rescue";
  readonly args: readonly string[];
  readonly prefix: "library" | "definitions" | "none";
  readonly input: string;
  readonly timeout: number;
  readonly maxBuffer: number;
}

interface WorkerResponse {
  readonly result: PythonResult;
  readonly error: string | null;
}

interface PythonWorker {
  readonly run: (request: WorkerRequest) => Promise<WorkerResponse>;
  readonly discard: () => void;
}

const shutdownWorkers = new Set<() => Promise<void>>();
const idleWorkers: Array<PythonWorker> = [];
const useForkWorker = HostProcess.Platform.defaultValue() === "linux";

function startWorker(): PythonWorker {
  const child = NodeChildProcess.spawn("/usr/bin/python3", ["-c", pythonWorkerScript], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  let failure: Error | undefined;
  let discarded = false;
  child.once("error", (error) => {
    failure = error;
  });
  child.stdin.on("error", () => {});
  const rl = NodeReadline.createInterface({ input: child.stdout });
  const lines = rl[Symbol.asyncIterator]();
  child.stdin.write(
    JSON.stringify({
      definitions: helperDefinitions!,
      library: helperLibrary,
      rescueTool,
      rescueSource,
    }) + "\n",
  );
  const shutdown = async () => {
    if (discarded) {
      await closed;
      return;
    }
    child.stdin.end();
    // oxlint-disable-next-line effecttsgo/global-timers -- Bounded shutdown guard for an isolated test worker process.
    const killTimer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 2_000);
    killTimer.unref();
    try {
      const code = await closed;
      if (failure) throw failure;
      if (code !== 0) throw new Error(`Python worker exited with status ${code}`);
    } finally {
      clearTimeout(killTimer);
      rl.close();
    }
  };
  shutdownWorkers.add(shutdown);
  return {
    run: async (request: WorkerRequest): Promise<WorkerResponse> => {
      child.stdin.write(JSON.stringify(request) + "\n");
      const line = await lines.next();
      if (line.done) throw new Error("Python worker closed before returning a result");
      const [status, stdout, stderr, error] = JSON.parse(line.value) as [
        number | null,
        string,
        string,
        string | null,
      ];
      return { result: { status, stdout, stderr }, error };
    },
    discard: () => {
      if (discarded) return;
      discarded = true;
      shutdownWorkers.delete(shutdown);
      rl.close();
      child.stdin.end();
      child.kill("SIGKILL");
    },
  };
}

async function runWorkerRequest(request: WorkerRequest): Promise<PythonResult> {
  const worker = idleWorkers.pop() ?? startWorker();
  let healthy = false;
  try {
    const response = await worker.run(request);
    healthy = true;
    if (response.error === "maxBuffer") {
      throw new Error("Python scenario exceeded maxBuffer");
    }
    return response.result;
  } finally {
    if (healthy) {
      idleWorkers.push(worker);
    } else {
      worker.discard();
    }
  }
}

function spawnPythonAsync(args: readonly string[], input?: string): Promise<PythonResult> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      "/usr/bin/python3",
      args,
      { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = (error as { code?: unknown } | null)?.code;
        resolve({
          status: error ? (typeof code === "number" ? code : null) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
    child.stdin?.on("error", () => {});
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

afterAll(async () => {
  await Promise.all([...homes].map((home) => cleanupHome(home)));
  idleWorkers.length = 0;
  const closers = [...shutdownWorkers];
  shutdownWorkers.clear();
  await Promise.all(closers.map((close) => close()));
});

function python(script: string, ...args: readonly string[]): Promise<PythonResult> {
  if (useForkWorker) {
    let prefix: WorkerRequest["prefix"] = "none";
    let input = script;
    if (script.startsWith(helperLibrary)) {
      prefix = "library";
      input = script.slice(helperLibrary.length);
    } else if (script.startsWith(helperDefinitions!)) {
      prefix = "definitions";
      input = script.slice(helperDefinitions!.length);
    }
    return runWorkerRequest({
      mode: "script",
      args: ["-", ...args],
      prefix,
      input,
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  }
  // The helper is longer than one command-line argument may be.
  return spawnPythonAsync(["-", ...args], script);
}

/** Runs the real update until `stop`, as if the power went out there. */
async function cutOff(stop: string, failing: boolean): Promise<string> {
  await fixtureParentReady;
  const home = await NodeFSP.mkdtemp(NodePath.join(fixtureParent, "rescue-"));
  homes.add(home);
  if (currentUid !== undefined) {
    const canonicalHome = await NodeFSP.realpath(home);
    const key = NodeCrypto.createHash("sha256").update(canonicalHome).digest("hex").slice(0, 32);
    trialDirectories.set(home, NodePath.join("/tmp", `jones-trial-${currentUid}-${key}`));
  }
  const result = await python(
    helperLibrary + "\nrun_update(sys.argv[1], sys.argv[2], sys.argv[3] == 'true')",
    home,
    stop,
    String(failing),
  );
  expect(result.status, result.stderr).toBe(stop === "preparation" ? 0 : 9);
  await NodeFSP.writeFile(
    NodePath.join(home, "runtime", "jones-updates", `activate-v1-${helperHash}.py`),
    helperScript,
    { mode: 0o700 },
  );
  return home;
}

function rescue(home: string, ...args: readonly string[]): Promise<PythonResult> {
  if (useForkWorker) {
    return runWorkerRequest({
      mode: "rescue",
      args: [rescueTool, "--home", home, ...args],
      prefix: "none",
      input: "",
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  }
  return spawnPythonAsync([rescueTool, "--home", home, ...args]);
}

interface NativeWriterLeaseHandle {
  readonly database: { close(): void };
}

const nativeWriterLeaseRegistryKey = Symbol.for("jones.native-writer-leases.v1");

/** Opens the app that is in place through the real startup check. */
async function openApp(home: string): Promise<string> {
  const plist = await NodeFSP.readFile(
    NodePath.join(home, "Applications", "Jones Code.app", "Contents", "Info.plist"),
    "utf8",
  ).catch(() => "");
  if (plist === "") return "no app";
  const version = plist.includes("<string>new</string>") ? "new" : "old";
  const [sha, tree] = version === "new" ? ["c", "d"] : ["a", "b"];
  const input = {
    home,
    databasePath: NodePath.join(home, "userdata", "statev2.sqlite"),
    profile: NodePath.join(home, "profile"),
    version,
    buildMetadata: {
      jonesSource: {
        repository: "Jones-Systems/Jones-Code",
        sha: sha!.repeat(40),
        tree: tree!.repeat(40),
      },
    },
  };
  const registry = globalThis as unknown as {
    [key: symbol]: Map<string, NativeWriterLeaseHandle> | undefined;
  };
  const existing = new Set(registry[nativeWriterLeaseRegistryKey]?.keys());
  try {
    holdJonesNativeWriterFence(input);
    return version + " opens";
  } catch {
    return "refuses";
  } finally {
    // Release the SQLite lease handles acquired during this synchronous check,
    // matching the OS lock release when a short-lived startup check exits.
    const current = registry[nativeWriterLeaseRegistryKey];
    if (current !== undefined) {
      for (const [key, lease] of current) {
        if (existing.has(key)) continue;
        try {
          lease.database.close();
        } catch {
          // Ensure remaining newly acquired leases are still closed and removed.
        } finally {
          current.delete(key);
        }
      }
    }
  }
}

async function state(home: string) {
  let upgrades: number;
  const database = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata", "statev2.sqlite"));
  try {
    upgrades = Number(database.prepare("SELECT count(*) AS count FROM upgrades").get()?.count);
  } finally {
    database.close();
  }
  return {
    app: await openApp(home),
    upgrades,
    settings: await NodeFSP.readFile(NodePath.join(home, "userdata", "settings.json"), "utf8"),
  };
}

async function files(home: string): Promise<readonly string[]> {
  const names = await NodeFSP.readdir(home, { recursive: true });
  return Promise.all(
    names.sort().map(async (name) => {
      const info = await NodeFSP.lstat(NodePath.join(home, name), { bigint: true });
      return [name, info.ino, info.mtimeNs].join(" ");
    }),
  );
}

let cachedKnownRecords: Promise<readonly string[]> | undefined;

/** Every record the update helper knows in an update's folder. */
function knownRecords(): Promise<readonly string[]> {
  return (cachedKnownRecords ??= (async () => {
    const listed = await python(helperDefinitions! + "\nprint(json.dumps(UPDATE_RECORDS))");
    expect(listed.status, listed.stderr).toBe(0);
    return JSON.parse(listed.stdout) as readonly string[];
  })());
}

/** What the update helper leaves in `folder` when the power goes out in the middle of a write. */
async function leaveScraps(folder: string) {
  for (const record of await knownRecords())
    await NodeFSP.writeFile(NodePath.join(folder, `${record}.${"a".repeat(32)}`), '{"phase":');
  const probe = NodePath.join(folder, ".jones-recovery-probe-x1y2z3");
  await NodeFSP.mkdir(probe, { mode: 0o700 });
  await NodeFSP.writeFile(NodePath.join(probe, "source"), "probe");
  await NodeFSP.writeFile(NodePath.join(probe, "clone"), "");
}

async function scraps(home: string) {
  const names = await NodeFSP.readdir(NodePath.join(home, "runtime"), { recursive: true });
  return names.filter((name) => /\.json\.[0-9a-f]{32}$|\.jones-recovery-probe-/.test(name));
}

const before = { app: "old opens", upgrades: 1, settings: "old settings" };
const after = { app: "new opens", upgrades: 3, settings: "new settings" };

it.concurrent.each([
  { when: "the update was only prepared", stop: "preparation", ends: before },
  { when: "the new app was still being copied", stop: "preparing", ends: before },
  { when: "the recovery copy was complete", stop: "paired", ends: before },
  { when: "no app was in Applications", stop: "rename 2", ends: before },
  { when: "the new app was in place", stop: "swapped", ends: before },
  { when: "the database was half upgraded", stop: "half upgraded", ends: before },
  { when: "the new version was checked but not recorded", stop: "validated", ends: before },
  { when: "the new version was recorded", stop: "record", ends: after },
  { when: "the update was about to resume", stop: "resume-intent", ends: after },
  { when: "undoing had removed the new app", stop: "rename 4", failing: true, ends: before },
  { when: "undoing had moved the database out", stop: "rename 6", failing: true, ends: before },
  { when: "undoing had put half the copy back", stop: "rename 9", failing: true, ends: before },
])("gets the app back when it was cut off while $when", async ({ stop, failing = false, ends }) => {
  const home = await cutOff(stop, failing);
  try {
    expect(await openApp(home)).toMatch(/^(refuses|no app)$/);
    const untouched = await files(home);
    const shown = await rescue(home);
    expect(shown.status, shown.stderr).toBe(0);
    expect(shown.stdout).toContain("Nothing was changed.");
    expect(await files(home)).toEqual(untouched);
    const applied = await rescue(home, "--apply");
    expect(applied.status, applied.stderr).toBe(0);
    expect(await state(home)).toEqual(ends);
    expect((await rescue(home, "--apply")).stdout).toContain("No unfinished update was found.");
  } finally {
    await cleanupHome(home);
  }
});

it.concurrent.each([
  { when: "a prepared update", stop: "preparation", ends: before },
  { when: "an update that had changed nothing", stop: "quiescent", ends: before },
  { when: "a half upgraded database", stop: "half upgraded", ends: before },
  { when: "undoing that was cut off", stop: "rename 6", failing: true, ends: before },
  { when: "a finished update", stop: "record", ends: after },
])("clears away writes that were cut short beside $when", async ({ stop, failing, ends }) => {
  const home = await cutOff(stop, failing ?? false);
  try {
    const updates = NodePath.join(home, "runtime/jones-updates/transactions");
    const folder = NodePath.join(updates, "e".repeat(64));
    await leaveScraps(folder);
    await NodeFSP.mkdir(NodePath.join(updates, ".jones-recovery-probe-root12"));
    const pair = NodePath.join(folder, "previous-pair");
    if (stop === "half upgraded")
      await NodeFSP.writeFile(NodePath.join(pair, "pair.json." + "b".repeat(32)), "");
    const untouched = await files(home);
    const shown = await rescue(home);
    expect(shown.status, shown.stderr).toBe(0);
    expect(shown.stdout).toContain("clear away");
    expect(await files(home)).toEqual(untouched);
    const applied = await rescue(home, "--apply");
    expect(applied.status, applied.stderr).toBe(0);
    expect(await scraps(home)).toEqual([]);
    expect(await state(home)).toEqual(ends);
    expect((await rescue(home, "--apply")).stdout).toContain("No unfinished update was found.");
  } finally {
    await cleanupHome(home);
  }
});

it.concurrent("clears away writes that were cut short when no update is unfinished", async () => {
  const home = await cutOff("half upgraded", false);
  try {
    expect((await rescue(home, "--apply")).status).toBe(0);
    const updates = NodePath.join(home, "runtime/jones-updates/transactions");
    await NodeFSP.mkdir(NodePath.join(updates, ".jones-recovery-probe-root12"));
    // The next update had only begun to write its first record.
    const next = NodePath.join(updates, "d".repeat(64));
    await NodeFSP.mkdir(next, { mode: 0o700 });
    await NodeFSP.writeFile(NodePath.join(next, "prepare-intent.json." + "a".repeat(32)), "");
    expect(await openApp(home)).toBe("old opens");
    const applied = await rescue(home, "--apply");
    expect(applied.status, applied.stderr).toBe(0);
    expect(await scraps(home)).toEqual([]);
    expect(await state(home)).toEqual(before);
    expect((await rescue(home, "--apply")).stdout).toContain("No unfinished update was found.");
  } finally {
    await cleanupHome(home);
  }
});

// Older versions wrote these six straight to their final name. Each comes with what was there before.
it.concurrent.each(
  [
    { record: "prepare-request.json", beside: [] },
    { record: "prepare-dispatched.json", beside: [] },
    { record: "continuation.json", beside: ["prepare-dispatched.json"] },
    { record: "prepare-refused.json", beside: [] },
    { record: "prepare-failure.json", beside: ["prepare-dispatched.json"] },
    {
      record: "activation-request.json",
      beside: ["prepare-dispatched.json", "continuation.json"],
    },
  ].flatMap((each) => [
    { ...each, how: "empty", content: "" },
    { ...each, how: "half written", content: '{"protocol":1,"transac' },
    { ...each, how: "blank", content: "\0".repeat(200) },
  ]),
)("gets the app back when $record was left $how", async ({ record, beside, content }) => {
  const home = await cutOff("preparation", false);
  try {
    const folder = NodePath.join(home, "runtime/jones-updates/transactions", "e".repeat(64));
    for (const name of await NodeFSP.readdir(folder))
      if (!["prepare-intent.json", ...beside].includes(name))
        await NodeFSP.rm(NodePath.join(folder, name));
    await NodeFSP.writeFile(NodePath.join(folder, record), content, { mode: 0o600 });
    expect(await openApp(home)).toBe("refuses");
    const untouched = await files(home);
    const shown = await rescue(home);
    expect(shown.status, shown.stderr).toBe(0);
    expect(shown.stdout).toContain("clear away");
    expect(await files(home)).toEqual(untouched);
    const applied = await rescue(home, "--apply");
    expect(applied.status, applied.stderr).toBe(0);
    expect(await state(home)).toEqual(before);
    expect((await rescue(home, "--apply")).stdout).toContain("No unfinished update was found.");
  } finally {
    await cleanupHome(home);
  }
});

/** Turns the prepared update into one that an older version claimed, and that has only `records`. */
async function olderClaim(home: string, records: Readonly<Record<string, string>>) {
  const folder = NodePath.join(home, "runtime/jones-updates/transactions", "e".repeat(64));
  const claim = JSON.parse(
    await NodeFSP.readFile(NodePath.join(folder, "prepare-intent.json"), "utf8"),
  );
  const older = JSON.stringify({ ...claim, preparationClaimProtocol: 2 });
  await NodeFSP.rm(folder, { recursive: true });
  await NodeFSP.mkdir(folder, { mode: 0o700 });
  for (const [name, content] of Object.entries({ "prepare-intent.json": older, ...records }))
    await NodeFSP.writeFile(NodePath.join(folder, name), content === "claim" ? older : content, {
      mode: 0o600,
    });
  return folder;
}

// Such a claim cannot be withdrawn, so only the proof that nothing runs any more can retire it.
it.concurrent.each([
  { how: "missing", records: {} },
  { how: "empty", records: { "prepare-request.json": "" } },
  { how: "half written", records: { "prepare-request.json": '{"protocol":1,"transac' } },
])("puts an older version's claim aside when its request was left $how", async ({ records }) => {
  const home = await cutOff("preparation", false);
  try {
    await olderClaim(home, records);
    expect(await openApp(home)).toBe("refuses");
    const untouched = await files(home);
    expect((await rescue(home)).status).toBe(0);
    expect(await files(home)).toEqual(untouched);
    // While something still has the database open, nothing is proved and nothing changes.
    await NodeFSP.writeFile(NodePath.join(home, "open"), "");
    const open = await files(home);
    const refused = await rescue(home, "--apply");
    expect(refused.stderr).toContain("Nothing was changed.");
    expect(await files(home)).toEqual(open);
    await NodeFSP.rm(NodePath.join(home, "open"));
    const applied = await rescue(home, "--apply");
    expect(applied.status, applied.stderr).toBe(0);
    expect(await state(home)).toEqual(before);
    expect(await scraps(home)).toEqual([]);
    expect((await rescue(home, "--apply")).stdout).toContain("No unfinished update was found.");
  } finally {
    await cleanupHome(home);
  }
});

it.concurrent.each([
  { records: { "prepare-dispatched.json": "claim", "prepare-failure.json": "" } },
  { records: { "prepare-dispatched.json": "", "prepare-request.json": "" } },
  { records: { "activation-request.json": '{"proto' } },
])(
  "keeps every record of an older version's claim that was handed over",
  async ({ records: left }) => {
    const home = await cutOff("preparation", false);
    try {
      const folder = await olderClaim(home, left);
      const records = await files(folder);
      for (let attempt = 0; attempt < 2; attempt++) {
        const refused = await rescue(home, "--apply");
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain(
          "The preparation could not be put aside: preparation-dispatched",
        );
        expect(await files(folder)).toEqual(records);
        expect(await scraps(home)).toEqual([]);
      }
    } finally {
      await cleanupHome(home);
    }
  },
);

it.concurrent("can be cut off at any move of an older version's claim and run again", async () => {
  const cutRescue = `
import os, runpy, sys
left = int(sys.argv[1])
def cut(name):
    real = getattr(os, name)
    def run(*args, **options):
        global left
        left -= 1
        if left == 0: os._exit(9)
        return real(*args, **options)
    setattr(os, name, run)
for name in ('rename', 'link', 'unlink'): cut(name)
sys.argv = sys.argv[2:]
runpy.run_path(sys.argv[0], run_name='__main__')
`;
  let cuts = 0;
  for (let move = 1; ; move++) {
    const home = await cutOff("preparation", false);
    try {
      const aside = NodePath.join(
        home,
        "runtime/jones-updates/retired-preparations",
        "e".repeat(64),
      );
      await olderClaim(home, { "prepare-request.json": '{"protocol":1,"transac' });
      const first = await python(cutRescue, String(move), rescueTool, "--home", home, "--apply");
      if (first.status === 0) break;
      expect(first.status, first.stderr).toBe(9);
      cuts += 1;
      const second = await rescue(home, "--apply");
      expect(second.status, second.stderr).toBe(0);
      expect(await state(home)).toEqual(before);
      expect(await scraps(home)).toEqual([]);
      // The app takes a preparation for settled only with this receipt.
      expect(await NodeFSP.readdir(aside)).toContain("preparation-retirement-receipt.json");
      expect((await rescue(home)).stdout).toContain("No unfinished update was found.");
    } finally {
      await cleanupHome(home);
    }
  }
  expect(cuts).toBeGreaterThan(4);
});

// Publishing gives a finished file its name and then drops the one it was written under.
it.concurrent("drops the second name of a file that was cut off just after it was finished", async () => {
  const home = await cutOff("half upgraded", false);
  try {
    expect((await rescue(home, "--apply")).status).toBe(0);
    const runtime = NodePath.join(home, "runtime");
    const staging = NodePath.join(runtime, "jones-updates/staging");
    const [selection] = await NodeFSP.readdir(staging);
    const [helper] = (await NodeFSP.readdir(NodePath.join(runtime, "jones-updates"))).filter(
      (name) => name.startsWith("activate-v1-"),
    );
    const published = [
      NodePath.join(runtime, "jones-active-install.json"),
      NodePath.join(staging, selection!),
      NodePath.join(runtime, "jones-updates", helper!),
    ];
    for (const file of published) await NodeFSP.link(file, `${file}.${"a".repeat(32)}`);
    // One that was cut off earlier has only the name it was written under.
    await NodeFSP.writeFile(`${published[1]}.${"b".repeat(32)}`, '{"schema":1,"sour');
    await NodeFSP.writeFile(NodePath.join(staging, "notes.json." + "a".repeat(32)), "mine");
    const untouched = await files(home);
    expect((await rescue(home)).stdout).toContain("clear away");
    expect(await files(home)).toEqual(untouched);
    const applied = await rescue(home, "--apply");
    expect(applied.status, applied.stderr).toBe(0);
    for (const file of published) expect((await NodeFSP.lstat(file)).nlink).toBe(1);
    expect((await NodeFSP.readdir(staging)).sort()).toEqual([
      selection,
      "notes.json." + "a".repeat(32),
    ]);
    expect(await state(home)).toEqual(before);
    expect((await rescue(home, "--apply")).stdout).toContain("No unfinished update was found.");
  } finally {
    await cleanupHome(home);
  }
});

it.concurrent.each(["quiescent", "half upgraded"])(
  "clears no unreadable record once the update had begun: %s",
  async (stop) => {
    const home = await cutOff(stop, false);
    try {
      const folder = NodePath.join(home, "runtime/jones-updates/transactions", "e".repeat(64));
      const unreadable = NodePath.join(folder, "activation-request.json");
      await NodeFSP.writeFile(unreadable, "", { mode: 0o600 });
      expect((await rescue(home)).stdout).not.toContain("clear away");
      const applied = await rescue(home, "--apply");
      expect(applied.status, applied.stderr).toBe(0);
      expect(await NodeFSP.readFile(unreadable, "utf8")).toBe("");
      expect(await state(home)).toEqual(before);
    } finally {
      await cleanupHome(home);
    }
  },
);

it.concurrent("changes nothing in a prepared update that also holds a file it does not know", async () => {
  const home = await cutOff("preparation", false);
  try {
    const folder = NodePath.join(home, "runtime/jones-updates/transactions", "e".repeat(64));
    await NodeFSP.writeFile(NodePath.join(folder, "my-notes.json"), "", { mode: 0o600 });
    const untouched = await files(folder);
    const refused = await rescue(home, "--apply");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("The preparation could not be withdrawn: unknown-state");
    expect(await files(folder)).toEqual(untouched);
  } finally {
    await cleanupHome(home);
  }
});

it.concurrent("keeps a file that only looks like a record that was cut short", async () => {
  const home = await cutOff("half upgraded", false);
  try {
    const updates = NodePath.join(home, "runtime/jones-updates/transactions");
    const notes = "my-notes.json." + "a".repeat(32);
    await leaveScraps(NodePath.join(updates, "e".repeat(64)));
    await NodeFSP.writeFile(NodePath.join(updates, notes), "mine");
    const untouched = await files(home);
    const refused = await rescue(home, "--apply");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("Unknown item in the update folder: " + notes);
    expect(await files(home)).toEqual(untouched);
    await NodeFSP.rename(
      NodePath.join(updates, notes),
      NodePath.join(updates, "e".repeat(64), notes),
    );
    const applied = await rescue(home, "--apply");
    expect(applied.status, applied.stderr).toBe(0);
    expect(await scraps(home)).toEqual([
      NodePath.join("jones-updates", "transactions", "e".repeat(64), notes),
    ]);
    expect(await state(home)).toEqual(before);
  } finally {
    await cleanupHome(home);
  }
});

it.concurrent("changes nothing when something it does not know looks like such a leftover", async () => {
  const home = await cutOff("half upgraded", false);
  try {
    const folder = NodePath.join(home, "runtime/jones-updates/transactions", "e".repeat(64));
    await leaveScraps(folder);
    await NodeFSP.writeFile(NodePath.join(folder, ".jones-recovery-probe-x1y2z3", "mine"), "");
    const untouched = await files(home);
    const refused = await rescue(home, "--apply");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(
      "Unknown item in the update folder: .jones-recovery-probe-x1y2z3",
    );
    expect(await files(home)).toEqual(untouched);
  } finally {
    await cleanupHome(home);
  }
});

// Two app moves, then the database and two settings files, out and back in.
it.concurrent.each([1, 2, 3, 4, 5, 6, 7, 8])(
  "can be cut off before move %i of 8 and run again",
  async (move) => {
    const cutRescue = `
import os, runpy, sys
rename, left = os.rename, int(sys.argv[1])
def cut(source, target):
    global left
    left -= 1
    if left == 0: os._exit(9)
    rename(source, target)
os.rename = cut
sys.argv = sys.argv[2:]
runpy.run_path(sys.argv[0], run_name='__main__')
`;
    const home = await cutOff("half upgraded", false);
    try {
      const first = await python(cutRescue, String(move), rescueTool, "--home", home, "--apply");
      expect(first.status, first.stderr).toBe(9);
      const second = await rescue(home, "--apply");
      expect(second.status, second.stderr).toBe(0);
      expect(await state(home)).toEqual(before);
    } finally {
      await cleanupHome(home);
    }
  },
);

it.concurrent.each(["quiescent", "blocked"])(
  "marks an update that had changed nothing as undone when its record says %s",
  async (phase) => {
    const home = await cutOff("quiescent", false);
    try {
      const journal = NodePath.join(
        home,
        "runtime/jones-updates/transactions",
        "e".repeat(64),
        "journal.json",
      );
      const record = JSON.parse(await NodeFSP.readFile(journal, "utf8"));
      if (phase === "blocked")
        await NodeFSP.writeFile(
          journal,
          JSON.stringify({ ...record, phase, phaseBeforeBlock: record.phase }),
        );
      const applied = await rescue(home, "--apply");
      expect(applied.status, applied.stderr).toBe(0);
      expect(await state(home)).toEqual(before);
      const settled = JSON.parse(await NodeFSP.readFile(journal, "utf8"));
      expect(settled.phase).toBe("rolled-back");
      // What the app writes when it settles such an update itself.
      expect(settled.legacySettlement?.basis).toBe(
        phase === "blocked" ? undefined : "interrupted-preparation",
      );
    } finally {
      await cleanupHome(home);
    }
  },
);

it.concurrent.each(["database", "lease"])(
  "asks to quit an app that still holds its %s",
  async (held) => {
    const home = await cutOff("half upgraded", false);
    try {
      if (held === "database") await NodeFSP.writeFile(NodePath.join(home, "open"), "");
      const untouched = await files(home);
      const open = await python(
        `import sqlite3, subprocess, sys
lease = sqlite3.connect(sys.argv[1], isolation_level=None)
if sys.argv[2] == 'lease': lease.execute('BEGIN IMMEDIATE')
sys.exit(subprocess.run(sys.argv[3:]).returncode)`,
        NodePath.join(home, "runtime", "jones-native-writer.sqlite"),
        held,
        "/usr/bin/python3",
        rescueTool,
        "--home",
        home,
        "--apply",
      );
      expect(open.status).toBe(1);
      expect(open.stderr).toContain("Jones Code is still open");
      expect(open.stderr).toContain("or another program has its database open");
      expect(open.stderr).toContain("Quit it, wait a few seconds, then run this again.");
      expect(open.stderr).not.toContain("ask for help");
      expect(await files(home)).toEqual(untouched);
      await NodeFSP.rm(NodePath.join(home, "open"), { force: true });
      expect((await rescue(home, "--apply")).status).toBe(0);
      expect(await state(home)).toEqual(before);
    } finally {
      await cleanupHome(home);
    }
  },
);

it.concurrent("changes nothing when the update still runs or the files are not what it expects", async () => {
  const home = await cutOff("half upgraded", false);
  try {
    const lock = NodePath.join(home, "runtime", "jones-activation.lock");
    const busy = await python(
      "import fcntl, subprocess, sys; lock = open(sys.argv[1]); fcntl.flock(lock, fcntl.LOCK_EX); sys.exit(subprocess.run(sys.argv[2:]).returncode)",
      lock,
      "/usr/bin/python3",
      rescueTool,
      "--home",
      home,
      "--apply",
    );
    expect(busy.status).toBe(1);
    expect(busy.stderr).toContain("The update is still running.");
    expect(busy.stderr).not.toContain("ask for help");
    const kept = NodePath.join(home, "runtime", "jones-rollbacks", "previous", "Jones Code.app");
    await NodeFSP.appendFile(NodePath.join(kept, "Contents", "Info.plist"), " ");
    const untouched = await files(home);
    const damaged = await rescue(home, "--apply");
    expect(damaged.status).toBe(1);
    expect(damaged.stderr).toContain("The kept copy of the earlier app is not intact.");
    expect(damaged.stderr).toContain("ask for help");
    expect(await files(home)).toEqual(untouched);
  } finally {
    await cleanupHome(home);
  }
});

async function idleRescueHome() {
  const home = await cutOff("preparation", false);
  const root = NodePath.join(home, "runtime", "jones-updates");
  for (const name of ["transactions", "attempt-selections", "staging"])
    await NodeFSP.rm(NodePath.join(root, name), { recursive: true });
  return { home, root };
}

it.concurrent.each([
  "ready",
  "ready-framework",
  "completion",
  "plan",
  "selection",
  "active",
  "retained",
  "live-pid",
  "live-group",
  "recent",
  "mounted",
  "symlink",
  "symlinked-handle",
  "wrong-owner",
  "wrong-device",
  "unknown-worker",
])("moves an interrupted app copy aside only with every proof (%s)", async (condition) => {
  const { home, root } = await idleRescueHome();
  try {
    const handle = "f".repeat(64);
    const attempt = NodePath.join(root, "apps", "attempts", "stage-Ab12cd");
    const copy = NodePath.join(attempt, handle);
    const framework = NodePath.join(
      "Jones Code.app",
      "Contents",
      "Frameworks",
      "Electron Framework.framework",
      "Versions",
    );
    for (const folder of [
      "apps",
      "apps/attempts",
      "apps/attempts/stage-Ab12cd",
      `apps/attempts/stage-Ab12cd/${handle}`,
    ])
      await NodeFSP.mkdir(NodePath.join(root, folder), { mode: 0o700 });
    // Keep the synthetic copy private even under a group-writable umask.
    await NodeFSP.writeFile(NodePath.join(copy, "partial"), "preserve these bytes", {
      mode: 0o600,
    });
    const worker = NodePath.join(attempt, "worker.json");
    if (condition !== "unknown-worker")
      await NodeFSP.writeFile(
        worker,
        JSON.stringify({
          protocol: 1,
          handle,
          source: "c".repeat(40),
          pid: 4242,
          processGroup: 4242,
        }),
        { mode: 0o600 },
      );
    const reference = {
      plan: "../jones-install-plan/desktop-test/plan.json",
      selection: "staging/selected.json",
      retained: "transactions/retained/retained.json",
    }[condition];
    if (reference !== undefined) {
      const path = NodePath.join(root, reference);
      await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
      await NodeFSP.writeFile(path, JSON.stringify({ handle }));
    }
    if (condition === "active") {
      const path = NodePath.join(root, "../jones-active-install.json");
      await NodeFSP.writeFile(
        path,
        JSON.stringify({ ...JSON.parse(await NodeFSP.readFile(path, "utf8")), handle }),
      );
    }
    if (condition === "completion")
      await NodeFSP.writeFile(NodePath.join(attempt, "completion.json"), "");
    if (condition === "symlink") await NodeFSP.symlink("partial", NodePath.join(copy, "link"));
    if (condition === "symlinked-handle") {
      const elsewhere = NodePath.join(home, "external-copy");
      await NodeFSP.rename(copy, elsewhere);
      await NodeFSP.symlink(elsewhere, copy);
    }
    if (condition === "ready-framework") {
      const versions = NodePath.join(copy, framework);
      await NodeFSP.mkdir(NodePath.join(versions, "A"), { recursive: true, mode: 0o700 });
      await NodeFSP.symlink("A", NodePath.join(versions, "Current"));
    }
    const shim = `
import os, pathlib, runpy, sys, time
state, tool, *args = sys.argv[1:]
main = runpy.run_path(tool)['main']
scope = main.__globals__
def probe(command, *args):
    if command.endswith('sysctl'): return '{ sec = %d, usec = 0 }' % (time.time() + (-86400 if state == 'recent' else 86400))
    return '/dev/disk on ' + args_for_mount if state == 'mounted' else '/dev/disk on / (apfs)'
def absent(pid, signal):
    if (state, pid) not in {('live-pid', 4242), ('live-group', -4242)}: raise ProcessLookupError()
args_for_mount = args[1] + '/runtime/jones-updates/apps/attempts/stage-Ab12cd/' + 'f' * 64 + '/mount (apfs)'
scope['probe'] = probe
os.kill = absent
real_lstat = pathlib.Path.lstat
def lstat(path):
    info = real_lstat(path)
    if path.name == 'partial' and state in ('wrong-owner', 'wrong-device'):
        fields = list(info)
        fields[4 if state == 'wrong-owner' else 2] += 1
        return os.stat_result(fields)
    return info
pathlib.Path.lstat = lstat
sys.argv = [tool, *args]
try: main()
except scope['Stop'] as problem:
    print(problem, file=sys.stderr)
    sys.exit(1)
`;
    const args = ["--home", home, "--move-aside-copy", "stage-Ab12cd"];
    const before = await files(home);
    const ready = condition === "ready" || condition === "ready-framework";
    if (ready) {
      const preview = await python(shim, condition, rescueTool, ...args);
      expect(preview.status, preview.stderr).toBe(0);
      expect(await files(home)).toEqual(before);
    }
    const result = await python(shim, condition, rescueTool, ...args, "--apply");
    if (!ready) {
      expect(result.status, result.stderr).toBe(1);
      expect(await files(home)).toEqual(before);
      return;
    }
    expect(result.status, result.stderr).toBe(0);
    await expect(NodeFSP.lstat(attempt)).rejects.toMatchObject({ code: "ENOENT" });
    const [saved] = await NodeFSP.readdir(NodePath.join(root, "rescue-kept"));
    const movedCopy = NodePath.join(root, "rescue-kept", saved!, "stage-Ab12cd", handle);
    expect(await NodeFSP.readFile(NodePath.join(movedCopy, "partial"), "utf8")).toBe(
      "preserve these bytes",
    );
    if (condition === "ready-framework")
      expect(await NodeFSP.readlink(NodePath.join(movedCopy, framework, "Current"))).toBe("A");
  } finally {
    await cleanupHome(home);
  }
});

it.concurrent.each([
  "empty",
  "first-download",
  "partial",
  "valid",
  "garbage",
  "intent",
  "journal",
  "active",
  "hard-link",
])(
  "moves aside only interrupted selected-update records without an install in progress (%s)",
  async (condition) => {
    const { home, root } = await idleRescueHome();
    try {
      const name = `${"a".repeat(40)}-${"e".repeat(64)}.json`;
      const selection = NodePath.join(root, "staging", name);
      const content =
        { partial: '{"schema":1,"source":"jones-', valid: "{}", garbage: "broken" }[condition] ??
        "";
      await NodeFSP.mkdir(NodePath.dirname(selection), { mode: 0o700 });
      await NodeFSP.writeFile(selection, content, { mode: 0o600 });
      if (condition === "hard-link") await NodeFSP.link(selection, NodePath.join(home, "other"));
      if (condition === "intent" || condition === "journal") {
        const tx = NodePath.join(root, "transactions", "e".repeat(64));
        await NodeFSP.mkdir(tx, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(tx, `${condition}.json`), "{}");
      }
      if (condition === "active") {
        const path = NodePath.join(root, "../jones-active-install.json");
        await NodeFSP.writeFile(
          path,
          JSON.stringify({
            ...JSON.parse(await NodeFSP.readFile(path, "utf8")),
            transactionId: "e".repeat(64),
          }),
        );
      }
      const before = await files(home);
      if (condition === "first-download") {
        const lock = NodePath.join(home, "runtime", "jones-activation.lock");
        await NodeFSP.unlink(lock);
        expect((await rescue(home, "--move-aside-selection", name)).status).toBe(0);
        await expect(NodeFSP.lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
      }
      const result = await rescue(home, "--move-aside-selection", name, "--apply");
      if (!["empty", "first-download", "partial"].includes(condition)) {
        expect(result.status, result.stderr).toBe(1);
        expect(await files(home)).toEqual(before);
        return;
      }
      expect(result.status, result.stderr).toBe(0);
      await expect(NodeFSP.lstat(selection)).rejects.toMatchObject({ code: "ENOENT" });
      const [saved] = await NodeFSP.readdir(NodePath.join(root, "rescue-kept"));
      expect(await NodeFSP.readFile(NodePath.join(root, "rescue-kept", saved!, name), "utf8")).toBe(
        content,
      );
    } finally {
      await cleanupHome(home);
    }
  },
);
