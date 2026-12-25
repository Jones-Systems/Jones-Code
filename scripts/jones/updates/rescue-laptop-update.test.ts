// oxlint-disable effecttsgo/node-builtin-import -- Runs the real helper and rescue tool in made-up homes, never a real install.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { jonesNativeHelperSource } from "../../../apps/desktop/src/jones/updates/jonesNativeHelperSource.ts";

const here = import.meta.dirname;
const rescueTool = NodePath.join(here, "rescue-laptop-update.py");
const homes = new Set<string>();
afterEach(async () => {
  for (const home of homes) await NodeFSP.rm(home, { recursive: true, force: true });
  homes.clear();
});

function python(script: string, ...args: readonly string[]) {
  // The helper is longer than one command-line argument may be.
  return NodeChildProcess.spawnSync("/usr/bin/python3", ["-", ...args], {
    input: script,
    encoding: "utf8",
    timeout: 30_000,
  });
}

/** Runs the real update until `stop`, as if the power went out there. */
async function cutOff(stop: string, failing: boolean): Promise<string> {
  const parent = NodePath.join(NodeOS.homedir(), ".cache", "jones-updater-test-fixtures");
  await NodeFSP.mkdir(parent, { recursive: true, mode: 0o700 });
  const home = await NodeFSP.mkdtemp(NodePath.join(parent, "rescue-"));
  homes.add(home);
  const marker = "\nparser = argparse.ArgumentParser()";
  const [definitions, commandLine] = jonesNativeHelperSource.split(marker);
  const fixture = await NodeFSP.readFile(
    NodePath.join(here, "rescue-laptop-update-fixture.py"),
    "utf8",
  );
  const library = definitions + "\n" + fixture;
  const result = python(
    library + "\nrun_update(sys.argv[1], sys.argv[2], sys.argv[3] == 'true')",
    home,
    stop,
    String(failing),
  );
  expect(result.status, result.stderr).toBe(stop === "preparation" ? 0 : 9);
  const helper = library + marker + commandLine;
  const hash = NodeCrypto.createHash("sha256").update(helper).digest("hex");
  await NodeFSP.writeFile(
    NodePath.join(home, "runtime", "jones-updates", `activate-v1-${hash}.py`),
    helper,
    { mode: 0o700 },
  );
  return home;
}

function rescue(home: string, ...args: readonly string[]) {
  return NodeChildProcess.spawnSync("/usr/bin/python3", [rescueTool, "--home", home, ...args], {
    encoding: "utf8",
    timeout: 30_000,
  });
}

