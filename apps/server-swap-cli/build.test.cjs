"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { isBuiltin } = require("node:module");
const { spawnSync } = require("node:child_process");
const { assertBuildNode, bundleHostProcess, bundle } = require("./build.cjs");
const { readHostProcess } = require("./host-process.mjs");

test("compiled canonical bridge is synchronous, builtin-only and matches source identity", () => {
  const compiled = { exports: {} };
  const builtinOnly = (id) => {
    assert.ok(id.startsWith("node:") && isBuiltin(id), id);
    return process.getBuiltinModule(id);
  };
  new Function("module", "exports", "require", bundleHostProcess(__dirname))(
    compiled,
    compiled.exports,
    builtinOnly,
  );
  const actual = compiled.exports.readHostProcess();
  assert.equal(actual.then, undefined);
  assert.deepEqual(actual, readHostProcess());
});

test("existing loader dispatches the complete bundle away from source and dependencies", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swap-bundle-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = path.join(root, "bundle.cjs");
  fs.writeFileSync(entry, bundle(__dirname), { mode: 0o600 });
  const env = { ...process.env, PATH: root };
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  function run(file) {
    const result = spawnSync(process.execPath, [file, "--help"], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return JSON.parse(result.stdout);
  }
  assert.deepEqual(run(entry), run(path.join(__dirname, "cli.cjs")));
  assert.deepEqual(fs.readdirSync(root), ["bundle.cjs"]);
});

test("packaging rejects Node 26 before the CVE-2026-143945 fix and unparseable versions", () => {
  for (const version of ["24.22.1", "25.9.0"])
    assert.throws(
      () => assertBuildNode(version),
      /^Error: Standalone packaging requires Node 26 or newer/,
    );
  for (const version of ["26.0.0", "26.8.2", "26.13.1", "26.14.0", "26.15.0"])
    assert.throws(
      () => assertBuildNode(version),
      new RegExp(
        `requires Node 26\\.15\\.1 or newer \\(CVE-2026-143945\\); found ${version.replace(/\./g, "\\.")}$`,
      ),
    );
  for (const version of ["26.15", "v26.15.1", "26.15.1-pre", ""])
    assert.throws(() => assertBuildNode(version), /Unrecognized Node version/);
  for (const version of ["26.15.1", "26.15.2", "26.16.0", "27.0.0"])
    assert.doesNotThrow(() => assertBuildNode(version));
});
