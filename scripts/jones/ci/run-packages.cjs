const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readWorkspace } = require("../../../.github/scripts/ci-changes.cjs");
const { packageBatch } = require("./linux-changes.cjs");

function selectPackages(input, available) {
  if (!input) return available;
  try {
    const selected = JSON.parse(input);
    if (!Array.isArray(selected) || selected.some((name) => !available.includes(name)))
      return available;
    return [...new Set(selected)];
  } catch {
    return available;
  }
}

// Vitest forks a fresh Node process for every test file, and fixtures spawn more, so each
// one compiles the same dependencies again. Node's compile cache lets later processes reuse
// that bytecode. It is scoped to this run and never replaces a cache the caller chose.
function compileCacheEnv(env) {
  if (env.NODE_COMPILE_CACHE || env.NODE_DISABLE_COMPILE_CACHE) return { env, cleanup() {} };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jones-package-tests-ncc-"));
  return {
    env: { ...env, NODE_COMPILE_CACHE: directory },
    cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
  };
}

function main() {
  const selected = selectPackages(process.env.TEST_PACKAGES, packageBatch(readWorkspace()));
  if (!selected.length) {
    console.log("No affected workspace packages in this batch; standalone tests still run.");
    return;
  }
  const args = [
    "run",
    "--parallel",
    "--concurrency-limit",
    "4",
    ...selected.flatMap((name) => ["--filter", name]),
    "test",
  ];
  console.log("vp", ...args);
  const { env, cleanup } = compileCacheEnv(process.env);
  try {
    const result = spawnSync("vp", args, { stdio: "inherit", env });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    cleanup();
  }
}

module.exports = { compileCacheEnv, selectPackages };
if (require.main === module) main();
