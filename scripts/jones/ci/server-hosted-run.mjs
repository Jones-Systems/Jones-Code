import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { shardedTestFiles } from "../../lib/sharded-tests.ts";
import { hostedServer } from "./server-hosted-lanes.mjs";
import { caseResults } from "./server-result-cache.mjs";

const env = process.env;
if (!hostedServer(env)) throw new Error("Expected a GitHub-hosted Ubuntu 24.04 PR");
const root = NodePath.resolve(import.meta.dirname, "../../..");
const server = NodePath.join(root, "apps/server");
const config = NodeURL.fileURLToPath(
  new URL("./server-hosted-parallel.vitest.mjs", import.meta.url),
);
const [, , flag, shard] = process.argv;
if (flag !== "--shard") throw new Error("Expected --shard index/count");

const started = Date.now();
const files = (await shardedTestFiles(server, shard)).map((file) =>
  NodePath.relative(server, file),
);
const result = NodeChildProcess.spawnSync(
  NodePath.join(root, "node_modules/.bin/vp"),
  ["test", "run", `--config=${config}`],
  {
    cwd: server,
    env: { ...env, JONES_HOSTED_SERVER_PLAN: JSON.stringify({ shard, files }) },
    stdio: "inherit",
  },
);
if (result.error) throw result.error;
if (result.status !== 0)
  throw new Error("Server shard failed: " + (result.signal ?? result.status));

const report = JSON.parse(
  NodeFS.readFileSync(NodePath.join(env.RUNNER_TEMP, "test-results.json"), "utf8"),
);
const cases = caseResults(report, server);
if (cases.size !== files.length || files.some((file) => !cases.has(file)))
  throw new Error("Hosted report does not match the server shard");

// Server Timings accepts per-file evidence in lieu of serial weights. Every
// file here is fresh and this receipt is never saved as a reusable archive.
const producer = {
  commit: env.GITHUB_SHA,
  run: env.GITHUB_RUN_ID,
  attempt: env.GITHUB_RUN_ATTEMPT,
};
NodeFS.writeFileSync(
  NodePath.join(env.RUNNER_TEMP, "server-result-cache.json"),
  JSON.stringify({
    schema: "jones.server-result-cache/v1",
    ...producer,
    shard,
    weightsDigest: env.JONES_SERVER_SHARD_WEIGHTS_DIGEST || null,
    elapsedMs: Date.now() - started,
    cacheHits: 0,
    audit: null,
    restoredKey: null,
    files: Object.fromEntries(
      Array.from(cases, ([file, record]) => [file, { ...record, execution: "fresh", producer }]),
    ),
  }) + "\n",
  { flag: "wx" },
);
