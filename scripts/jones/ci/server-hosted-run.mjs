import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  cacheEpoch,
  cacheEscapeAlarm,
  caseOutcomes,
  childEnvironment,
  failedAudit,
  freshPlan,
  planShard,
  reconcileShard,
  shardEvidence,
  serverEnvironmentDigest,
  verifyAudit,
} from "./server-result-manifest.mjs";

const hostedConfig = NodeURL.fileURLToPath(
  new URL("./server-hosted-parallel.vitest.mjs", import.meta.url),
);

async function serverInputsFor(root, env, environmentDigest) {
  const { serverInputs } = await import("./server-result-inputs.mjs");
  return serverInputs(root, { options: { env, environmentDigest } });
}

function report(plan, planned) {
  const hits = plan.cachedFiles.length + (plan.audit ? 1 : 0);
  console.log(
    "server-result-cache " +
      JSON.stringify({
        event: "plan",
        mode: plan.mode,
        reason: plan.reason,
        detail: plan.detail,
        planned: planned.length,
        hits,
        reused: plan.cachedFiles.length,
        fresh: plan.freshFiles.length,
        audit: plan.audit,
        producer: plan.producer ?? null,
        manifestSha256: plan.manifestSha256 ?? null,
      }),
  );
  if (plan.mode === "fallback")
    console.log(
      `::notice title=Server result cache::Running the full shard (${plan.reason}${plan.detail ? `: ${plan.detail}` : ""}).`,
    );
}

/**
 * One hosted shard: reuse the verified results of canonical main when allowed, and run every
 * other file, plus one audit file, in a single Vitest invocation. Any cache problem runs the
 * whole shard fresh; only a real test failure or an audit disagreement fails it.
 */
export async function runHostedShard({
  env,
  root,
  shard,
  planned,
  spawn = NodeChildProcess.spawnSync,
  inputsFor = serverInputsFor,
  prepared,
  config = hostedConfig,
  now = Date.now,
}) {
  const { hostedServer, serverLanes } = await import("./server-hosted-lanes.mjs");
  if (!hostedServer(env)) throw new Error("Expected a GitHub-hosted Ubuntu 24.04 PR");
  const server = NodePath.join(root, "apps/server");
  const started = now();
  const epoch = cacheEpoch(env) ?? prepared?.cacheEpoch ?? null;

  let plan;
  if (!prepared || prepared.reason)
    plan = freshPlan(planned, prepared?.reason ?? "missing-manifest");
  else {
    try {
      // Discovery can set NODE_ENV. Fingerprint the original test step snapshot.
      const testEnv = childEnvironment(env);
      const inputs = await inputsFor(
        root,
        testEnv,
        serverEnvironmentDigest({ ...testEnv, JONES_SERVER_R2_CACHE_EPOCH: epoch }),
      );
      const { node, platform, arch } = inputs.toolchain;
      plan = planShard({
        files: planned,
        shard,
        env,
        inputs,
        runtime: { node, platform, arch },
        prepared,
      });
    } catch (error) {
      plan = freshPlan(planned, "inputs-unavailable", error?.name);
    }
  }
  reconcileShard(planned, plan);
  report(plan, planned);
  const consumer = {
    commit: env.GITHUB_SHA,
    run: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
  };
  const readReport = () =>
    JSON.parse(NodeFS.readFileSync(NodePath.join(env.RUNNER_TEMP, "test-results.json"), "utf8"));
  function emitEscape(audit, outcome) {
    const lane = serverLanes(plan.freshFiles, server, env).find(({ files }) =>
      files.includes(audit.file),
    ).name;
    console.log(
      JSON.stringify(cacheEscapeAlarm({ plan, audit, outcome, consumer, shard, epoch, lane })),
    );
  }

  // Vitest sees no cache credential and no include marker: it runs exactly the fresh files.
  const result = spawn(
    NodePath.join(root, "node_modules/.bin/vp"),
    ["test", "run", `--config=${config}`],
    {
      cwd: server,
      env: {
        ...childEnvironment(env),
        JONES_HOSTED_SERVER_PLAN: JSON.stringify({ shard, files: plan.freshFiles }),
      },
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (plan.audit && result.status === 1) {
      let audit;
      try {
        audit = failedAudit(plan, readReport(), server);
      } catch {
        // An interrupted or malformed report cannot establish a cache escape.
      }
      if (audit) emitEscape(audit, { moduleStatus: "failed" });
    }
    throw new Error("Server shard failed: " + (result.signal ?? result.status));
  }

  const outcomes = caseOutcomes(readReport(), server);
  const audit = verifyAudit(plan, outcomes);

  // Server Timings accepts per-file evidence in lieu of serial weights. Fresh files carry this
  // run as producer; reused files carry the verified main producer and are never fresh evidence.
  const evidence = shardEvidence({
    plan,
    outcomes,
    audit,
    consumer,
    shard,
    weightsDigest: env.JONES_SERVER_SHARD_WEIGHTS_DIGEST,
    elapsedMs: now() - started,
  });
  NodeFS.writeFileSync(
    NodePath.join(env.RUNNER_TEMP, "server-result-cache.json"),
    JSON.stringify(evidence) + "\n",
    { flag: "wx" },
  );
  if (env.GITHUB_STEP_SUMMARY && plan.mode === "r2")
    NodeFS.appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `Server shard ${shard}: reused ${plan.cachedFiles.length} of ${planned.length} files from main ` +
        `${plan.producer.commit.slice(0, 12)} (run ${plan.producer.run}), ran ${plan.freshFiles.length} fresh` +
        (audit ? `, audit \`${audit.file}\` ${audit.matched ? "matched" : "DISAGREED"}` : "") +
        ".\n",
    );
  if (audit && !audit.matched) {
    emitEscape(audit, outcomes.get(audit.file));
    const message = `Fresh audit disagreed with the cached result for ${audit.file} (${audit.differing.join(", ")}). The server result cache is not trusted for this shard.`;
    console.log(`::error title=Server result cache audit::${message}`);
    throw new Error(message);
  }
  return { plan, evidence };
}

if (
  process.argv[1] &&
  NodeURL.pathToFileURL(NodeFS.realpathSync(process.argv[1])).href === import.meta.url
) {
  // Scrub before importing any Vitest tooling, including discovery. The workflow
  // never supplies these names, even to the original process environment.
  const env = childEnvironment(process.env);
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  const [, , flag, shard, pathFlag, path] = process.argv;
  if (flag !== "--shard") throw new Error("Expected --shard index/count");
  let prepared;
  if (pathFlag === "--r2-manifest-path" && path) {
    try {
      prepared = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    } catch {
      prepared = { reason: "manifest-unavailable" };
    }
  }
  const { shardedTestFiles } = await import("../../lib/sharded-tests.ts");
  const root = NodePath.resolve(import.meta.dirname, "../../..");
  const server = NodePath.join(root, "apps/server");
  const planned = (await shardedTestFiles(server, shard)).map((file) =>
    NodePath.relative(server, file),
  );
  await runHostedShard({ env, root, shard, planned, prepared });
}
