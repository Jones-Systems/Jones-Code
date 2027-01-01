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
it.each([
  { how: "missing", records: {} },
  { how: "empty", records: { "prepare-request.json": "" } },
  { how: "half written", records: { "prepare-request.json": '{"protocol":1,"transac' } },
])("puts an older version's claim aside when its request was left $how", async ({ records }) => {
  const home = await cutOff("preparation", false);
  await olderClaim(home, records);
  expect(await openApp(home)).toBe("refuses");
  const untouched = await files(home);
  expect(rescue(home).status).toBe(0);
  expect(await files(home)).toEqual(untouched);
  // While something still has the database open, nothing is proved and nothing changes.
  await NodeFSP.writeFile(NodePath.join(home, "open"), "");
  const open = await files(home);
  const refused = rescue(home, "--apply");
  expect(refused.stderr).toContain("Nothing was changed.");
  expect(await files(home)).toEqual(open);
  await NodeFSP.rm(NodePath.join(home, "open"));
  const applied = rescue(home, "--apply");
  expect(applied.status, applied.stderr).toBe(0);
  expect(await state(home)).toEqual(before);
  expect(await scraps(home)).toEqual([]);
  expect(rescue(home, "--apply").stdout).toContain("No unfinished update was found.");
});

it.each([
  { records: { "prepare-dispatched.json": "claim", "prepare-failure.json": "" } },
  { records: { "prepare-dispatched.json": "", "prepare-request.json": "" } },
  { records: { "activation-request.json": '{"proto' } },
])(
  "keeps every record of an older version's claim that was handed over",
  async ({ records: left }) => {
    const home = await cutOff("preparation", false);
    const folder = await olderClaim(home, left);
    const records = await files(folder);
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = rescue(home, "--apply");
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(
        "The preparation could not be put aside: preparation-dispatched",
      );
      expect(await files(folder)).toEqual(records);
      expect(await scraps(home)).toEqual([]);
    }
  },
);

it("can be cut off at any move of an older version's claim and run again", async () => {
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
    const aside = NodePath.join(home, "runtime/jones-updates/retired-preparations", "e".repeat(64));
    await olderClaim(home, { "prepare-request.json": '{"protocol":1,"transac' });
    const first = python(cutRescue, String(move), rescueTool, "--home", home, "--apply");
    if (first.status === 0) break;
    expect(first.status, first.stderr).toBe(9);
    cuts += 1;
    const second = rescue(home, "--apply");
    expect(second.status, second.stderr).toBe(0);
    expect(await state(home)).toEqual(before);
    expect(await scraps(home)).toEqual([]);
    // The app takes a preparation for settled only with this receipt.
    expect(await NodeFSP.readdir(aside)).toContain("preparation-retirement-receipt.json");
    expect(rescue(home).stdout).toContain("No unfinished update was found.");
  }
  expect(cuts).toBeGreaterThan(4);
});

// Publishing gives a finished file its name and then drops the one it was written under.
it("drops the second name of a file that was cut off just after it was finished", async () => {
  const home = await cutOff("half upgraded", false);
  expect(rescue(home, "--apply").status).toBe(0);
  const runtime = NodePath.join(home, "runtime");
  const staging = NodePath.join(runtime, "jones-updates/staging");
  const [selection] = await NodeFSP.readdir(staging);
  const [helper] = (await NodeFSP.readdir(NodePath.join(runtime, "jones-updates"))).filter((name) =>
    name.startsWith("activate-v1-"),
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
  expect(rescue(home).stdout).toContain("clear away");
  expect(await files(home)).toEqual(untouched);
  const applied = rescue(home, "--apply");
  expect(applied.status, applied.stderr).toBe(0);
  for (const file of published) expect((await NodeFSP.lstat(file)).nlink).toBe(1);
  expect((await NodeFSP.readdir(staging)).sort()).toEqual([
    selection,
    "notes.json." + "a".repeat(32),
  ]);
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

async function idleRescueHome() {
  const home = await cutOff("preparation", false);
  const root = NodePath.join(home, "runtime", "jones-updates");
  for (const name of ["transactions", "attempt-selections", "staging"])
    await NodeFSP.rm(NodePath.join(root, name), { recursive: true });
  return { home, root };
}

it.each([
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
  await NodeFSP.writeFile(NodePath.join(copy, "partial"), "preserve these bytes", { mode: 0o600 });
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
    const preview = python(shim, condition, rescueTool, ...args);
    expect(preview.status, preview.stderr).toBe(0);
    expect(await files(home)).toEqual(before);
  }
  const result = python(shim, condition, rescueTool, ...args, "--apply");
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
});

it.each([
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
    const name = `${"a".repeat(40)}-${"e".repeat(64)}.json`;
    const selection = NodePath.join(root, "staging", name);
    const content =
      { partial: '{"schema":1,"source":"jones-', valid: "{}", garbage: "broken" }[condition] ?? "";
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
      expect(rescue(home, "--move-aside-selection", name).status).toBe(0);
      await expect(NodeFSP.lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    }
    const result = rescue(home, "--move-aside-selection", name, "--apply");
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
  },
);
