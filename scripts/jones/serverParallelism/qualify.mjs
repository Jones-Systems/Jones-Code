// CI/qualified-host entry. No installed server or provider environment is used.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { runNativeQualification } from "../../../apps/server/src/jones/serverParallelism/nativeQualification.ts";
import { minimalWorkerEnvironment } from "../../../apps/server/src/jones/serverCompute/workerCommand.ts";
import { qualificationDecision, requiredNativePredicates } from "./qualificationResult.mjs";
import { baselineLimits, baselineUsable, nativeBaselineOptions } from "./calibration.mjs";
import { runnerMacHelper, startMacResourceSampler } from "./macos-resource-sampler.mjs";

function formatFailure(cause, ancestors = new Set()) {
  const message = String(cause);
  if (!(cause instanceof Error)) return message;
  if (ancestors.has(cause)) return `${message} [circular cause]`;
  ancestors.add(cause);
  const details =
    cause instanceof AggregateError
      ? cause.errors.map((error) => `- ${formatFailure(error, ancestors)}`)
      : [];
  if (cause.cause !== undefined)
    details.push(`Caused by: ${formatFailure(cause.cause, ancestors)}`);
  ancestors.delete(cause);
  return [message, ...details.map((detail) => `  ${detail.replaceAll("\n", "\n  ")}`)].join("\n");
}

const [manifestPath, output, profile, baselinePath] = process.argv.slice(2);
if (
  !manifestPath ||
  !output ||
  !NodePath.isAbsolute(output) ||
  !["laptop", "vps"].includes(profile)
)
  throw new Error(
    "Usage: qualify.mjs <manifest.json> <absolute report.json> <laptop|vps> [baseline.json]",
  );
const required = JSON.parse(
  await NodeFSP.readFile(new URL("../../../package.json", import.meta.url), "utf8"),
).engines.node;
if (process.versions.node !== required) throw new Error(`Qualification requires Node ${required}`);
const manifest = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8"));
const count = profile === "vps" ? 3 : 2;
if (
  manifest.schema !== "jones.server-parallelism.command/v1" ||
  !/^[a-f0-9]{64}$/.test(manifest.build) ||
  !NodePath.isAbsolute(manifest.file) ||
  !Array.isArray(manifest.args) ||
  !manifest.args.every((arg) => typeof arg === "string") ||
  !["source", "bundle", "electron", "sea"].includes(manifest.runtimeForm) ||
  NodeOS.availableParallelism() < count
)
  throw new Error("Unqualified runtime command/host");
const command = {
  file: manifest.file,
  args: manifest.args,
  build: manifest.build,
  env: minimalWorkerEnvironment(
    process.env,
    manifest.runtimeForm === "sea",
    manifest.runtimeForm === "electron",
  ),
};
const macNativePoolCensus =
  process.env.JONES_SP_MAC_NATIVE_POOL_CENSUS === "1"
    ? await runnerMacHelper("jones-macos-native-pool-census")
    : undefined;
const scratch = await NodeFSP.realpath(
  await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-sp-qualification-")),
);
let cleanupProved = false;
let resourceSampler;
async function retireSampler() {
  if (!resourceSampler) return undefined;
  const exit = await resourceSampler.close();
  cleanupProved &&= exit.capturedExit;
  return { ...resourceSampler.observer(), exit };
}
const controller = new AbortController();
const stop = () => controller.abort();
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
try {
  const baseline = baselinePath
    ? JSON.parse(await NodeFSP.readFile(baselinePath, "utf8"))
    : undefined;
  const usable = baselineUsable(baseline, { profile, source: process.env.JONES_SP_SOURCE_SHA });
  if (process.env.JONES_SP_MAC_RESOURCE_SAMPLER === "1")
    resourceSampler = await startMacResourceSampler(
      await runnerMacHelper("jones-macos-resource-sampler"),
    );
  const report = await runNativeQualification({
    count,
    command,
    ...(macNativePoolCensus ? { macNativePoolCensus } : {}),
    ...(resourceSampler ? { sample: resourceSampler.sample } : {}),
    directory: NodePath.join(scratch, "fixture"),
    signal: controller.signal,
    onShutdown: () => {
      cleanupProved = true;
    },
    // The same limits A/A calibration scores against (matched-residency churn).
    ...(usable ? nativeBaselineOptions(baselineLimits(baseline)) : {}),
  });
  const resourceObserver = await retireSampler();
  const predicates = resourceObserver
    ? {
        ...report.predicates,
        resourceSamplerClosed:
          resourceObserver.exit.capturedExit && resourceObserver.exit.code === 0,
      }
    : report.predicates;
  const decision = qualificationDecision(predicates, requiredNativePredicates);
  await NodeFSP.writeFile(
    output,
    JSON.stringify(
      {
        ...report,
        ...decision,
        predicates,
        ...(resourceObserver ? { resourceObserver } : {}),
        source: process.env.JONES_SP_SOURCE_SHA ?? null,
        sourceTree: process.env.JONES_SP_SOURCE_TREE ?? null,
        runtimeForm: manifest.runtimeForm,
        profile,
        commandManifest: manifestPath,
        baseline: baselinePath ?? null,
        baselineUsable: usable,
        scratch,
        executed: true,
        cleanupProved,
        nativePhaseCompleteness: "unavailable",
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  if (!decision.passed) process.exitCode = 1;
} catch (cause) {
  const resourceObserver = await retireSampler();
  await NodeFSP.writeFile(
    output,
    JSON.stringify(
      {
        executed: true,
        outcome: "failed",
        build: command.build,
        source: process.env.JONES_SP_SOURCE_SHA ?? null,
        runtimeForm: manifest.runtimeForm,
        profile,
        scratch,
        cleanupProved,
        ...(resourceObserver ? { resourceObserver } : {}),
        error: formatFailure(cause),
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  process.exitCode = 1;
} finally {
  process.removeListener("SIGTERM", stop);
  process.removeListener("SIGINT", stop);
  if (cleanupProved) await NodeFSP.rm(scratch, { recursive: true });
}
