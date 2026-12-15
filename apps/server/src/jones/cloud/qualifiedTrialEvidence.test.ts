// These synthetic recovery fixtures use real SQLite files and native file identities.
// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import { assert, it } from "@effect/vitest";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import {
  assessInterruptedQualifiedTrial,
  attestQualifiedTrialEnded,
} from "./qualifiedTrialEvidence.ts";

const updateId = "12345678-1234-4234-8234-123456789abc";

const writeDatabase = (path: string, rows: number) => {
  const database = new NodeSqlite.DatabaseSync(path);
  try {
    database.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS work(value TEXT);");
    for (let row = 0; row < rows; row++)
      database.prepare("INSERT INTO work VALUES (?)").run(`work-${row}-${"x".repeat(200)}`);
  } finally {
    database.close();
  }
};

async function fixture(
  body: (input: {
    base: string;
    database: string;
    generation: string;
    attest: () => Promise<void>;
    assess: () => ReturnType<typeof assessInterruptedQualifiedTrial>;
  }) => Promise<void>,
) {
  const allocated = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-trial-evidence-"));
  try {
    const base = await NodeFSP.realpath(allocated);
    const database = NodePath.join(base, "userdata", "statev2.sqlite");
    const generation = NodePath.join(base, "runtime", "db-backup", updateId);
    await NodeFSP.mkdir(NodePath.dirname(database), { recursive: true, mode: 0o700 });
    await NodeFSP.mkdir(generation, { recursive: true, mode: 0o700 });
    writeDatabase(database, 10);
    await NodeFSP.writeFile(NodePath.join(base, "userdata", "settings.json"), "trial-settings");
    await NodeFSP.writeFile(NodePath.join(base, "userdata", "environment-id"), "environment");
    await body({
      base,
      database,
      generation,
      attest: () => attestQualifiedTrialEnded(base, updateId, database),
      assess: () => assessInterruptedQualifiedTrial(base, updateId, database),
    });
  } finally {
    await NodeFSP.rm(allocated, { recursive: true, force: true });
  }
}

it("finds state exactly as the trial child left it unchanged, including a harmless read-only open", async () => {
  await fixture(async ({ database, attest, assess }) => {
    await attest();
    assert.deepEqual(await assess(), { kind: "unchanged" });
    // A reader that only looks creates an empty WAL and its index; neither is a write.
    const reader = new NodeSqlite.DatabaseSync(database, { readOnly: true });
    try {
      reader.prepare("SELECT count(*) FROM work").get();
      assert.deepEqual(await assess(), { kind: "unchanged" });
    } finally {
      reader.close();
    }
    assert.deepEqual(await assess(), { kind: "unchanged" });
  });
});

it("reports a later server's saved work as a change", async () => {
  await fixture(async ({ base, database, attest, assess }) => {
    await attest();
    writeDatabase(database, 200);
    await NodeFSP.writeFile(NodePath.join(base, "userdata", "settings.json"), "desktop-settings");
    const assessment = await assess();
    assert.equal(assessment.kind, "changed");
    if (assessment.kind === "changed") {
      assert.include(assessment.changed, "database");
      assert.include(assessment.changed, "settings.json");
      assert.notInclude(assessment.changed, "environment-id");
    }
  });
});

it.each([
  ["a created settings file", "keybindings.json", "create"],
  ["a removed paired settings file", "environment-id", "remove"],
  ["a runtime record a crashed server left behind", "server-runtime.json", "create"],
  ["a WAL with unmerged frames", "database-wal", "wal"],
] as const)("reports %s as a change", async (_label, name, action) => {
  await fixture(async ({ base, database, attest, assess }) => {
    await attest();
    if (action === "remove") await NodeFSP.rm(NodePath.join(base, "userdata", name));
    else if (action === "wal") await NodeFSP.writeFile(`${database}-wal`, "unmerged frames");
    else await NodeFSP.writeFile(NodePath.join(base, "userdata", name), "written-later");
    assert.deepEqual(await assess(), { kind: "changed", changed: [name] });
  });
});

it("attests again over the earlier receipt so the latest trial end is what recovery compares", async () => {
  await fixture(async ({ database, attest, assess }) => {
    await attest();
    writeDatabase(database, 100);
    assert.equal((await assess()).kind, "changed");
    await attest();
    assert.deepEqual(await assess(), { kind: "unchanged" });
  });
});

it("treats state nobody attested as unproven rather than unchanged", async () => {
  await fixture(async ({ assess }) => {
    assert.deepEqual(await assess(), { kind: "unattested", reason: "absent" });
  });
});

it.each([
  "invalid-json",
  "other-update",
  "wrong-schema",
  "bad-identity",
  "oversized",
  "directory",
  "symlink",
] as const)("treats an unusable receipt (%s) as unproven", async (fault) => {
  await fixture(async ({ base, generation, assess }) => {
    const receipt = NodePath.join(generation, "trial-ended.json");
    const valid = {
      schema: 1,
      updateId,
      recordedAt: "2026-12-06T00:00:00.000Z",
      files: [{ name: "database", identity: null }],
    };
    if (fault === "directory") await NodeFSP.mkdir(receipt);
    else if (fault === "symlink") {
      await NodeFSP.writeFile(NodePath.join(base, "elsewhere"), JSON.stringify(valid));
      await NodeFSP.symlink(NodePath.join(base, "elsewhere"), receipt);
    } else
      await NodeFSP.writeFile(
        receipt,
        fault === "invalid-json"
          ? "{"
          : fault === "oversized"
            ? JSON.stringify({ ...valid, padding: "x".repeat(70_000) })
            : JSON.stringify(
                fault === "other-update"
                  ? { ...valid, updateId: "other" }
                  : fault === "wrong-schema"
                    ? { ...valid, schema: 2 }
                    : {
                        ...valid,
                        files: [
                          {
                            name: "database",
                            identity: { device: 1, inode: "x", size: "1", modifiedNs: "1" },
                          },
                        ],
                      },
              ),
      );
    assert.deepEqual(await assess(), { kind: "unattested", reason: "unreadable" });
  });
});

it("refuses to attest without a real recovery generation", async () => {
  await fixture(async ({ base, generation, attest }) => {
    await NodeFSP.rename(generation, `${generation}-original`);
    await NodeAssert.rejects(attest());
    await NodeFSP.symlink(`${generation}-original`, generation);
    await NodeAssert.rejects(attest(), /real recovery generation/);
    await NodeAssert.rejects(NodeFSP.lstat(NodePath.join(base, "runtime", "db-backup", "x")));
  });
});