/** Opens the app that is in place through the real startup check. */
async function openApp(home: string): Promise<string> {
  const plist = await NodeFSP.readFile(
    NodePath.join(home, "Applications", "Jones Code.app", "Contents", "Info.plist"),
    "utf8",
  ).catch(() => "");
  if (plist === "") return "no app";
  const version = plist.includes("<string>new</string>") ? "new" : "old";
  const [sha, tree] = version === "new" ? ["c", "d"] : ["a", "b"];
  const fence = new URL("../../../packages/shared/src/jones/nativeWriterFence.ts", import.meta.url);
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
  const opened = NodeChildProcess.spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const m = await import(${JSON.stringify(fence.href)});
       m.holdJonesNativeWriterFence(${JSON.stringify(input)});`,
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  return opened.status === 0 ? version + " opens" : "refuses";
}

async function state(home: string) {
  const count = python(
    "import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute('SELECT count(*) FROM upgrades').fetchone()[0])",
    NodePath.join(home, "userdata", "statev2.sqlite"),
  );
  return {
    app: await openApp(home),
    upgrades: Number(count.stdout),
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

/** Every record the update helper knows in an update's folder. */
function knownRecords(): readonly string[] {
  const [definitions] = jonesNativeHelperSource.split("\nparser = argparse.ArgumentParser()");
  const listed = python(definitions + "\nprint(json.dumps(UPDATE_RECORDS))");
  expect(listed.status, listed.stderr).toBe(0);
  return JSON.parse(listed.stdout);
}

/** What the update helper leaves in `folder` when the power goes out in the middle of a write. */
async function leaveScraps(folder: string) {
  for (const record of knownRecords())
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

it.each([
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
  expect(await openApp(home)).toMatch(/^(refuses|no app)$/);
  const untouched = await files(home);
  const shown = rescue(home);
  expect(shown.status, shown.stderr).toBe(0);
  expect(shown.stdout).toContain("Nothing was changed.");
  expect(await files(home)).toEqual(untouched);
  const applied = rescue(home, "--apply");
  expect(applied.status, applied.stderr).toBe(0);
  expect(await state(home)).toEqual(ends);
  expect(rescue(home, "--apply").stdout).toContain("No unfinished update was found.");
});

it.each([
  { when: "a prepared update", stop: "preparation", ends: before },
  { when: "an update that had changed nothing", stop: "quiescent", ends: before },
  { when: "a half upgraded database", stop: "half upgraded", ends: before },
  { when: "undoing that was cut off", stop: "rename 6", failing: true, ends: before },
  { when: "a finished update", stop: "record", ends: after },
])("clears away writes that were cut short beside $when", async ({ stop, failing, ends }) => {
  const home = await cutOff(stop, failing ?? false);
  const updates = NodePath.join(home, "runtime/jones-updates/transactions");
  const folder = NodePath.join(updates, "e".repeat(64));
  await leaveScraps(folder);
  await NodeFSP.mkdir(NodePath.join(updates, ".jones-recovery-probe-root12"));
  const pair = NodePath.join(folder, "previous-pair");
  if (stop === "half upgraded")
    await NodeFSP.writeFile(NodePath.join(pair, "pair.json." + "b".repeat(32)), "");
  const untouched = await files(home);
  const shown = rescue(home);
  expect(shown.status, shown.stderr).toBe(0);
  expect(shown.stdout).toContain("clear away");
  expect(await files(home)).toEqual(untouched);
  const applied = rescue(home, "--apply");
  expect(applied.status, applied.stderr).toBe(0);
  expect(await scraps(home)).toEqual([]);
  expect(await state(home)).toEqual(ends);
  expect(rescue(home, "--apply").stdout).toContain("No unfinished update was found.");
});

it("clears away writes that were cut short when no update is unfinished", async () => {
  const home = await cutOff("half upgraded", false);
  expect(rescue(home, "--apply").status).toBe(0);
  const updates = NodePath.join(home, "runtime/jones-updates/transactions");
  await NodeFSP.mkdir(NodePath.join(updates, ".jones-recovery-probe-root12"));
  // The next update had only begun to write its first record.
  const next = NodePath.join(updates, "d".repeat(64));
  await NodeFSP.mkdir(next, { mode: 0o700 });
  await NodeFSP.writeFile(NodePath.join(next, "prepare-intent.json." + "a".repeat(32)), "");
  expect(await openApp(home)).toBe("old opens");
  const applied = rescue(home, "--apply");
  expect(applied.status, applied.stderr).toBe(0);
  expect(await scraps(home)).toEqual([]);
  expect(await state(home)).toEqual(before);
  expect(rescue(home, "--apply").stdout).toContain("No unfinished update was found.");
});

// Older versions wrote these six straight to their final name. Each comes with what was there before.
it.each(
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
  const folder = NodePath.join(home, "runtime/jones-updates/transactions", "e".repeat(64));
  for (const name of await NodeFSP.readdir(folder))
    if (!["prepare-intent.json", ...beside].includes(name))
      await NodeFSP.rm(NodePath.join(folder, name));
  await NodeFSP.writeFile(NodePath.join(folder, record), content, { mode: 0o600 });
  expect(await openApp(home)).toBe("refuses");
  const untouched = await files(home);
  const shown = rescue(home);
  expect(shown.status, shown.stderr).toBe(0);
  expect(shown.stdout).toContain("clear away");
  expect(await files(home)).toEqual(untouched);
  const applied = rescue(home, "--apply");
  expect(applied.status, applied.stderr).toBe(0);
  expect(await state(home)).toEqual(before);
  expect(rescue(home, "--apply").stdout).toContain("No unfinished update was found.");
});

it.each(["quiescent", "half upgraded"])(
  "clears no unreadable record once the update had begun: %s",
  async (stop) => {
    const home = await cutOff(stop, false);
    const folder = NodePath.join(home, "runtime/jones-updates/transactions", "e".repeat(64));
    const unreadable = NodePath.join(folder, "activation-request.json");
    await NodeFSP.writeFile(unreadable, "", { mode: 0o600 });
    expect(rescue(home).stdout).not.toContain("clear away");
    const applied = rescue(home, "--apply");
    expect(applied.status, applied.stderr).toBe(0);
    expect(await NodeFSP.readFile(unreadable, "utf8")).toBe("");
    expect(await state(home)).toEqual(before);
  },
);

it("changes nothing in a prepared update that also holds a file it does not know", async () => {
  const home = await cutOff("preparation", false);
  const folder = NodePath.join(home, "runtime/jones-updates/transactions", "e".repeat(64));
  await NodeFSP.writeFile(NodePath.join(folder, "my-notes.json"), "", { mode: 0o600 });
  const untouched = await files(folder);
  const refused = rescue(home, "--apply");
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("The preparation could not be withdrawn: unknown-state");
  expect(await files(folder)).toEqual(untouched);
});

it("keeps a file that only looks like a record that was cut short", async () => {
  const home = await cutOff("half upgraded", false);
  const updates = NodePath.join(home, "runtime/jones-updates/transactions");
  const notes = "my-notes.json." + "a".repeat(32);
  await leaveScraps(NodePath.join(updates, "e".repeat(64)));
  await NodeFSP.writeFile(NodePath.join(updates, notes), "mine");
  const untouched = await files(home);
  const refused = rescue(home, "--apply");
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("Unknown item in the update folder: " + notes);
  expect(await files(home)).toEqual(untouched);
  await NodeFSP.rename(
    NodePath.join(updates, notes),
    NodePath.join(updates, "e".repeat(64), notes),
  );
  const applied = rescue(home, "--apply");
  expect(applied.status, applied.stderr).toBe(0);
  expect(await scraps(home)).toEqual([
    NodePath.join("jones-updates", "transactions", "e".repeat(64), notes),
  ]);
  expect(await state(home)).toEqual(before);
});

it("changes nothing when something it does not know looks like such a leftover", async () => {
  const home = await cutOff("half upgraded", false);
  const folder = NodePath.join(home, "runtime/jones-updates/transactions", "e".repeat(64));
  await leaveScraps(folder);
  await NodeFSP.writeFile(NodePath.join(folder, ".jones-recovery-probe-x1y2z3", "mine"), "");
  const untouched = await files(home);
  const refused = rescue(home, "--apply");
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain(
    "Unknown item in the update folder: .jones-recovery-probe-x1y2z3",
  );
  expect(await files(home)).toEqual(untouched);
});

// Two app moves, then the database and two settings files, out and back in.
it.each([1, 2, 3, 4, 5, 6, 7, 8])(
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
    const first = python(cutRescue, String(move), rescueTool, "--home", home, "--apply");
    expect(first.status, first.stderr).toBe(9);
    const second = rescue(home, "--apply");
    expect(second.status, second.stderr).toBe(0);
    expect(await state(home)).toEqual(before);
  },
);

it.each(["quiescent", "blocked"])(
  "marks an update that had changed nothing as undone when its record says %s",
  async (phase) => {
    const home = await cutOff("quiescent", false);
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
    const applied = rescue(home, "--apply");
    expect(applied.status, applied.stderr).toBe(0);
    expect(await state(home)).toEqual(before);
    const settled = JSON.parse(await NodeFSP.readFile(journal, "utf8"));
    expect(settled.phase).toBe("rolled-back");
    // What the app writes when it settles such an update itself.
    expect(settled.legacySettlement?.basis).toBe(
      phase === "blocked" ? undefined : "interrupted-preparation",
    );
  },
);

it.each(["database", "lease"])("asks to quit an app that still holds its %s", async (held) => {
  const home = await cutOff("half upgraded", false);
  if (held === "database") await NodeFSP.writeFile(NodePath.join(home, "open"), "");
  const untouched = await files(home);
  const open = python(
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
  expect(rescue(home, "--apply").status).toBe(0);
  expect(await state(home)).toEqual(before);
});

it("changes nothing when the update still runs or the files are not what it expects", async () => {
  const home = await cutOff("half upgraded", false);
  const lock = NodePath.join(home, "runtime", "jones-activation.lock");
  const busy = python(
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
  const damaged = rescue(home, "--apply");
  expect(damaged.status).toBe(1);
  expect(damaged.stderr).toContain("The kept copy of the earlier app is not intact.");
  expect(damaged.stderr).toContain("ask for help");
  expect(await files(home)).toEqual(untouched);
});
