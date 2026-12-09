const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readWorkspace } = require("../../../.github/scripts/ci-changes.cjs");
const { packageBatch } = require("./linux-changes.cjs");

const CONCURRENCY = 4;
// Seconds for a package without a recorded weight: high enough that a new
// package starts before the many short ones instead of trailing the run.
const DEFAULT_WEIGHT = 30;
const WEIGHTS_FILE = path.join(__dirname, "package-test-weights.json");
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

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

function readWeights(file = WEIGHTS_FILE) {
  const { weights } = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const [name, seconds] of Object.entries(weights))
    if (!(typeof seconds === "number" && seconds > 0))
      throw new Error(`Invalid test weight for ${name}`);
  return weights;
}

// Longest processing time first: a long suite started last leaves the other
// slots idle while it finishes. Ties keep a stable name order.
function orderByWeight(names, weights, fallback = DEFAULT_WEIGHT) {
  const weight = (name) => (Object.hasOwn(weights, name) ? weights[name] : fallback);
  return [...names].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
}

// Every package's Node processes share one run-scoped V8 compile cache, so a
// module that several suites load is compiled once. A caller's own setting,
// including NODE_DISABLE_COMPILE_CACHE, is left alone.
function compileCacheEnv(env, makeDirectory) {
  if (env.NODE_COMPILE_CACHE !== undefined || env.NODE_DISABLE_COMPILE_CACHE !== undefined)
    return { env, directory: null };
  const directory = makeDirectory();
  return { env: { ...env, NODE_COMPILE_CACHE: directory }, directory };
}

// Starts tasks in the given order, never more than `limit` at once, and stops
// starting new ones once `shouldStop()` is true. Every started task settles.
function runPool(names, limit, start, shouldStop = () => false) {
  return new Promise((resolve) => {
    const results = [];
    let next = 0;
    let running = 0;
    const launch = () => {
      while (running < limit && next < names.length && !shouldStop()) {
        const name = names[next++];
        running++;
        Promise.resolve()
          .then(() => start(name))
          .then(
            (result) => results.push({ name, ...result }),
            (error) => results.push({ name, code: null, signal: null, error }),
          )
          .finally(() => {
            running--;
            launch();
          });
      }
      if (running === 0) resolve(results);
    };
    launch();
  });
}

// Prefixes each output line with its package so four interleaved suites stay
// readable. GitHub workflow commands must start the line, so they pass through.
function linePrefixer(prefix, write) {
  let pending = "";
  const emit = (line) => write(/^(::|##\[)/.test(line) ? line : prefix + line);
  return {
    push(chunk) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) emit(`${line}\n`);
    },
    end() {
      if (pending) emit(`${pending}\n`);
      pending = "";
    },
  };
}

function formatSummary(results, wallSeconds) {
  const rows = [...results].sort((a, b) => b.seconds - a.seconds);
  const busy = rows.reduce((total, row) => total + row.seconds, 0);
  const status = (row) =>
    row.error
      ? `error: ${row.error.message}`
      : row.signal
        ? `signal ${row.signal}`
        : row.code === 0
          ? "ok"
          : `exit ${row.code}`;
  return [
    `Package test timing (${rows.length} packages, ${wallSeconds.toFixed(1)}s wall, ${busy.toFixed(1)}s in packages):`,
    ...rows.map((row) => `${row.seconds.toFixed(1).padStart(7)}s  ${row.name}  ${status(row)}`),
    `Measured weights: ${JSON.stringify(Object.fromEntries(rows.map((row) => [row.name, Math.max(1, Math.round(row.seconds))])))}`,
  ].join("\n");
}

function main() {
  const selected = selectPackages(process.env.TEST_PACKAGES, packageBatch(readWorkspace()));
  if (!selected.length) {
    console.log("No affected workspace packages in this batch; standalone tests still run.");
    return;
  }
  const order = orderByWeight(selected, readWeights());
  const { env, directory } = compileCacheEnv({ ...process.env }, () =>
    fs.mkdtempSync(path.join(os.tmpdir(), "jones-package-tests-compile-cache-")),
  );
  if (process.stdout.isTTY && env.FORCE_COLOR === undefined && env.NO_COLOR === undefined)
    env.FORCE_COLOR = "1";
  console.log(
    `Running ${order.length} package test scripts, ${CONCURRENCY} at a time, longest first:`,
  );
  console.log(order.join(" "));
  if (directory) console.log(`NODE_COMPILE_CACHE=${directory}`);

  const children = new Set();
  let stopSignal = null;
  const onSignal = (signal) => {
    stopSignal ??= signal;
    for (const child of children) child.kill(signal);
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);

  const started = performance.now();
  const start = (name) =>
    new Promise((resolve, reject) => {
      const begin = performance.now();
      const child = spawn("vp", ["run", "--filter", name, "test"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.add(child);
      const out = linePrefixer(`[${name}] `, (text) => process.stdout.write(text));
      const err = linePrefixer(`[${name}] `, (text) => process.stderr.write(text));
      child.stdout.setEncoding("utf8").on("data", (chunk) => out.push(chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk) => err.push(chunk));
      child.on("error", (error) => {
        children.delete(child);
        reject(error);
      });
      child.on("close", (code, signal) => {
        children.delete(child);
        out.end();
        err.end();
        const seconds = (performance.now() - begin) / 1000;
        console.log(
          `[${name}] finished in ${seconds.toFixed(1)}s (${signal ? `signal ${signal}` : `exit ${code}`})`,
        );
        resolve({ code, signal, seconds });
      });
    }).catch((error) => ({ code: null, signal: null, error, seconds: 0 }));

  runPool(order, CONCURRENCY, start, () => stopSignal !== null)
    .then((results) => {
      console.log(formatSummary(results, (performance.now() - started) / 1000));
      const failed = results.filter((result) => result.code !== 0);
      const skipped = order.filter((name) => !results.some((result) => result.name === name));
      if (failed.length)
        console.error(`Failed package tests: ${failed.map((result) => result.name).join(", ")}`);
      if (skipped.length) console.error(`Not started after ${stopSignal}: ${skipped.join(", ")}`);
      process.exitCode = failed.length || skipped.length ? 1 : 0;
    })
    .finally(() => {
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
      for (const signal of SIGNALS) process.off(signal, onSignal);
      if (stopSignal) process.kill(process.pid, stopSignal);
    });
}

module.exports = {
  CONCURRENCY,
  DEFAULT_WEIGHT,
  compileCacheEnv,
  linePrefixer,
  orderByWeight,
  readWeights,
  runPool,
  selectPackages,
};
if (require.main === module) main();
