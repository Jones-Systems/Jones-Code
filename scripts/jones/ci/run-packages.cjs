const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readWorkspace } = require("../../../.github/scripts/ci-changes.cjs");
const { packageBatch } = require("./linux-changes.cjs");

const ROOT = path.resolve(__dirname, "../../..");
const CONCURRENCY = 4;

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

// A test script that chains runners (`vp test run && node --test`) runs them one after
// another in one slot. Started late, that serial tail ran alone while the other slots sat
// idle, so such packages start first. Everything else keeps workspace order: starting the
// heaviest suites together instead slowed every one of them on the 4-vCPU runner.
function orderPackages(selected, workspace, readTestScript) {
  const chained = new Set(
    workspace.filter((pkg) => readTestScript(pkg).includes("&&")).map((pkg) => pkg.name),
  );
  return [
    ...selected.filter((name) => chained.has(name)),
    ...selected.filter((name) => !chained.has(name)),
  ];
}

function readTestScript(pkg) {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, pkg.dir, "package.json"), "utf8"));
  return manifest.scripts?.test ?? "";
}

// Starts every item in order, at most `limit` at a time, and runs all of them even after a
// failure so one run reports every failing package.
async function runQueue(items, limit, start) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await start(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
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

function runPackage(name, env, children) {
  // The same task command the single batch ran, one package per invocation.
  const args = ["run", "--parallel", "--filter", name, "test"];
  console.log("vp", ...args);
  const started = process.hrtime.bigint();
  const seconds = () => Number(process.hrtime.bigint() - started) / 1e9;
  return new Promise((resolve) => {
    const child = spawn("vp", args, { stdio: "inherit", env });
    children.add(child);
    child.on("error", (error) => {
      children.delete(child);
      resolve({ name, status: null, error, seconds: seconds() });
    });
    child.on("close", (status, signal) => {
      children.delete(child);
      resolve({ name, status, signal, seconds: seconds() });
    });
  });
}

function summarize(results) {
  console.log("\nPackage test wall seconds:");
  for (const result of [...results].sort((a, b) => b.seconds - a.seconds)) {
    const outcome =
      result.status === 0 ? "ok" : (result.error?.message ?? result.signal ?? "failed");
    console.log(`${result.seconds.toFixed(1).padStart(8)}  ${result.name}  ${outcome}`);
  }
  const failed = results.filter((result) => result.status !== 0).map((result) => result.name);
  if (failed.length) console.log(`\nFailed packages: ${failed.join(", ")}`);
  return failed.length === 0;
}

async function main() {
  const workspace = readWorkspace();
  const selected = selectPackages(process.env.TEST_PACKAGES, packageBatch(workspace));
  if (!selected.length) {
    console.log("No affected workspace packages in this batch; standalone tests still run.");
    return;
  }
  const { env, cleanup } = compileCacheEnv(process.env);
  const children = new Set();
  let stopped;
  const forward = (signal) => {
    stopped = signal;
    for (const child of children) child.kill(signal);
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  try {
    const order = orderPackages(selected, workspace, readTestScript);
    const results = await runQueue(order, CONCURRENCY, (name) =>
      stopped
        ? { name, status: null, signal: `not started after ${stopped}`, seconds: 0 }
        : runPackage(name, env, children),
    );
    process.exitCode = summarize(results) ? 0 : 1;
  } finally {
    cleanup();
  }
}

module.exports = { compileCacheEnv, orderPackages, readTestScript, runQueue, selectPackages };
if (require.main === module)
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
